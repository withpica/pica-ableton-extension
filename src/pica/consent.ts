// Copyright (c) 2025-2026 Withpica Ltd. All rights reserved.

import { readCredentials, writeCredentials, type StoredConsent } from "./keyStore";

/**
 * "Your music stays yours": the tick the person gives before anything leaves Live.
 *
 * Founder, 2026-12-03: "Yes, add the tick (Recommended)" (the same tick as
 * other PICA apps, so they behave the same).
 *
 * Wording: founder, 2026-12-12, "Yes" to this line verbatim, after stems
 * stopped being transcribed by default (lyrics only when the stem dialog's "write out lyrics"
 * is ticked, core/audioUpload.ts). 2026-12-13, founder "Yes": the speech-to-text line promises
 * only what the provider's terms support, that it may not train on the audio; it makes no promise
 * about keeping it. The recognition service is named without a promise. PICA's
 * approve page carries its own line (MUSIC_STAYS_YOURS), which does not say lyrics are off,
 * because PICA's own uploads still default to lyrics on.
 *
 * Kept beside the key in pica-credentials.json (keyStore.ts), so it belongs to the person and the
 * account, never to a Set: a collaborator opening a shared Set ticks for themselves. A new key
 * (another account linked) drops it; disconnect deletes it with the key.
 */
export const CONSENT_COPY =
  "your music stays yours. pica keeps your audio only so you can register, share and deliver it. lyrics are off unless you turn them on. to write out lyrics you've asked for, pica sends the audio to a speech-to-text service, whose terms don't allow it to train on your audio. to identify a recording, pica sends the audio to a recognition service. pica never uses your audio to train ai and never sells it or puts it in a dataset.";

/** A new wording means a new version, and everyone is asked again. */
export const CONSENT_VERSION = "ableton-consent-2026-12-13";

/** The stored tick, if it is for the stored key and the current wording; otherwise null. */
export async function readConsent(storageDir: string): Promise<StoredConsent | null> {
  const creds = await readCredentials(storageDir);
  const c = creds?.consent;
  return c && c.version === CONSENT_VERSION ? c : null;
}

/** Save the tick against the key on disk; declines when the key changed under us. */
export async function saveConsent(storageDir: string, apiKey: string, agreedAt: string): Promise<StoredConsent | null> {
  const creds = await readCredentials(storageDir);
  if (!creds || creds.apiKey !== apiKey) return null;
  const consent = { version: CONSENT_VERSION, agreedAt };
  await writeCredentials(storageDir, { ...creds, consent });
  return consent;
}

/**
 * The gate every writing command passes first: the stored tick, or the person's
 * answer now. Null means they did not tick, and nothing may be written to PICA.
 */
export async function ensureConsent(
  storageDir: string,
  apiKey: string,
  ask: (copy: string) => Promise<boolean>,
  now: () => Date = () => new Date(),
): Promise<StoredConsent | null> {
  const kept = await readConsent(storageDir);
  if (kept) return kept;
  if (!(await ask(CONSENT_COPY))) return null;
  return saveConsent(storageDir, apiKey, now().toISOString());
}

/** The register snapshot carries the tick as written evidence of it. */
export function withConsent(metadata: Record<string, unknown>, consent: StoredConsent): Record<string, unknown> {
  return { ...metadata, consent: { version: consent.version, agreedAt: consent.agreedAt } };
}

/** The account that signed in mid-command did not tick: nothing more is written. */
export class ConsentDeclinedError extends Error {
  constructor() {
    super("not sent: the account that just connected has not agreed to \"your music stays yours\".");
    this.name = "ConsentDeclinedError";
  }
}

/**
 * The tick for whichever key a command is using right now. A reconnect mid-command
 * can link another account's key, and linking drops the tick, so a write with a key other than
 * the one already ticked first asks again (`gate`). If that account does not tick, the write
 * throws ConsentDeclinedError and nothing more is written.
 */
export function consentForKey(
  key: string,
  consent: StoredConsent,
  gate: (key: string) => Promise<StoredConsent | null>,
): { forKey(key: string): Promise<StoredConsent>; current(): StoredConsent } {
  let tickedKey = key;
  let ticked = consent;
  // A "not now" holds for the rest of the command, so best-effort steps that swallow the error
  // (Splice samples, credits) do not ask again one after another.
  const declined = new Set<string>();
  return {
    async forKey(k) {
      if (declined.has(k)) throw new ConsentDeclinedError();
      if (k !== tickedKey) {
        const again = await gate(k);
        if (!again) {
          declined.add(k);
          throw new ConsentDeclinedError();
        }
        tickedKey = k;
        ticked = again;
      }
      return ticked;
    },
    current: () => ticked,
  };
}
