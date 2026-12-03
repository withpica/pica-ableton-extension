// Copyright (c) 2024-2026 Withpica Ltd. All rights reserved.

import { ConsentDeclinedError, consentForKey, ensureConsent, withConsent } from "./pica/consent";
import { initialize, WarpMode, type ActivationContext, type ExtensionContext } from "@ableton-extensions/sdk";
import interfaceHtml from "../ui/interface.html";
import creditsHtml from "../ui/credits.html";
import writersHtml from "../ui/writers.html";
import audioHtml from "../ui/audio.html";
import { injectFlatStyle } from "./dialogStyles";

const interfaceHtmlFlat = injectFlatStyle(interfaceHtml);
const creditsHtmlFlat = injectFlatStyle(creditsHtml);
const writersHtmlFlat = injectFlatStyle(writersHtml);
const audioHtmlFlat = injectFlatStyle(audioHtml);
import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { PicaMcpClient } from "./pica/mcpClient";
import {
  readOnly,
  searchWorks,
  workLabel,
  type WorkChoice,
  toRecordingChoices,
  toImportFiles,
  filesForRecording,
  formatLength,
  songTempo,
  songKey,
  tempoPlan,
  tempoChoice,
  keyNote,
  tempFileName,
  downloadToFile,
  removeTemp,
  trackName,
  ImportCancelled,
  fileFailureReason,
  importErrorMessage,
  type ImportStep,
  type ImportFile,
  type ReadOnlyClient,
} from "./pica/importFromPica";
import { readApiKey, readCredentials, keyPrefix } from "./pica/keyStore";
import { ensureIdentity, destinationLine } from "./pica/identity";
import { readSong, type SongLike } from "./session/read";
import { buildMetadata, buildSummary } from "./session/snapshot";
import { derivePartTree } from "./session/parts";
import {
  ensureIntroduced,
  introductionFor,
  registerSet,
  findExistingRegistration,
  DuplicateWorkError,
  createRecordingForWork,
  NEW_VERSION_TYPES,
  coerceVersionType,
} from "./pica/register";
import {
  buildPrefillTree,
  serializeFrontier,
  loadExistingCredits,
  saveCredits,
  type CreditOutcome,
  type ExistingCredit,
  type FrontierNode,
  type PrefillNode,
} from "./pica/credits";
import { saveWriters, type WriterOutcome } from "./pica/writers";
import {
  fetchPeopleCandidates,
  searchPeople,
  hasExactMatch,
  candidateNames,
  resolvePersonId,
  fetchEmailContacts,
  type PersonCandidate,
  type EmailContact,
} from "./pica/people";
import { peopleSuggestScript, toSuggestPeople, personLabel } from "./peopleSuggest";
import { detectSpliceSamples, saveSpliceSamples } from "./pica/samples";
import {
  messageHtml,
  linkMessageHtml,
  finalReportHtml,
  duplicateChoiceHtml,
  titlePromptHtml,
  personPickHtml,
  deliverHtml,
  LINK_MADE_BODY,
  songSearchHtml,
  songPickHtml,
  importRecordingHtml,
  importFilesHtml,
  importTempoHtml,
  importReportHtml,
  deliverConfirmHtml,
  stemsReportHtml,
  shareStemsHtml,
  accountHtml,
  consentHtml,
  disconnectConfirmHtml,
  type RegisterReport,
  type StepResult,
} from "./dialogHtml";
import { deliverWork, isDeliverableEmail, createWorkLink, recipientEmail } from "./pica/deliver";
import { mapAudioQueryToStems, selectionParam, fetchWorkAudio } from "./pica/shareStems";
import { isAudioTrack, deriveRenderTargets, computeSongEnd, type TrackLike } from "./session/renderTargets";
import { locatorOptions, resolveRange, type CueLike, type RangeChoice } from "./session/locatorRange";
import { uploadRenderedStem, exceedsCap, MAX_UPLOAD_BYTES } from "./pica/audioUpload";
import {
  connectAndStoreKey,
  withReconnect,
  safeParse,
  disconnect,
} from "./pica/connect";
import { ensureMasterOwnership, type MasterOwnershipOutcome } from "./pica/ownership";
import {
  stemsOpenerLabel,
  stemPhaseLabel,
  IDLE_LINES,
  deliverPhaseLabel,
  linkPhaseLabel,
  registerPhaseLabel,
  creditsPhaseLabel,
  writersPhaseLabel,
} from "./storyCopy";
import { withStory } from "./progress";

