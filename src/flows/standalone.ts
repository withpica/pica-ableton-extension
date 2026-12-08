// Copyright (c) 2025-2026 Withpica Ltd. All rights reserved.

import { consentForKey } from "../pica/consent";
import { PicaMcpClient } from "../core/mcpClient";
import { readOnly, searchWorks } from "../pica/importFromPica";
import { readApiKey } from "../pica/keyStore";
import { ensureIntroduced, findExistingRegistration } from "../core/register";
import { titlePromptHtml } from "../dialogHtml";
import { connectAndStoreKey, withReconnect, safeParse } from "../pica/connect";
import type { Host } from "../host";
import { picaClient, describeConnection, gateWrites, showError } from "./common";
import { runDeliver } from "./deliver";
import { pickSong } from "./import";
import { runSendStems } from "./stems";

const TITLE_W = 460;

const TITLE_H = 250;

/** Standalone entry: connect (if needed) → ask which work → resolve it → send stems. */
export async function runSendStemsStandalone(context: Host, hostApiVersion: string): Promise<void> {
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

/** Standalone entry: connect (if needed) → ask which work → resolve it → deliver. */
export async function runDeliverStandalone(context: Host, hostApiVersion: string): Promise<void> {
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
