// Copyright (c) 2025-2026 Withpica Ltd. All rights reserved.

import { consentForKey, withConsent } from "../pica/consent";
import interfaceHtml from "../../ui/interface.html";
import { injectFlatStyle } from "../dialogStyles";
import { PicaMcpClient } from "../core/mcpClient";
import { readApiKey } from "../pica/keyStore";
import { ensureIdentity } from "../pica/identity";
import { readSong, type SongLike } from "../session/read";
import { buildMetadata, buildSummary } from "../core/snapshot";
import { derivePartTree } from "../core/parts";
import { ensureIntroduced, registerSet, findExistingRegistration, DuplicateWorkError, createRecordingForWork, NEW_VERSION_TYPES, coerceVersionType } from "../core/register";
import { buildPrefillTree, loadExistingCredits, type CreditOutcome, type ExistingCredit } from "../core/credits";
import { fetchPeopleCandidates, candidateNames, resolvePersonId, type PersonCandidate } from "../core/people";
import { peopleSuggestScript, toSuggestPeople } from "../peopleSuggest";
import { detectSpliceSamples, saveSpliceSamples } from "../core/samples";
import { duplicateChoiceHtml, type StepResult } from "../dialogHtml";
import { connectAndStoreKey, withReconnect, safeParse } from "../pica/connect";
import { ensureMasterOwnership, type MasterOwnershipOutcome } from "../core/ownership";
import { registerPhaseLabel } from "../storyCopy";
import type { Host } from "../host";
import { pickPeople, runCreditsFlow, runWritersFlow } from "./attribution";
import { BASE_URL, picaClient, PANEL_W, PANEL_H, CHOICE_W, CHOICE_H, describeConnection, gateWrites, type ClientRunner, showError, showReport } from "./common";
import { runReportFollowOn } from "./followOn";

const interfaceHtmlFlat = injectFlatStyle(interfaceHtml);

