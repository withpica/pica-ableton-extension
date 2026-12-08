// Copyright (c) 2025-2026 Withpica Ltd. All rights reserved.

import { ensureConsent } from "../pica/consent";
import { PicaMcpClient } from "../core/mcpClient";
import { ensureIdentity, destinationLine } from "../pica/identity";
import { introductionFor } from "../core/register";
import { messageHtml, linkMessageHtml, finalReportHtml, consentHtml, type RegisterReport } from "../dialogHtml";
import type { Host } from "../host";

export const BASE_URL = "https://withpica.com";

/**
 * A PICA client for this extension. It introduces itself when PICA's
 * introduction gate refuses a call (an API key idle for over 24 hours), so a
 * read made before a flow's own introduction is never silently refused: the
 * people list loaded empty for exactly that reason (founder smoke 2026-11-25).
 */
export function picaClient(apiKey: string, liveVersion = ""): PicaMcpClient {
  return new PicaMcpClient({ baseUrl: BASE_URL, apiKey, introduceAs: introductionFor(liveVersion) });
}

export const PANEL_W = 460;

export const PANEL_H = 520;

export const CHOICE_W = 480;

export const CHOICE_H = 380;

/** The host will not open a second modal in the turn the previous one closes. */
export function yieldBetweenModals(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 250));
}

/**
 * Resolve the connected account for display. Best-effort by contract: a dialog
 * that cannot name the destination still opens and says the account is
 * unconfirmed, which is a weaker warning than a hidden one but never a
 * blocked write.
 */
export async function describeConnection(
  storageDir: string,
  apiKey: string,
): Promise<string> {
  const identity = await ensureIdentity(BASE_URL, storageDir, apiKey).catch(
    () => null,
  );
  return destinationLine(identity);
}

/**
 * The "your music stays yours" gate (src/pica/consent.ts): the person's stored tick, or their
 * answer now. Null = nothing may be written to PICA; the caller stops without an error dialog.
 */
export async function gateWrites(context: Host, storageDir: string, apiKey: string) {
  return ensureConsent(storageDir, apiKey, async (copy) => {
    const raw = await context.ui.showModalDialog(`data:text/html,${encodeURIComponent(consentHtml(copy))}`, PANEL_W, 260);
    try {
      return (JSON.parse(raw) as { agreed?: boolean }).agreed === true;
    } catch {
      return false;
    }
  });
}

const REPORT_H = 540;

/** A reconnect-aware runner: builds a client (possibly from a fresh key) and runs `fn`. */
export type ClientRunner = <T>(fn: (c: PicaMcpClient) => Promise<T>) => Promise<T>;

export async function showDialog(context: Host, html: string, height: number): Promise<void> {
  await context.ui.showModalDialog(`data:text/html,${encodeURIComponent(html)}`, 440, height);
}

export function showError(context: Host, body: string): Promise<void> {
  return showDialog(context, messageHtml("pica — error", body), 240);
}

/** Info dialog carrying a PICA link (clickable anchor + copy + selectable text). */
export function showLink(context: Host, title: string, body: string, url: string): Promise<void> {
  return showDialog(context, linkMessageHtml(title, body, url), 400);
}

/** The ONE consolidated end-of-flow report: lead line + per-step outcomes + the three links. */
export function showReport(context: Host, report: RegisterReport): Promise<string> {
  return context.ui.showModalDialog(`data:text/html,${encodeURIComponent(finalReportHtml(report))}`, 460, REPORT_H);
}
