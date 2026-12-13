import { describe, it, expect } from "vitest";
import { deriveKey, buildMetadata, buildSummary, snapshotKey, type SongSnapshot } from "../src/core/snapshot";

const sample: SongSnapshot = {
  tempo: 124.0,
  rootNote: 0, // C
  scaleName: "Minor",
  signatureNumerator: 4,
  signatureDenominator: 4,
  tracks: [
    { name: "Drums", type: "midi", deviceNames: ["Drum Rack"], sampleFilePaths: ["/s/kick.wav"], groupIndex: null, clipCount: 0 },
    { name: "Bass", type: "midi", deviceNames: ["Serum"], sampleFilePaths: [], groupIndex: null, clipCount: 0 },
    { name: "Vocal", type: "audio", deviceNames: ["EQ Eight"], sampleFilePaths: [], groupIndex: null, clipCount: 0 },
  ],
};

describe("deriveKey", () => {
  it("combines root note name and scale", () => {
    expect(deriveKey(0, "Minor")).toBe("C Minor");
    expect(deriveKey(7, "Major")).toBe("G Major");
  });
  it("wraps out-of-range root notes and tolerates empty scale", () => {
    expect(deriveKey(12, "")).toBe("C");
    expect(deriveKey(-1, "Major")).toBe("B Major");
  });
});

describe("buildMetadata", () => {
  it("captures tracks, devices, samples, tempo and derived key", () => {
    const m = buildMetadata(sample);
    expect(m).toMatchObject({
      capturedFrom: "ableton",
      dawSession: true,
      tempo: 124,
      key: "C Minor",
      timeSignature: "4/4",
      trackCount: 3,
      sampleCount: 1,
    });
    expect(m.devices).toEqual(expect.arrayContaining(["Drum Rack", "Serum", "EQ Eight"]));
    expect((m.tracks as unknown[]).length).toBe(3);
  });

  it("names the app that captured it, when another app passes its own", () => {
    const m = buildMetadata(sample, "other-daw");
    expect(m.capturedFrom).toBe("other-daw");
    expect(m.dawSession).toBe(true);
  });
});

describe("buildMetadata — group and clip fields", () => {
  it("includes group and clip info in metadata tracks", () => {
    const snap: SongSnapshot = {
      tempo: 120,
      rootNote: 5, // F
      scaleName: "Major",
      tracks: [
        { name: "Group Bus", type: "group", deviceNames: [], sampleFilePaths: [], groupIndex: null, clipCount: 0 },
        { name: "Kick", type: "audio", deviceNames: ["Drum Buss"], sampleFilePaths: [], groupIndex: 0, clipCount: 3 },
      ],
    };
    const md = buildMetadata(snap);
    const tracks = md.tracks as Array<Record<string, unknown>>;
    expect(tracks[0]).toMatchObject({ group: null, clips: 0 });
    expect(tracks[1]).toMatchObject({ group: 0, clips: 3 });
  });
});

describe("buildSummary", () => {
  it("produces a human-readable one-liner", () => {
    const s = buildSummary(sample);
    expect(s).toContain("3 tracks");
    expect(s).toContain("124bpm");
    expect(s).toContain("C Minor");
    expect(s).toContain("captured from Ableton");
  });

  it("names the app it was captured in when another app reuses the core", () => {
    const s = buildSummary(sample, "OtherApp");
    expect(s).toMatch(/ · captured from OtherApp$/);
    expect(s).not.toContain("Ableton");
  });
});

describe("an app that could not read the tempo or key", () => {
  const unknown: SongSnapshot = { ...sample, tempo: null, rootNote: null };

  it("leaves an unknown tempo out of the metadata and the summary, never 0", () => {
    const m = buildMetadata({ ...sample, tempo: null });
    expect(m.tempo).toBeUndefined();
    expect(JSON.parse(JSON.stringify(m))).not.toHaveProperty("tempo");
    const s = buildSummary({ ...sample, tempo: null });
    expect(s).not.toMatch(/bpm/);
    expect(s).toContain("C Minor");
  });

  it('leaves an unknown key out of the metadata and the summary, never "C"', () => {
    const m = buildMetadata({ ...sample, rootNote: null });
    expect(m.key).toBeUndefined();
    expect(m.tempo).toBe(124);
    const s = buildSummary({ ...sample, rootNote: null });
    expect(s).not.toContain("C Minor");
    expect(s).toContain("124bpm");
    expect(snapshotKey({ ...sample, rootNote: null })).toBeNull();
  });

  it("still says how many tracks and where it was captured when both are unknown", () => {
    expect(buildSummary(unknown)).toBe("3 tracks · 1 audio / 2 midi · 1 samples · made with Drum Rack, Serum, EQ Eight · captured from Ableton");
  });

  it("keeps a known tempo and key exactly as before", () => {
    expect(buildSummary(sample)).toBe("3 tracks · 1 audio / 2 midi · 1 samples · made with Drum Rack, Serum, EQ Eight · 124bpm · C Minor · captured from Ableton");
    expect(snapshotKey(sample)).toBe("C Minor");
  });
});
