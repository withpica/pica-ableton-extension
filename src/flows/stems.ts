// Copyright (c) 2025-2026 Withpica Ltd. All rights reserved.

import audioHtml from "../../ui/audio.html";
import { injectFlatStyle } from "../dialogStyles";
import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { finalReportHtml, stemsReportHtml } from "../dialogHtml";
import { isAudioTrack, deriveRenderTargets, computeSongEnd, type TrackLike } from "../core/renderTargets";
import { locatorOptions, resolveRange, type CueLike, type RangeChoice } from "../session/locatorRange";
import { uploadRenderedStem, exceedsCap, MAX_UPLOAD_BYTES } from "../core/audioUpload";
import { stemsOpenerLabel, stemPhaseLabel, IDLE_LINES } from "../storyCopy";
import { withStory } from "../progress";
import type { Host } from "../host";
import { BASE_URL, type ClientRunner, showError } from "./common";
import { runDeliver } from "./deliver";

const audioHtmlFlat = injectFlatStyle(audioHtml);

const AUDIO_W = 520;

const AUDIO_H = 600;

const MAX_MB = Math.round(MAX_UPLOAD_BYTES / 1048576);

const STORY_INTERVAL_MS = 2500;

/**
 * Stage 3: render the chosen audio tracks pre-fx and upload each as a stem
 * linked to the work's master recording. Shared by the in-flow hook (after
 * register) and the standalone "Send stems to PICA" command.
 */
export async function runSendStems(
  context: Host,
  run: ClientRunner,
  workId: string,
  recordingId: string,
  workTitle: string,
  destination: string,
): Promise<void> {
  const song = context.application.song;
  const allTracks = (song.tracks ?? []) as unknown as TrackLike[];
  const audioTracks = allTracks.filter(isAudioTrack);
  if (audioTracks.length === 0) {
    await showError(
      context,
      "no audio tracks in the arrangement. freeze & flatten the tracks you want to upload (this prints their fx), then try again.",
    );
    return;
  }
  const songEnd = computeSongEnd(allTracks);
  if (songEnd <= 0) {
    await showError(
      context,
      "the arrangement is empty. flatten or record your clips into the arrangement, then try again.",
    );
    return;
  }
  const targets = deriveRenderTargets(audioTracks);
  // The song page's audio step uploads the master (see finalReportHtml).
  const masterUrl = `${BASE_URL}/inspect/works/${workId}`;

  const locators = locatorOptions(
    ((song as unknown as { cuePoints?: CueLike[] }).cuePoints ?? []) as CueLike[],
  );

  // Join back to render targets by stable array index, not by name: Live audio
  // tracks frequently share a name (default "Audio", common after freeze &
  // flatten), so a name-keyed map would collapse same-named tracks to one entry
  // and silently render the same track twice while dropping the other.
  let answer: {
    cancelled?: boolean;
    stems?: Array<{ index: number; include: boolean; label: string }>;
    range?: RangeChoice;
    /** The "write out lyrics" tick: off unless the person ticks it. */
    lyrics?: boolean;
  } = {};
  let span: { start: number; end: number; label: string } | null = null;
  let rangeError: string | null = null;
  // An unusable range (end before start, after the last clip) reopens the
  // window with the reason, keeping the chosen range; a few tries, then stop.
  for (let attempt = 0; attempt < 4 && !span; attempt++) {
    const injected = audioHtmlFlat.replace(
      "</head>",
      `<script>window.__PICA_STEMS__ = ${JSON.stringify({
        stems: targets.map((t, i) => ({ index: i, name: t.name, label: t.label })),
        masterUrl,
        locators: locators.map((l) => ({ index: l.index, name: l.name })),
        range: answer.range,
        error: rangeError,
      }).replace(/</g, "\\u003c")};</script></head>`,
    );
    const raw = await context.ui.showModalDialog(`data:text/html,${encodeURIComponent(injected)}`, AUDIO_W, AUDIO_H);
    try {
      answer = JSON.parse(raw);
    } catch {
      return;
    }
    if (answer.cancelled || !Array.isArray(answer.stems)) return;
    const resolved = resolveRange(answer.range ?? { mode: "whole" }, locators, songEnd);
    if ("error" in resolved) rangeError = resolved.error;
    else span = resolved;
  }
  if (!span || !answer.stems) return;

  const chosen = answer.stems.filter((s) => s.include);
  const results: string[] = [];

  await context.ui.withinProgressDialog(
    stemsOpenerLabel(),
    { progress: 0 },
    async (update, signal) => {
      const total = chosen.length;
      let done = 0;
      let storyTick = 0;
      for (const s of chosen) {
        if (signal.aborted) break;
        const target = targets[s.index];
        if (!target) {
          done++;
          continue;
        }
        const label = (s.label || target.label).trim() || target.name;
        // Render takes the first half of this stem's slice, upload the second —
        // so the bar moves *within* a single stem (fixes the frozen-0% case).
        const renderPct = Math.round((done / total) * 100);
        const uploadPct = Math.round(((done + 0.5) / total) * 100);
        try {
          // The high-level Resources.renderPreFxAudio takes a typed AudioTrack; our
          // structural TrackLike is the same live object handed back unchanged from
          // deriveRenderTargets — cast at this single IO boundary.
          const wavPath = await withStory(
            update,
            signal,
            {
              steadyLabel: stemPhaseLabel("render", label),
              pct: renderPct,
              idleLines: IDLE_LINES,
              intervalMs: STORY_INTERVAL_MS,
              startTick: storyTick,
            },
            () =>
              context.resources.renderPreFxAudio(
                target.track as never,
                span.start,
                span.end,
              ),
          );
          storyTick += 3;
          const size = statSync(wavPath).size;
          if (exceedsCap(size)) {
            results.push(
              `✗ ${label} — too large (${Math.round(size / 1048576)}MB > ${MAX_MB}MB); flatten a shorter range`,
            );
          } else {
            const sizeMb = Math.round(size / 1048576);
            await withStory(
              update,
              signal,
              {
                steadyLabel: stemPhaseLabel("upload", label, sizeMb),
                pct: uploadPct,
                idleLines: IDLE_LINES,
                intervalMs: STORY_INTERVAL_MS,
                startTick: storyTick,
              },
              () =>
                run((c) =>
                  uploadRenderedStem(
                    { client: c, fetchFn: fetch, readFile },
                    {
                      wavPath,
                      fileName: `${label}.wav`,
                      fileSize: size,
                      recordingId,
                      workId,
                      stemLabel: label,
                      lyrics: answer.lyrics === true,
                    },
                  ),
                ),
            );
            storyTick += 3;
            await update(stemPhaseLabel("queued", label), uploadPct);
            results.push(`✓ ${label}`);
          }
        } catch (e) {
          results.push(
            `✗ ${label} — ${e instanceof Error ? e.message : String(e)}`,
          );
        }
        done++;
      }
    },
  );

  const body = results.length
    ? (span.label === "whole song" ? "" : `section: ${span.label}\n`) + results.join("\n")
    : "no stems selected.";
  const url = `${BASE_URL}/inspect/recordings/${recordingId}`;
  const action = await context.ui.showModalDialog(
    `data:text/html,${encodeURIComponent(stemsReportHtml(body, url))}`,
    460,
    440,
  );
  // Host won't open a second modal in the same turn the previous one closes —
  // yield so the share dialog can open (same pattern as the register report).
  if (action === "share") {
    await new Promise((resolve) => setTimeout(resolve, 250));
    await runDeliver(context, run, workId, workTitle, destination);
  }
}