const BASE_URL = "https://withpica.com";

/**
 * A PICA client for this extension. It introduces itself when PICA's
 * introduction gate refuses a call (an API key idle for over 24 hours), so a
 * read made before a flow's own introduction is never silently refused: the
 * people list loaded empty for exactly that reason (founder smoke 2026-11-25).
 */
function picaClient(apiKey: string, liveVersion = ""): PicaMcpClient {
  return new PicaMcpClient({ baseUrl: BASE_URL, apiKey, introduceAs: introductionFor(liveVersion) });
}
const PANEL_W = 460;
const PANEL_H = 520;
const CHOICE_W = 480;
const CHOICE_H = 380;

export function activate(activation: ActivationContext): void {
  // Capture the host API version from the ActivationContext before initialize consumes it.
  const hostApiVersion: string = activation.hostApiVersion;

  const context = initialize(activation, "1.0.0");
  const COMMAND_ID = "pica.registerSet";

  context.commands.registerCommand(COMMAND_ID, () => {
    // Fire and forget; all surfaced state goes through dialogs.
    void runRegister(context, hostApiVersion).catch((e) => {
      if (e instanceof ConsentDeclinedError) return; // nothing sent, by the person's choice
      void showError(context, e instanceof Error ? e.message : String(e));
    });
  });

  // No global scope exists — offer the action by right-clicking a track.
  void context.ui.registerContextMenuAction("AudioTrack", "Register set in PICA", COMMAND_ID);
  void context.ui.registerContextMenuAction("MidiTrack", "Register set in PICA", COMMAND_ID);

  // Standalone "Send stems to PICA": resolve an already-registered work by title,
  // then run the render/upload loop against its master recording.
  const SEND_STEMS_ID = "pica.sendStems";
  context.commands.registerCommand(SEND_STEMS_ID, () => {
    void runSendStemsStandalone(context, hostApiVersion).catch((e) => {
      if (e instanceof ConsentDeclinedError) return; // nothing sent, by the person's choice
      void showError(context, e instanceof Error ? e.message : String(e));
    });
  });
  void context.ui.registerContextMenuAction("AudioTrack", "Log stems in pica", SEND_STEMS_ID);
  void context.ui.registerContextMenuAction("MidiTrack", "Log stems in pica", SEND_STEMS_ID);

  const DELIVER_ID = "pica.deliver";
  context.commands.registerCommand(DELIVER_ID, () => {
    void runDeliverStandalone(context, hostApiVersion).catch((e) => {
      if (e instanceof ConsentDeclinedError) return; // nothing sent, by the person's choice
      void showError(context, e instanceof Error ? e.message : String(e));
    });
  });
  void context.ui.registerContextMenuAction("AudioTrack", "Share with… (PICA)", DELIVER_ID);
  void context.ui.registerContextMenuAction("MidiTrack", "Share with… (PICA)", DELIVER_ID);

  // Import from PICA: bring a song's stems from the catalogue into this Set.
  // Read-only on PICA (src/pica/importFromPica.ts READ_ONLY_TOOLS).
  const IMPORT_ID = "pica.import";
  context.commands.registerCommand(IMPORT_ID, () => {
    void runImport(context).catch((e) => {
      console.error("[pica import]", e);
      void showError(context, importErrorMessage(e instanceof Error ? e.message : String(e)));
    });
  });
  void context.ui.registerContextMenuAction("AudioTrack", "Import from PICA…", IMPORT_ID);
  void context.ui.registerContextMenuAction("MidiTrack", "Import from PICA…", IMPORT_ID);

  // ADR-259: the deliberate route to "who am I connected as", and the only way
  // to change account or sign out without editing the filesystem. Until this
  // existed the connect flow could ONLY be reached by having no key or by a
  // 401 / insufficient scope, so a user validly connected to the WRONG account
  // had no route to it at all.
  const ACCOUNT_ID = "pica.account";
  context.commands.registerCommand(ACCOUNT_ID, () => {
    void runAccount(context).catch((e) => {
      void showError(context, e instanceof Error ? e.message : String(e));
    });
  });
  void context.ui.registerContextMenuAction("AudioTrack", "PICA account…", ACCOUNT_ID);
  void context.ui.registerContextMenuAction("MidiTrack", "PICA account…", ACCOUNT_ID);
}

