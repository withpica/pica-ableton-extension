// Copyright (c) 2025-2026 Withpica Ltd. All rights reserved.

import { WarpMode } from "@ableton-extensions/sdk";
import { readOnly, searchWorks, workLabel, type WorkChoice, toRecordingChoices, toImportFiles, filesForRecording, formatLength, songTempo, songKey, tempoPlan, tempoChoice, keyNote, tempFileName, downloadToFile, removeTemp, trackName, ImportCancelled, fileFailureReason, type ImportStep, type ReadOnlyClient } from "../pica/importFromPica";
import { readApiKey } from "../pica/keyStore";
import { songSearchHtml, songPickHtml, importRecordingHtml, importFilesHtml, importTempoHtml, importReportHtml } from "../dialogHtml";
import { connectAndStoreKey, withReconnect, safeParse } from "../pica/connect";
import type { Host } from "../host";
import { BASE_URL, picaClient, yieldBetweenModals, showDialog, showError, showLink } from "./common";

const IMPORT_W = 480;

const SONG_SEARCH_H = 300;

const SONG_PICK_H = 460;

const IMPORT_FILES_H = 520;

const IMPORT_TEMPO_H = 360;

const IMPORT_REPORT_H = 460;

/**
 * Ask for part of a song's title, search the catalogue in PICA, and pick one
 * of the matches (straight through when there is exactly one). Nothing is
 * suggested before anything is typed. Shared by import and share.
 */
export async function pickSong(
  context: Host,
  search: (text: string) => Promise<WorkChoice[]>,
  heading: string,
  hint: string,
): Promise<WorkChoice | undefined> {
  let notice = "";
  let typed = "";
  for (;;) {
    const ask = safeParse(
      await context.ui.showModalDialog(
        `data:text/html,${encodeURIComponent(songSearchHtml(heading, hint, notice, typed))}`,
        IMPORT_W,
        SONG_SEARCH_H,
      ),
    ) as { cancelled?: boolean; value?: string };
    typed = ask.value?.trim() ?? "";
    if (ask.cancelled || !typed) return undefined;
    const found = await search(typed);
    if (found.length === 0) {
      notice = `nothing in your catalogue matches "${typed}". try fewer letters, or the artist.`;
      continue;
    }
    if (found.length === 1) return found[0];
    const pick = safeParse(
      await context.ui.showModalDialog(
        `data:text/html,${encodeURIComponent(
          songPickHtml(heading, typed, found.map((w) => ({ id: w.id, label: workLabel(w) }))),
        )}`,
        IMPORT_W,
        SONG_PICK_H,
      ),
    ) as { cancelled?: boolean; again?: boolean; id?: string };
    if (pick.cancelled) return undefined;
    if (pick.again) {
      notice = "";
      continue;
    }
    return found.find((w) => w.id === pick.id);
  }
}

/**
 * Import from PICA: which song → which recording (only when there is more
 * than one) → which files → tempo (only when it matters) → download, import,
 * one new track per file at bar 1 → report. Writes nothing to PICA.
 */
