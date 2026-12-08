// Copyright (c) 2025-2026 Withpica Ltd. All rights reserved.

import { readCredentials, keyPrefix } from "../pica/keyStore";
import { ensureIdentity, destinationLine } from "../pica/identity";
import { messageHtml, accountHtml, disconnectConfirmHtml } from "../dialogHtml";
import { connectAndStoreKey, safeParse, disconnect } from "../pica/connect";
import type { Host } from "../host";
import { BASE_URL, yieldBetweenModals, describeConnection, showDialog, showError } from "./common";

const ACCOUNT_W = 460;

const ACCOUNT_H = 340;

const DISCONNECT_H = 400;

/** The account surface: show who this install writes as, then switch or disconnect. */
export async function runAccount(context: Host): Promise<void> {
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