const ACCOUNT_W = 460;
const ACCOUNT_H = 340;
const DISCONNECT_H = 400;

/** The host will not open a second modal in the turn the previous one closes. */
function yieldBetweenModals(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 250));
}

/**
 * Resolve the connected account for display. Best-effort by contract: a dialog
 * that cannot name the destination still opens and says the account is
 * unconfirmed, which is a weaker warning than a hidden one but never a
 * blocked write.
 */
async function describeConnection(
  storageDir: string,
  apiKey: string,
): Promise<string> {
  const identity = await ensureIdentity(BASE_URL, storageDir, apiKey).catch(
    () => null,
  );
  return destinationLine(identity);
}

/** The account surface: show who this install writes as, then switch or disconnect. */
async function runAccount(context: ExtensionContext<"1.0.0">): Promise<void> {
  const storageDir = context.environment.storageDirectory;
  if (!storageDir) {
    await showError(context, "no storage directory available, cannot read the pica key.");
    return;
  }

  const creds = await readCredentials(storageDir);
  if (!creds) {
    // Not connected at all: the useful thing is the connect flow itself, not a
    // dialog telling them so.
    const key = await connectAndStoreKey(context, storageDir);
    if (!key) return;
    await yieldBetweenModals();
    await showDialog(
      context,
      messageHtml("pica / connected", await describeConnection(storageDir, key)),
      260,
    );
    return;
  }

  const identity =
    creds.identity ??
    (await ensureIdentity(BASE_URL, storageDir, creds.apiKey).catch(() => null));

  const action = await context.ui.showModalDialog(
    `data:text/html,${encodeURIComponent(
      accountHtml(
        destinationLine(identity),
        keyPrefix(creds.apiKey),
        identity?.resolvedAt ? identity.resolvedAt.slice(0, 10) : null,
      ),
    )}`,
    ACCOUNT_W,
    ACCOUNT_H,
  );

  if (action === "switch") {
    await yieldBetweenModals();
    // A fresh mint overwrites the key AND re-resolves the identity, so the
    // cached account can never outlive the key it described.
    const key = await connectAndStoreKey(context, storageDir);
    if (!key) return;
    await yieldBetweenModals();
    await showDialog(
      context,
      messageHtml("pica / switched", await describeConnection(storageDir, key)),
      260,
    );
    return;
  }

  if (action === "disconnect") {
    await yieldBetweenModals();
    const raw = await context.ui.showModalDialog(
      `data:text/html,${encodeURIComponent(
        disconnectConfirmHtml(
          destinationLine(identity),
          keyPrefix(creds.apiKey),
        ),
      )}`,
      ACCOUNT_W,
      DISCONNECT_H,
    );
    const answer = safeParse(raw) as { confirmed?: boolean };
    if (answer.confirmed !== true) return;
    const removed = await disconnect(storageDir);
    await yieldBetweenModals();
    await showDialog(
      context,
      messageHtml(
        "pica / disconnected",
        removed
          ? "this machine has forgotten the key. the key itself stays valid at pica until you revoke it in your connection settings."
          : "there was no stored key to forget.",
      ),
      260,
    );
  }
}

/**
 * The "your music stays yours" gate (src/pica/consent.ts): the person's stored tick, or their
 * answer now. Null = nothing may be written to PICA; the caller stops without an error dialog.
 */
