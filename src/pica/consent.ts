// Copyright (c) 2025-2026 Withpica Ltd. All rights reserved.

import { readCredentials, writeCredentials, type StoredConsent } from "./keyStore";

/**
 * "Your music stays yours": the tick the person gives before anything leaves Live.
 *
 * Founder, 2026-12-03, via the Orchestrator: "Yes, add the tick (Recommended)" (the same tick as
 * the LUNA and REAPER add-ons, so all three behave the same: withpica/pica-daw-contract
 * scenarios C1–C3), with the wording approved as "Reworded (Recommended)". The wording is the
 * same line PICA's approve page shows (withpica/pica ADR-368 §7, MUSIC_STAYS_YOURS).
 *
 * Kept beside the key in pica-credentials.json (keyStore.ts), so it belongs to the person and the
 * account, never to a Set: a collaborator opening a shared Set ticks for themselves. A new key
 * (another account linked) drops it; disconnect deletes it with the key.
 */
export const CONSENT_COPY =
  "your music stays yours. pica keeps your audio only so you can register, share and deliver it. to identify a recording or write out lyrics, pica may send it to a recognition or speech-to-text service, which doesn't keep your audio or train on it. pica never uses your audio to train ai and never sells it or puts it in a dataset.";

/** A new wording means a new version, and everyone is asked again. */
export const CONSENT_VERSION = "ableton-consent-2026-12-03";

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
 * The gate every writing command passes first (contract C1): the stored tick, or the person's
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

/** The register snapshot carries the tick as written evidence of it (contract C3). */
export function withConsent(metadata: Record<string, unknown>, consent: StoredConsent): Record<string, unknown> {
  return { ...metadata, consent: { version: consent.version, agreedAt: consent.agreedAt } };
}

/** The account that signed in mid-command did not tick: nothing more is written (contract C4). */
export class ConsentDeclinedError extends Error {
  constructor() {
    super("not sent: the account that just connected has not agreed to \"your music stays yours\".");
    this.name = "ConsentDeclinedError";
  }
}

/**
 * The tick for whichever key a command is using right now (contract C4). A reconnect mid-command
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
