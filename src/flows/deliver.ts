// Copyright (c) 2025-2026 Withpica Ltd. All rights reserved.

import { fetchEmailContacts, type EmailContact } from "../core/people";
import { deliverHtml, LINK_MADE_BODY, deliverConfirmHtml, shareStemsHtml } from "../dialogHtml";
import { deliverWork, isDeliverableEmail, createWorkLink, recipientEmail } from "../core/deliver";
import { mapAudioQueryToStems, selectionParam, fetchWorkAudio } from "../core/shareStems";
import { safeParse } from "../pica/connect";
import { deliverPhaseLabel, linkPhaseLabel } from "../storyCopy";
import type { Host } from "../host";
import { BASE_URL, type ClientRunner, showError, showLink } from "./common";
import { runReportFollowOn } from "./followOn";

/**
 * Stage 5: send a registered work to a recipient by email via pica_share_send.
 * Shared by the in-flow report hook and the standalone command. Surfaces every
 * failure to the user via showError, like the stems follow-on (runReportFollowOn
 * now reports a stems failure rather than swallowing it).
 */
export async function runDeliver(
  context: Host,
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

const DELIVER_W = 460;

const DELIVER_H = 400;

const DELIVER_CONFIRM_H = 240;

const STEM_PICKER_H = 320;
