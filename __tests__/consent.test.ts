// Copyright (c) 2025-2026 Withpica Ltd. All rights reserved.
// "Your music stays yours" in Ableton: the same tick as other PICA apps.
// Founder, 2026-12-03: "Yes, add the tick (Recommended)".
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONSENT_COPY,
  CONSENT_VERSION,
  ConsentDeclinedError,
  consentForKey,
  ensureConsent,
  readConsent,
  saveConsent,
  withConsent,
} from "../src/pica/consent";
import { clearCredentials, readCredentials, writeApiKey, writeIdentity } from "../src/pica/keyStore";
import { consentHtml } from "../src/dialogHtml";

const KEY = "withpica_live_" + "a".repeat(64);
const OTHER = "withpica_live_" + "b".repeat(64);
let dir: string;

beforeEach(async () => {
  dir = join(tmpdir(), `pica-consent-${process.pid}-${Math.random().toString(36).slice(2)}`);
  await writeApiKey(dir, KEY);
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe("the wording", () => {
  it("is the founder's approved line, word for word", () => {
    expect(CONSENT_COPY).toBe(
      "your music stays yours. pica keeps your audio only so you can register, share and deliver it. lyrics are off unless you turn them on. to write out lyrics you've asked for, pica sends the audio to a speech-to-text service, whose terms don't allow it to train on your audio. to identify a recording, pica sends the audio to a recognition service. pica never uses your audio to train ai and never sells it or puts it in a dataset.",
    );
  });

  it("promises no training only, never that the audio isn't kept", () => {
    expect(CONSENT_COPY).not.toMatch(/doesn't keep|does not keep|isn't kept/);
    expect(CONSENT_COPY).toContain("whose terms don't allow it to train on your audio");
  });

  it("is shown in the dialog with a way out that writes nothing", () => {
    const html = consentHtml(CONSENT_COPY);
    expect(html).toContain("pica / your music stays yours");
    expect(html).toContain("your music stays yours. pica keeps your audio only");
    expect(html).toContain("not now");
    expect(html).toContain("i agree");
    expect(html).toContain("agreed:true");
    expect(html).toContain("cancelled:true");
  });
});

describe("C1: nothing is written without the tick", () => {
  it("a 'not now' gives no tick and stores nothing", async () => {
    let asked = 0;
    const out = await ensureConsent(dir, KEY, async () => (asked++, false));
    expect(out).toBeNull();
    expect(asked).toBe(1);
    expect((await readCredentials(dir))?.consent).toBeUndefined();
  });

  it("'i agree' stores the tick beside the key, and the person is not asked again", async () => {
    const at = new Date("2026-12-03T10:00:00Z");
    const first = await ensureConsent(dir, KEY, async () => true, () => at);
    expect(first).toEqual({ version: CONSENT_VERSION, agreedAt: at.toISOString() });
    let asked = 0;
    const again = await ensureConsent(dir, KEY, async () => (asked++, true));
    expect(again).toEqual(first);
    expect(asked).toBe(0);
  });
});

describe("C2: the tick belongs to the person and the account, never the Set", () => {
  it("is cleared when another account is linked (a new key)", async () => {
    await saveConsent(dir, KEY, "2026-12-03T10:00:00Z");
    await writeApiKey(dir, OTHER);
    expect(await readConsent(dir)).toBeNull();
  });

  it("is cleared on disconnect", async () => {
    await saveConsent(dir, KEY, "2026-12-03T10:00:00Z");
    await clearCredentials(dir);
    expect(await readConsent(dir)).toBeNull();
  });

  it("survives caching who the key writes as", async () => {
    await saveConsent(dir, KEY, "2026-12-03T10:00:00Z");
    await writeIdentity(dir, KEY, { email: "a@b.c", fullName: null, organisationId: "o", organisationName: "Org", resolvedAt: "t" });
    expect(await readConsent(dir)).toMatchObject({ version: CONSENT_VERSION });
  });

  it("an old wording does not count", async () => {
    const creds = (await readCredentials(dir))!;
    await fs.writeFile(join(dir, "pica-credentials.json"), JSON.stringify({ ...creds, consent: { version: "old", agreedAt: "t" } }));
    expect(await readConsent(dir)).toBeNull();
  });

  it("is not saved against a key that changed under it", async () => {
    expect(await saveConsent(dir, OTHER, "2026-12-03T10:00:00Z")).toBeNull();
    expect(await readConsent(dir)).toBeNull();
  });
});

describe("C3: the register snapshot carries the tick", () => {
  it("adds {version, agreedAt} without touching the rest", () => {
    expect(withConsent({ tempo: 120 }, { version: CONSENT_VERSION, agreedAt: "t" })).toEqual({
      tempo: 120,
      consent: { version: CONSENT_VERSION, agreedAt: "t" },
    });
  });
});

describe("C4: an account that connects mid-command ticks before its first write", () => {
  const first = { version: CONSENT_VERSION, agreedAt: "2026-12-03T10:00:00Z" };
  const second = { version: CONSENT_VERSION, agreedAt: "2026-12-03T11:00:00Z" };

  it("the same key is never asked again", async () => {
    let asked = 0;
    const ticks = consentForKey(KEY, first, async () => (asked++, second));
    expect(await ticks.forKey(KEY)).toEqual(first);
    expect(asked).toBe(0);
  });

  it("a new key whose account says 'not now' gets nothing written, and is not asked again in the command", async () => {
    let asked = 0;
    const ticks = consentForKey(KEY, first, async () => (asked++, null));
    await expect(ticks.forKey(OTHER)).rejects.toBeInstanceOf(ConsentDeclinedError);
    await expect(ticks.forKey(OTHER)).rejects.toBeInstanceOf(ConsentDeclinedError);
    expect(asked).toBe(1);
  });

  it("a new key whose account ticks writes with the new account's tick", async () => {
    const ticks = consentForKey(KEY, first, async () => second);
    expect(await ticks.forKey(OTHER)).toEqual(second);
    expect(ticks.current()).toEqual(second);
    expect(withConsent({}, ticks.current())).toEqual({ consent: second });
  });
});