export async function runImport(context: Host): Promise<void> {
  const storageDir = context.environment.storageDirectory;
  const tempDir = context.environment.tempDirectory;
  if (!storageDir || !tempDir) {
    await showError(context, "no storage or temp folder is available, so nothing can be imported.");
    return;
  }
  let apiKey = await readApiKey(storageDir);
  if (!apiKey) {
    apiKey = await connectAndStoreKey(context, storageDir);
    if (!apiKey) return;
  }
  let currentKey = apiKey!;
  const read = <T>(fn: (c: ReadOnlyClient) => Promise<T>) =>
    withReconnect(
      context,
      storageDir,
      (key: string) => fn(readOnly(picaClient(key))),
      currentKey,
      (fresh) => {
        currentKey = fresh;
      },
    );

  // 1. Which song: searched in PICA by what was typed.
  const work = await pickSong(
    context,
    (text) => read((c) => searchWorks(c, text)),
    "pica / import a song",
    "bring a song's stems from your pica catalogue into this set. nothing in pica changes.",
  );
  if (!work) return;

  // 2. Which recording, and its files.
  const [recordings, files, workMeta] = await read(async (c) => {
    const recs = toRecordingChoices(await c.read("pica_recordings_query", { work_id: work.id, limit: 50 }));
    const fs = toImportFiles(await c.read("pica_audio_query", { work_id: work.id, limit: 200 }));
    const inspected = (await c.read("pica_works_inspect", { id: work.id, sections: ["basic"] }).catch(
      () => null,
    )) as { work?: { metadata?: unknown } } | null;
    return [recs, fs, inspected?.work?.metadata ?? null] as const;
  });
  let recordingId: string | null = null;
  if (recordings.length > 1) {
    await yieldBetweenModals();
    const recAns = safeParse(
      await context.ui.showModalDialog(
        `data:text/html,${encodeURIComponent(importRecordingHtml(work.title, recordings))}`,
        IMPORT_W,
        Math.min(520, 200 + recordings.length * 34),
      ),
    ) as { cancelled?: boolean; id?: string };
    if (recAns.cancelled || !recAns.id) return;
    recordingId = recAns.id;
  } else if (recordings.length === 1) {
    recordingId = recordings[0]!.id;
  }
  const { stems, master } = filesForRecording(files, recordingId);
  const offered = [...stems, ...(master ? [master] : [])];
  if (offered.length === 0) {
    await showLink(
      context,
      "pica — nothing to import",
      `"${work.title}" has no audio in pica yet.`,
      `${BASE_URL}/inspect/works/${work.id}`,
    );
    return;
  }

  // 3. Which files.
  await yieldBetweenModals();
  const filesAns = safeParse(
    await context.ui.showModalDialog(
      `data:text/html,${encodeURIComponent(
        importFilesHtml(
          work.title,
          offered.map((f) => ({
            id: f.id,
            label: f.label,
            length: formatLength(f.durationSeconds),
            master: f === master,
          })),
        ),
      )}`,
      IMPORT_W,
      IMPORT_FILES_H,
    ),
  ) as { cancelled?: boolean; ids?: string[]; prefix?: boolean };
  if (filesAns.cancelled) return;
  const chosen = offered.filter((f) => (filesAns.ids ?? []).includes(f.id));
  if (chosen.length === 0) {
    await showError(context, "nothing was ticked, so nothing was imported.");
    return;
  }

  // 4. Tempo, asked only when it matters; the key is only reported.
  const song = context.application.song;
  const sessionHasContent = song.tracks.some((t) => t.arrangementClips.length > 0);
  const tempo = songTempo(workMeta, files);
  const plan = tempoPlan(tempo, song.tempo, sessionHasContent);
  let answer: "song" | "session" | undefined;
  if (plan.kind === "ask") {
    await yieldBetweenModals();
    const tAns = safeParse(
      await context.ui.showModalDialog(
        `data:text/html,${encodeURIComponent(importTempoHtml(plan.song.bpm, plan.song.source, plan.sessionBpm))}`,
        IMPORT_W,
        IMPORT_TEMPO_H,
      ),
    ) as { cancelled?: boolean; tempo?: string };
    if (tAns.cancelled) return;
    answer = tAns.tempo === "session" ? "session" : "song";
  }
  const choice = tempoChoice(plan, answer);
  const keyLine = keyNote(songKey(workMeta, files), {
    rootNote: song.rootNote,
    scaleName: song.scaleName,
    scaleMode: song.scaleMode,
  });

  // 5. Download, import into the project, one new track per file at bar 1.
  if (choice.setTempo !== null) song.tempo = choice.setTempo;
  const lines: string[] = [];
  let cancelled = false;
  await context.ui.withinProgressDialog(`importing "${work.title}"…`, { progress: 0 }, async (update, signal) => {
    for (let i = 0; i < chosen.length; i++) {
      const f = chosen[i]!;
      if (signal.aborted) {
        cancelled = true;
        break;
      }
      const at = (part: number) => Math.round(((i + part) / chosen.length) * 100);
      let temp = "";
      let step: ImportStep | null = null;
      try {
        step = "download";
        await update(`downloading ${f.label} (${i + 1} of ${chosen.length})…`, at(0));
        const url = await read((c) => c.playbackUrl(f.id));
        let last = -1;
        temp = await downloadToFile(fetch, url, tempDir, tempFileName(f), {
          signal,
          onProgress: (fr) => {
            const pct = fr === null ? at(0) : at(fr * 0.9);
            if (pct !== last) {
              last = pct;
              void update(`downloading ${f.label} (${i + 1} of ${chosen.length})…`, pct);
            }
          },
        });
        step = "add";
        await update(`adding ${f.label} to the set…`, at(0.95));
        const imported = await context.resources.importIntoProject(temp);
        const track = await song.createAudioTrack();
        track.name = trackName(f, work.title, filesAns.prefix === true);
        const clip = await track.createAudioClip({ filePath: imported, startTime: 0, isWarped: choice.warp });
        if (choice.warp) clip.warpMode = WarpMode.Complex;
        lines.push(`${f.label}: imported.`);
      } catch (e) {
        if (e instanceof ImportCancelled) {
          cancelled = true;
          break;
        }
        console.error("[pica import]", f.label, e);
        lines.push(`${f.label}: not imported (${fileFailureReason(step)}).`);
      } finally {
        if (temp) await removeTemp(temp);
      }
    }
  });
  if (cancelled) lines.push("cancelled. the files listed as imported stay in the set; the rest weren't downloaded.");

  // 6. Report.
  if (plan.kind === "unknown") lines.push("tempo unknown, so the stems play as recorded.");
  else if (choice.setTempo !== null) {
    lines.push(`tempo set to ${choice.setTempo} bpm (${tempo!.source === "session" ? "from the session" : "measured"}). the stems play as recorded.`);
  } else if (choice.warp) lines.push(`kept this set's tempo (${song.tempo} bpm); the stems are stretched to fit.`);
  else lines.push(`the set is already at the song's tempo (${song.tempo} bpm).`);
  if (keyLine) lines.push(keyLine);
  await yieldBetweenModals();
  await showDialog(context, importReportHtml(lines, `${BASE_URL}/inspect/works/${work.id}`), IMPORT_REPORT_H);
}