async function gateWrites(context: ExtensionContext<"1.0.0">, storageDir: string, apiKey: string) {
  return ensureConsent(storageDir, apiKey, async (copy) => {
    const raw = await context.ui.showModalDialog(`data:text/html,${encodeURIComponent(consentHtml(copy))}`, PANEL_W, 260);
    try {
      return (JSON.parse(raw) as { agreed?: boolean }).agreed === true;
    } catch {
      return false;
    }
  });
}

async function runRegister(context: ExtensionContext<"1.0.0">, hostApiVersion: string): Promise<void> {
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

const AUDIO_W = 520;
const AUDIO_H = 600;
const PERSON_PICK_W = 460;
const PERSON_PICK_H = 380;
const TITLE_W = 460;
const TITLE_H = 250;
const MAX_MB = Math.round(MAX_UPLOAD_BYTES / 1048576);
const STORY_INTERVAL_MS = 2500;

/**
 * Stage 3: render the chosen audio tracks pre-fx and upload each as a stem
 * linked to the work's master recording. Shared by the in-flow hook (after
 * register) and the standalone "Send stems to PICA" command.
 */
async function runSendStems(
  context: ExtensionContext<"1.0.0">,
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

/** Standalone entry: connect (if needed) → ask which work → resolve it → send stems. */
async function runSendStemsStandalone(context: ExtensionContext<"1.0.0">, hostApiVersion: string): Promise<void> {
  const storageDir = context.environment.storageDirectory;
  if (!storageDir) {
    await showError(context, "No storage directory available — cannot read the PICA key.");
    return;
  }
  let apiKey = await readApiKey(storageDir);
  if (!apiKey) {
    apiKey = await connectAndStoreKey(context, storageDir);
    if (!apiKey) return;
  }
  const consent = await gateWrites(context, storageDir, apiKey);
  if (!consent) return;
  const ticks = consentForKey(apiKey, consent, (k) => gateWrites(context, storageDir, k));
  let currentKey = apiKey!;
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
  const liveVersion = hostApiVersion ? `(api ${hostApiVersion})` : "";

  const titleRaw = await context.ui.showModalDialog(
    `data:text/html,${encodeURIComponent(titlePromptHtml())}`,
    TITLE_W,
    TITLE_H,
  );
  const parsed = safeParse(titleRaw) as { title?: string; cancelled?: boolean };
  const title = parsed.title?.trim();
  if (parsed.cancelled || !title) return;

  const found = await runWithClient(async (c) => {
    await ensureIntroduced(c, liveVersion);
    return findExistingRegistration(c, title);
  });
  if (!found?.recordingId) {
    await showError(
      context,
      `no registered work titled "${title}" found. register the Set in PICA first, then send stems.`,
    );
    return;
  }
  await runSendStems(
    context,
    runWithClient,
    found.workId,
    found.recordingId,
    title,
    await describeConnection(storageDir, currentKey),
  );
}

/**
 * Stage 5: send a registered work to a recipient by email via pica_share_send.
 * Shared by the in-flow report hook and the standalone command. Surfaces every
 * failure to the user via showError, like the stems follow-on (runReportFollowOn
 * now reports a stems failure rather than swallowing it).
 */
async function runDeliver(
  context: ExtensionContext<"1.0.0">,
  run: ClientRunner,
  workId: string,
  workTitle: string,
  destination: string,
): Promise<void> {
  // Query audio files for this work and show a stem picker when there are multiple.
  // Best-effort: any failure or empty result skips the picker (never blocks the share).
  let includedFileIds: string[] | undefined;
  try {
    const stems = mapAudioQueryToStems(await run((c) => fetchWorkAudio(c, workId)));
    if (stems.length > 1) {
      const pickerRaw = await context.ui.showModalDialog(
        `data:text/html,${encodeURIComponent(shareStemsHtml(stems))}`,
        DELIVER_W,
        STEM_PICKER_H,
      );
      const pickerAns = safeParse(pickerRaw) as { cancelled?: boolean; ids?: string[] };
      if (pickerAns.cancelled) return;
      const chosen = pickerAns.ids ?? [];
      if (chosen.length === 0) {
        await showError(context, "select at least one stem, or cancel.");
        return;
      }
      includedFileIds = selectionParam(stems.map((s) => s.id), chosen);
    }
    // stems.length <= 1: share all (includedFileIds stays undefined)
  } catch {
    // best-effort: skip the picker on any query error
  }

  // The catalogue's people with an email, to fill the recipient. Best-effort
  // (no suggestions on any error) and held only for this dialog: not stored,
  // not logged.
  let contacts: EmailContact[] = [];
  try {
    contacts = await run((c) => fetchEmailContacts(c));
  } catch {
    contacts = [];
  }

  const raw = await context.ui.showModalDialog(
    `data:text/html,${encodeURIComponent(deliverHtml(workTitle, destination, contacts))}`,
    DELIVER_W,
    DELIVER_H,
  );
  const ans = safeParse(raw) as {
    cancelled?: boolean;
    mode?: string;
    email?: string;
    note?: string;
    allowDownload?: boolean;
  };
  if (ans.cancelled) return;

  if (ans.mode === "link") {
    const made = (await context.ui.withinProgressDialog(
      linkPhaseLabel(workTitle),
      { progress: 40 },
      async () =>
        run((c) =>
          createWorkLink(
            { client: c },
            {
              workId,
              workTitle,
              note: ans.note?.trim() || undefined,
              allowDownload: ans.allowDownload !== false,
              includedFileIds,
            },
          ),
        ),
    )) as Awaited<ReturnType<typeof createWorkLink>>;
    if (made.state === "made") {
      await showLink(context, "pica — link made", LINK_MADE_BODY, made.shareUrl);
    } else {
      if (made.detail) console.error("[pica] link not made:", made.code ?? "", made.detail);
      await showError(context, `couldn't make the link: ${made.message}`);
    }
    return;
  }

  const email = recipientEmail(ans.email ?? "");
  if (!isDeliverableEmail(email)) {
    if (email) await showError(context, `"${email}" doesn't look like an email address. nothing was sent.`);
    return;
  }
  const note = ans.note?.trim() || undefined;
  const allowDownload = ans.allowDownload !== false; // default ON

  let result = (await context.ui.withinProgressDialog(
    deliverPhaseLabel(workTitle, email),
    { progress: 40 },
    async () =>
      run((c) =>
        deliverWork({ client: c }, { workId, email, note, allowDownload, includedFileIds }),
      ),
  )) as Awaited<ReturnType<typeof deliverWork>>;

  if (result.state === "needs_confirm") {
    const confirmRaw = await context.ui.showModalDialog(
      `data:text/html,${encodeURIComponent(deliverConfirmHtml(email))}`,
      DELIVER_W,
      DELIVER_CONFIRM_H,
    );
    const c = safeParse(confirmRaw) as { confirmed?: boolean; cancelled?: boolean };
    if (!c.confirmed) return;
    result = (await context.ui.withinProgressDialog(
      deliverPhaseLabel(workTitle, email),
      { progress: 60 },
      async () =>
        run((cl) =>
          deliverWork(
            { client: cl },
            { workId, email, note, allowDownload, confirmFirstExternal: true, includedFileIds },
          ),
        ),
    )) as Awaited<ReturnType<typeof deliverWork>>;
  }

  if (result.state === "sent") {
    await showLink(
      context,
      "pica — shared",
      `emailed ${result.displayName ?? email}.`,
      result.shareUrl || `${BASE_URL}/inspect/works/${workId}`,
    );
  } else if (result.state === "error") {
    await showError(context, `couldn't deliver: ${result.message}`);
  }
}

/** Standalone entry: connect (if needed) → ask which work → resolve it → deliver. */
async function runDeliverStandalone(context: ExtensionContext<"1.0.0">, hostApiVersion: string): Promise<void> {
  const storageDir = context.environment.storageDirectory;
  if (!storageDir) {
    await showError(context, "No storage directory available — cannot read the PICA key.");
    return;
  }
  let apiKey = await readApiKey(storageDir);
  if (!apiKey) {
    apiKey = await connectAndStoreKey(context, storageDir);
    if (!apiKey) return;
  }
  const consent = await gateWrites(context, storageDir, apiKey);
  if (!consent) return;
  const ticks = consentForKey(apiKey, consent, (k) => gateWrites(context, storageDir, k));
  let currentKey = apiKey!;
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
  const liveVersion = hostApiVersion ? `(api ${hostApiVersion})` : "";

  // Which work: searched in PICA by what was typed, as import does. It was
  // an exact-title lookup, so "Jed" or "Ableton" found nothing (founder
  // smoke 2026-11-23).
  const work = await pickSong(
    context,
    (text) =>
      runWithClient(async (c) => {
        await ensureIntroduced(c, liveVersion);
        return searchWorks(readOnly(c), text);
      }),
    "pica / share a song",
    "type part of the song's title, or the artist.",
  );
  if (!work) return;
  await runDeliver(
    context,
    runWithClient,
    work.id,
    work.title,
    await describeConnection(storageDir, currentKey),
  );
}

const CREDITS_W = 540;
const CREDITS_H = 620;
const WRITERS_W = 480;
const WRITERS_H = 520;
const REPORT_H = 540;
const DELIVER_W = 460;
const DELIVER_H = 400;
const DELIVER_CONFIRM_H = 240;
const STEM_PICKER_H = 320;

/** A reconnect-aware runner: builds a client (possibly from a fresh key) and runs `fn`. */
type ClientRunner = <T>(fn: (c: PicaMcpClient) => Promise<T>) => Promise<T>;

/**
 * For each typed name that matches no loaded person, search PICA by that name
 * (accents ignored, any part of a name) and, when it finds people, ask which
 * one is meant, or a new person. One dialog per such name. Returns the picks
 * keyed by the trimmed typed name, or null when one is cancelled (the caller
 * writes nothing). Picked people join `candidates` for the steps after.
 * A failed search leaves the name as typed, as before.
 */
async function pickPeople(
  context: ExtensionContext<"1.0.0">,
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
async function runCreditsFlow(
  context: ExtensionContext<"1.0.0">,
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
async function runWritersFlow(
  context: ExtensionContext<"1.0.0">,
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

async function showDialog(context: ExtensionContext<"1.0.0">, html: string, height: number): Promise<void> {
  await context.ui.showModalDialog(`data:text/html,${encodeURIComponent(html)}`, 440, height);
}

function showError(context: ExtensionContext<"1.0.0">, body: string): Promise<void> {
  return showDialog(context, messageHtml("pica — error", body), 240);
}

/** Info dialog carrying a PICA link (clickable anchor + copy + selectable text). */
function showLink(context: ExtensionContext<"1.0.0">, title: string, body: string, url: string): Promise<void> {
  return showDialog(context, linkMessageHtml(title, body, url), 400);
}

/** The ONE consolidated end-of-flow report: lead line + per-step outcomes + the three links. */
function showReport(context: ExtensionContext<"1.0.0">, report: RegisterReport): Promise<string> {
  return context.ui.showModalDialog(`data:text/html,${encodeURIComponent(finalReportHtml(report))}`, 460, REPORT_H);
}

/** Apply a register-report follow-on (log stems / share with), carrying work context.
 *  Shared by the fresh-register path and both duplicate-path branches so the
 *  report buttons work identically everywhere. */
async function runReportFollowOn(
  context: ExtensionContext<"1.0.0">,
  run: ClientRunner,
  action: string,
  workId: string,
  recordingId: string,
  workTitle: string,
  destination: string,
): Promise<void> {
  if (action !== "sendStems" && action !== "deliver") return;
  // The report is a webview modal; the host won't open a second modal in the
  // same turn the previous one closes — yield so the follow-up dialog opens.
  await new Promise((resolve) => setTimeout(resolve, 250));
  if (action === "sendStems") {
    if (!recordingId) {
      await showError(context, "couldn't start stems — no recording was created for this work.");
      return;
    }
    await runSendStems(context, run, workId, recordingId, workTitle, destination).catch(
      (e) => showError(context, e instanceof Error ? e.message : String(e)),
    );
  } else {
    await runDeliver(context, run, workId, workTitle, destination);
  }
}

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
async function pickSong(
  context: ExtensionContext<"1.0.0">,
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
async function runImport(context: ExtensionContext<"1.0.0">): Promise<void> {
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
