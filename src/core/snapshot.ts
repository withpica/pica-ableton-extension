// Copyright (c) 2024-2026 Withpica Ltd. All rights reserved.

export type TrackKind = "audio" | "midi" | "group" | "other";

export interface TrackSnapshot {
  name: string;
  type: TrackKind;
  deviceNames: string[];
  sampleFilePaths: string[];
  /** Index (into SongSnapshot.tracks) of the group track this track sits in; null at top level. */
  groupIndex: number | null;
  /** Session clips (non-empty slots) + arrangement clips on this track. */
  clipCount: number;
}

export interface SongSnapshot {
  /** null when the app could not read it: an unknown tempo is left out, never saved as 0. */
  tempo: number | null;
  /** 0..11 (C..B), per Song.rootNote; null when unknown: left out, never saved as "C". */
  rootNote: number | null;
  scaleName: string;
  signatureNumerator?: number;
  signatureDenominator?: number;
  tracks: TrackSnapshot[];
}

const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

/** Map Live's rootNote (0..11) + scaleName to a key string like "C Minor". */
export function deriveKey(rootNote: number, scaleName: string): string {
  const idx = ((Math.trunc(rootNote) % 12) + 12) % 12;
  const note = NOTE_NAMES[idx] ?? "C";
  const scale = (scaleName ?? "").trim();
  return scale ? `${note} ${scale}` : note;
}

/** The song's key, or null when the app could not read its root note. */
export function snapshotKey(s: SongSnapshot): string | null {
  return s.rootNote === null ? null : deriveKey(s.rootNote, s.scaleName);
}

/** Distinct device names across all tracks, order-preserved. */
function distinctDevices(s: SongSnapshot): string[] {
  return Array.from(new Set(s.tracks.flatMap((t) => t.deviceNames)));
}

/**
 * The full structured snapshot persisted to works.metadata. `app` names the
 * DAW that captured it, so the record says what actually happened: Ableton by
 * default; another app reusing src/core passes its own. `dawSession` marks a
 * snapshot from any DAW, so every app's import reads the tempo and key of a
 * song registered from another (importPlan.ts sessionSnapshot).
 */
export function buildMetadata(s: SongSnapshot, app = "ableton"): Record<string, unknown> {
  const sampleCount = s.tracks.reduce((n, t) => n + t.sampleFilePaths.length, 0);
  return {
    capturedFrom: app,
    dawSession: true,
    tempo: s.tempo === null ? undefined : Math.round(s.tempo),
    key: snapshotKey(s) ?? undefined,
    timeSignature:
      s.signatureNumerator && s.signatureDenominator
        ? `${s.signatureNumerator}/${s.signatureDenominator}`
        : undefined,
    trackCount: s.tracks.length,
    sampleCount,
    devices: distinctDevices(s),
    tracks: s.tracks.map((t) => ({
      name: t.name,
      type: t.type,
      devices: t.deviceNames,
      samples: t.sampleFilePaths,
      group: t.groupIndex,
      clips: t.clipCount,
    })),
  };
}

/**
 * Short human-readable line for the confirm panel + the work's notes field.
 * `appName` names the app the song was captured in: "Ableton" here; another
 * app reusing src/core passes its own name, as deliver.ts does.
 */
export function buildSummary(s: SongSnapshot, appName = "Ableton"): string {
  const audio = s.tracks.filter((t) => t.type === "audio").length;
  const midi = s.tracks.filter((t) => t.type === "midi").length;
  const samples = s.tracks.reduce((n, t) => n + t.sampleFilePaths.length, 0);
  const devices = distinctDevices(s);

  const parts: string[] = [`${s.tracks.length} tracks`];
  if (audio || midi) parts.push(`${audio} audio / ${midi} midi`);
  if (samples) parts.push(`${samples} samples`);
  if (devices.length) {
    parts.push(`made with ${devices.slice(0, 3).join(", ")}${devices.length > 3 ? "…" : ""}`);
  }
  if (s.tempo !== null) parts.push(`${Math.round(s.tempo)}bpm`);
  const key = snapshotKey(s);
  if (key) parts.push(key);
  return `${parts.join(" · ")} · captured from ${appName}`;
}
