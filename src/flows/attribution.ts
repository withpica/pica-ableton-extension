// Copyright (c) 2025-2026 Withpica Ltd. All rights reserved.

import creditsHtml from "../../ui/credits.html";
import writersHtml from "../../ui/writers.html";
import { injectFlatStyle } from "../dialogStyles";
import { serializeFrontier, saveCredits, type CreditOutcome, type ExistingCredit, type FrontierNode, type PrefillNode } from "../core/credits";
import { saveWriters, type WriterOutcome } from "../core/writers";
import { searchPeople, hasExactMatch, candidateNames, type PersonCandidate } from "../core/people";
import { peopleSuggestScript, toSuggestPeople, personLabel } from "../peopleSuggest";
import { personPickHtml, type StepResult } from "../dialogHtml";
import { safeParse } from "../pica/connect";
import { creditsPhaseLabel, writersPhaseLabel } from "../storyCopy";
import type { Host } from "../host";
import { type ClientRunner } from "./common";

const creditsHtmlFlat = injectFlatStyle(creditsHtml);

const writersHtmlFlat = injectFlatStyle(writersHtml);

const PERSON_PICK_W = 460;

const PERSON_PICK_H = 380;

const CREDITS_W = 540;

const CREDITS_H = 620;

const WRITERS_W = 480;

const WRITERS_H = 520;

/**
 * For each typed name that matches no loaded person, search PICA by that name
 * (accents ignored, any part of a name) and, when it finds people, ask which
 * one is meant, or a new person. One dialog per such name. Returns the picks
 * keyed by the trimmed typed name, or null when one is cancelled (the caller
 * writes nothing). Picked people join `candidates` for the steps after.
 * A failed search leaves the name as typed, as before.
 */
export async function pickPeople(
  context: Host,
  run: ClientRunner,
  names: readonly string[],
  candidates: PersonCandidate[],
  role: "artist" | "performer" | "writer",
): Promise<Map<string, PersonCandidate> | null> {
  const picked = new Map<string, PersonCandidate>();
  const fold = (x: string) => x.normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim().toLowerCase();
  const seen = new Set<string>();
  for (const raw of names) {
    const typed = raw.trim();
    if (!typed || seen.has(fold(typed)) || hasExactMatch(typed, candidates)) continue;
    seen.add(fold(typed));
    const found = await run((c) => searchPeople(c, typed)).catch(() => [] as PersonCandidate[]);
    if (found.length === 0) continue;
    const pick = safeParse(
      await context.ui.showModalDialog(
        `data:text/html,${encodeURIComponent(
          personPickHtml(
            role,
            typed,
            found.map((c) => ({
              id: c.id,
              label: personLabel(c.name, c.stageNames),
              same: fold(c.name) === fold(typed) || c.stageNames.some((st) => fold(st) === fold(typed)),
            })),
          ),
        )}`,
        PERSON_PICK_W,
        PERSON_PICK_H,
      ),
    ) as { cancelled?: boolean; id?: string };
    if (pick.cancelled) return null;
    const chosen = found.find((c) => c.id === pick.id);
    if (!chosen) continue; // a new person: the name goes in as typed
    picked.set(typed, chosen);
    if (!candidates.some((c) => c.id === chosen.id)) candidates.push(chosen);
  }
  // Same name typed in other rows: the same pick.
  for (const raw of names) {
    const typed = raw.trim();
    if (picked.has(typed)) continue;
    for (const [k, v] of picked) if (fold(k) === fold(typed)) picked.set(typed, v);
  }
  return picked;
}

/** The Stage-2 checklist: parts → panel → per-row credit writes → outcome report. */
export async function runCreditsFlow(
  context: Host,
  run: ClientRunner,
  recordingId: string,
  prefillNodes: PrefillNode[],
  existing: ExistingCredit[],
  candidates: PersonCandidate[],
  peopleLoaded = true,
): Promise<StepResult<CreditOutcome>> {
  const prefillJson = JSON.stringify({ tree: prefillNodes }).replace(/</g, "\\u003c");
  const namesJson = JSON.stringify(candidateNames(candidates)).replace(/</g, "\\u003c");
  const injected = creditsHtmlFlat.replace(
    "</head>",
    `<script>window.__PICA_PREFILL__ = ${prefillJson}; window.__PICA_PEOPLE_NAMES__ = ${namesJson};</script>` +
      peopleSuggestScript(toSuggestPeople(candidates), peopleLoaded) +
      `</head>`,
  );
  const raw = await context.ui.showModalDialog(
    `data:text/html,${encodeURIComponent(injected)}`,
    CREDITS_W,
    CREDITS_H,
  );

  let answer: { cancelled?: boolean; tree?: FrontierNode[] };
  try {
    answer = JSON.parse(raw);
  } catch {
    return { state: "skipped" }; // dialog dismissed
  }
  if (answer.cancelled || !Array.isArray(answer.tree)) return { state: "skipped" }; // skip writes nothing

  const rows = serializeFrontier(answer.tree);
  const picked = await pickPeople(context, run, rows.map((r) => r.performerName), candidates, "performer");
  if (!picked) return { state: "skipped" }; // cancelled at a pick: nothing written

  try {
    const outcomes = (await context.ui.withinProgressDialog(
      creditsPhaseLabel(),
      { progress: 30 },
      async () => run((c) => saveCredits(c, recordingId, rows, existing, candidates, picked)),
    )) as CreditOutcome[];
    return { state: "saved", outcomes };
  } catch (e) {
    return { state: "error", error: e instanceof Error ? e.message : String(e) };
  }
}

/** The Stage-3 writers step: names-only panel → pica_work_writers_add → outcome report. */
export async function runWritersFlow(
  context: Host,
  run: ClientRunner,
  workId: string,
  candidates: PersonCandidate[],
  peopleLoaded = true,
): Promise<StepResult<WriterOutcome>> {
  const namesJson = JSON.stringify(candidateNames(candidates)).replace(/</g, "\\u003c");
  const injected = writersHtmlFlat.replace(
    "</head>",
    `<script>window.__PICA_PEOPLE_NAMES__ = ${namesJson};</script>` +
      peopleSuggestScript(toSuggestPeople(candidates), peopleLoaded) +
      `</head>`,
  );
  const raw = await context.ui.showModalDialog(
    `data:text/html,${encodeURIComponent(injected)}`,
    WRITERS_W,
    WRITERS_H,
  );

  let answer: { cancelled?: boolean; names?: string[] };
  try {
    answer = JSON.parse(raw);
  } catch {
    return { state: "skipped" }; // dialog dismissed
  }
  if (answer.cancelled || !Array.isArray(answer.names)) return { state: "skipped" }; // skip writes nothing

  const picked = await pickPeople(context, run, answer.names, candidates, "writer");
  if (!picked) return { state: "skipped" }; // cancelled at a pick: nothing written
  // pica_work_writers_add takes names and links an exact match, so a picked
  // person goes in under their own name.
  const names = answer.names.map((n) => picked.get(n.trim())?.name ?? n);

  try {
    const outcomes = (await context.ui.withinProgressDialog(
      writersPhaseLabel(),
      { progress: 30 },
      async () => run((c) => saveWriters(c, workId, names)),
    )) as WriterOutcome[];
    return { state: "saved", outcomes };
  } catch (e) {
    return { state: "error", error: e instanceof Error ? e.message : String(e) };
  }
}
