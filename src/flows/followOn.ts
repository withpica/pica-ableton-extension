// Copyright (c) 2025-2026 Withpica Ltd. All rights reserved.

import type { Host } from "../host";
import { type ClientRunner, showError } from "./common";
import { runDeliver } from "./deliver";
import { runSendStems } from "./stems";

/** Apply a register-report follow-on (log stems / share with), carrying work context.
 *  Shared by the fresh-register path and both duplicate-path branches so the
 *  report buttons work identically everywhere. */
export async function runReportFollowOn(
  context: Host,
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