export async function runRegister(context: Host, hostApiVersion: string): Promise<void> {
  const storageDir = context.environment.storageDirectory;
  if (!storageDir) {
    await showError(context, "No storage directory available — cannot read the PICA key.");
    return;
  }
  let apiKey = await readApiKey(storageDir);
  if (!apiKey) {
    apiKey = await connectAndStoreKey(context, storageDir);
    if (!apiKey) return; // user backed out — no error dialog
  }
  // Nothing is written to PICA without the person's tick (contract C1–C3).
  const consent = await gateWrites(context, storageDir, apiKey);
  if (!consent) return;
  // A reconnect mid-command may link another account: its writes wait for its own tick (C4).
  const ticks = consentForKey(apiKey, consent, (k) => gateWrites(context, storageDir, k));

  // 1. Read the whole Set (independent of the right-clicked track).
  const snapshot = readSong(context.application.song as unknown as SongLike);
  const summary = buildSummary(snapshot);
  const metadata = buildMetadata(snapshot); // the tick is added at the write, for the key in use
  const derivedKey = String(metadata["key"] ?? "");

  // Fetch the org's people once, up front — powers the artist typeahead here and
  // the credit/writer typeaheads later (one fetch for the whole flow). Best-effort.
  // The connected account resolves alongside it (ADR-259) so naming the
  // destination costs no extra wall-clock before the panel paints.
  // The account's own name is also searched for (fetchPeopleCandidates), so
  // the identity resolves first; it is cached after the first run.
  const identity = await ensureIdentity(BASE_URL, storageDir, apiKey).catch(() => null);
  const ownName = identity?.fullName ?? null;
  const [loadedPeople, destination] = await Promise.all([
    fetchPeopleCandidates(picaClient(apiKey), ownName).catch((): PersonCandidate[] | null => null),
    describeConnection(storageDir, apiKey),
  ]);
  // null: the people did not load at all. The fields then say so instead of
  // looking like plain boxes; names still resolve when saved.
  const peopleLoaded = loadedPeople !== null;
  const candidates: PersonCandidate[] = loadedPeople ?? [];

  // 2. Confirm-and-edit panel. Title + artist are user-entered (the Set has neither).
  const prefillJson = JSON.stringify({ summary, key: derivedKey, workType: "song" }).replace(/</g, "\\u003c");
  const namesJson = JSON.stringify(candidateNames(candidates)).replace(/</g, "\\u003c");
  const destinationJson = JSON.stringify(destination).replace(/</g, "\\u003c");
  const injected = interfaceHtmlFlat.replace(
    "</head>",
    `<script>window.__PICA_PREFILL__ = ${prefillJson}; window.__PICA_PEOPLE_NAMES__ = ${namesJson}; ` +
      `window.__PICA_DESTINATION__ = ${destinationJson};</script>` +
      peopleSuggestScript(toSuggestPeople(candidates, ownName), peopleLoaded) +
      `</head>`,
  );
  const url = `data:text/html,${encodeURIComponent(injected)}`;
  const raw = await context.ui.showModalDialog(url, PANEL_W, PANEL_H);

  let answer: { cancelled?: boolean; title?: string; artistName?: string; workType?: string; key?: string };
  try {
    answer = JSON.parse(raw);
  } catch {
    return; // dialog dismissed without a valid payload
  }
  if (answer.cancelled || !answer.title || !answer.artistName) return;

  let primaryArtistId = resolvePersonId(answer.artistName, candidates);
  // Not one of the loaded people: ask PICA by name, so someone past what the
  // dialog loaded (a one-word name, a band) is still found, then offer them.
  {
    const typed = answer.artistName.trim();
    const runOnce: ClientRunner = (fn) => fn(picaClient(apiKey));
    const picked = await pickPeople(context, runOnce, [typed], candidates, "artist");
    if (!picked) return;
    const chosen = picked.get(typed);
    if (chosen) {
      primaryArtistId = chosen.id;
      answer.artistName = chosen.name;
    }
  }

  // 3. Register (declare identity → dup-check → create), with a cancellable progress dialog.
  const client = picaClient(apiKey);
  const liveVersion = hostApiVersion ? `(api ${hostApiVersion})` : "";

  // Hold the live key in a mutable local so one reconnect (register OR credits
  // phase) carries the fresh key forward to every later call in this run —
  // avoids a second Connect prompt when the register phase already re-keyed.
  let currentKey = apiKey!;

  // Build the client lazily so a 401 mid-register can reconnect and swap the key.
  const runWithClient = <T>(fn: (c: PicaMcpClient) => Promise<T>) =>
    withReconnect(
      context,
      storageDir,
      async (key: string) => {
        await ticks.forKey(key); // contract C4: a new account ticks before its first write
        return fn(picaClient(key));
      },
      currentKey,
      (fresh) => {
        currentKey = fresh;
      },
    );

  const result = await context.ui.withinProgressDialog(
    registerPhaseLabel("introduce", answer.title!),
    { progress: 10 },
    async (update) => {
      // ensureIntroduced + registerSet are the register-phase network calls; run
      // them through the reconnect wrapper so a 401 mints a fresh key once and
      // retries (the whole pair re-runs on retry). A DuplicateWorkError is not a
      // 401 → it propagates unchanged to the catch below.
      return runWithClient(async (c) => {
        await update(registerPhaseLabel("introduce", answer.title!), 25);
        await ensureIntroduced(c, liveVersion);
        await update(registerPhaseLabel("register", answer.title!), 65);
        return registerSet(c, {
          title: answer.title!,
          artistName: answer.artistName!,
          workType: answer.workType || "song",
          key: answer.key || derivedKey,
          metadata: withConsent(metadata, ticks.current()),
          summary,
          primaryArtistId,
        });
      });
    },
  ).catch(async (e: unknown) => {
    if (e instanceof DuplicateWorkError) {
      const raw = await context.ui.showModalDialog(
        `data:text/html,${encodeURIComponent(duplicateChoiceHtml(answer.title!, NEW_VERSION_TYPES))}`,
        CHOICE_W,
        CHOICE_H,
      );
      const choice = safeParse(raw); // {} on close → treated as cancel
      const tree = derivePartTree(snapshot);

      // RT-2: best-effort Splice capture whenever the Set is attributed to a
      // recording on the duplicate path (new version OR completing the existing
      // master). Idempotent; returns the added count so the duplicate report can
      // surface it (AC-6).
      const captureSplice = async (recId: string): Promise<number> => {
        const samples = detectSpliceSamples(snapshot);
        if (!samples.length) return 0;
        const outcome = await runWithClient((c) => saveSpliceSamples(c, recId, samples)).catch(() => undefined);
        return outcome?.added ?? 0;
      };

      // Write the 100% master split (no owner yet) on a recording WE mint on the duplicate
      // path (new version, or completing the existing work's master) — same as the
      // fresh-register path. Idempotent (skips if a master split exists) and a
      // starting position the owner refines/reassigns in /inspect. Best-effort: a
      // non-401 failure is reported, never thrown (401 is handled inside
      // runWithClient). NOT called when adding to a pre-existing recording (not
      // necessarily ours to claim).
      const captureOwnership = async (
        recId: string,
      ): Promise<MasterOwnershipOutcome["status"]> =>
        runWithClient((c) => ensureMasterOwnership(c, recId))
          .then((o) => o.status)
          .catch(() => "failed" as const);

      if (choice.action === "newVersion") {
        const versionType = coerceVersionType(choice.versionType);
        const { recordingId } = await runWithClient((c) =>
          createRecordingForWork(c, {
            workId: e.existingWorkId,
            title: answer.title!,
            artistName: answer.artistName!,
            versionType,
            primaryArtistId,
          }),
        );
        const masterOwnership = await captureOwnership(recordingId);
        const spliceLogged = await captureSplice(recordingId);
        const credits = await runCreditsFlow(context, runWithClient, recordingId, buildPrefillTree(tree, []), [], candidates, peopleLoaded);
        const action = await showReport(context, {
          action: "version",
          title: answer.title!,
          workId: e.existingWorkId,
          recordingId,
          masterOwnership,
          spliceLogged,
          credits,
        });
        await runReportFollowOn(context, runWithClient, action, e.existingWorkId, recordingId, answer.title!, destination);
        return undefined;
      }

      if (choice.action === "existing") {
        const found = await findExistingRegistration(client, answer.title!);
        let recordingId = found?.recordingId ?? null;
        let existing: ExistingCredit[] = [];
        // Only claim master ownership when WE mint the recording below; adding
        // credits to a pre-existing recording must not assert ownership over it.
        let masterOwnership: MasterOwnershipOutcome["status"] | undefined;
        if (recordingId) {
          existing = await loadExistingCredits(client, recordingId);
        } else {
          // Work exists without a recording → complete it: create the master.
          // findExistingRegistration matched by exact title; for a title-deduped catalog
          // its work and e.existingWorkId are the same work — create the master there.
          const created = await runWithClient((c) =>
            createRecordingForWork(c, {
              workId: e.existingWorkId,
              title: answer.title!,
              artistName: answer.artistName!,
              versionType: "master",
              primaryArtistId,
            }),
          );
          recordingId = created.recordingId;
          masterOwnership = await captureOwnership(recordingId);
        }
        const spliceLogged = await captureSplice(recordingId);
        const credits = await runCreditsFlow(context, runWithClient, recordingId, buildPrefillTree(tree, existing), existing, candidates, peopleLoaded);
        const action = await showReport(context, {
          action: "existing",
          title: answer.title!,
          workId: e.existingWorkId,
          recordingId,
          masterOwnership,
          spliceLogged,
          credits,
        });
        await runReportFollowOn(context, runWithClient, action, e.existingWorkId, recordingId, answer.title!, destination);
        return undefined;
      }

      return undefined; // cancel / unparseable
    }
    throw e;
  });

  if (!result || typeof result !== "object" || !("inspectUrl" in result)) return;

  const r = result as {
    workId: string;
    recordingId: string;
    inspectUrl: string;
    masterOwnership?: MasterOwnershipOutcome["status"];
  };
  // RT-2: auto-capture Splice samples used in the Set, before the success
  // dialog so its count can be surfaced. Best-effort + idempotent; a 401 reaches
  // the reconnect runner via runWithClient.
  let spliceLogged = 0;
  const detectedSplice = detectSpliceSamples(snapshot);
  if (detectedSplice.length) {
    const spliceOutcome = await runWithClient((c) =>
      saveSpliceSamples(c, r.recordingId, detectedSplice),
    ).catch(() => undefined);
    spliceLogged = spliceOutcome?.added ?? 0;
  }

  // Stage 2 + 3: offer the attribution + writers checklists right after register
  // (both skippable). Best-effort: the registration already succeeded, so a
  // checklist failure is captured into the report's StepResult, never an error
  // dialog. Their outcomes feed the ONE consolidated final report below.
  let credits: StepResult<CreditOutcome> | undefined;
  if (r.recordingId) {
    const tree = derivePartTree(snapshot);
    credits = await runCreditsFlow(
      context,
      runWithClient,
      r.recordingId,
      buildPrefillTree(tree, []),
      [],
      candidates,
      peopleLoaded,
    ).catch((e) => ({ state: "error" as const, error: e instanceof Error ? e.message : String(e) }));
  }

  const writers = await runWritersFlow(context, runWithClient, r.workId, candidates, peopleLoaded).catch(
    (e) => ({ state: "error" as const, error: e instanceof Error ? e.message : String(e) }),
  );

  const reportAction = await showReport(context, {
    action: "registered",
    title: answer.title!,
    workId: r.workId,
    recordingId: r.recordingId,
    masterOwnership: r.masterOwnership,
    spliceLogged,
    credits,
    writers,
  });
  await runReportFollowOn(context, runWithClient, reportAction, r.workId, r.recordingId, answer.title!, destination);
}
