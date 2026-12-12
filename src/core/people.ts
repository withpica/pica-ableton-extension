// Copyright (c) 2024-2026 Withpica Ltd. All rights reserved.

import { type PicaMcpClient } from "./mcpClient";
import { loadAllPages } from "./paging";

/** An existing org person the credit/writer dialogs can suggest. */
export interface PersonCandidate {
  id: string;
  name: string;
  stageNames: string[];
}

function norm(s: string): string {
  return s.trim().toLowerCase();
}

/**
 * One page of pica_people_query. Its maximum is 500, but PICA trims any answer
 * over 100KB to the people that fit (about 60 full rows), so asking for 500
 * fetched rows only to drop most of them. 100 keeps each call cheap; the
 * pages are followed by has_more / next_offset (./paging.ts).
 */
const PEOPLE_PAGE = 100;
/** A safety cap on what one dialog loads; a catalogue past it loses the rest. */
const PEOPLE_CAP = 5000;

/** The rows of a pica_people_query result, whatever its envelope. */
function rowsOfPeople(raw: unknown): unknown[] {
  const obj = raw as { people?: unknown; items?: unknown; data?: unknown } | null;
  const list = Array.isArray(raw)
    ? raw
    : (obj?.people ?? obj?.items ?? (obj?.data as { people?: unknown })?.people ?? []);
  return Array.isArray(list) ? list : [];
}

/** Shape a pica_people_query result (envelope-tolerant) into candidates. */
export function toPersonCandidates(raw: unknown): PersonCandidate[] {
  const list = rowsOfPeople(raw);
  const out: PersonCandidate[] = [];
  const seen = new Set<string>();
  for (const p of list as Array<Record<string, unknown>>) {
    const id = typeof p?.id === "string" ? p.id : "";
    const name = typeof p?.name === "string" ? p.name.trim() : "";
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    const stageNames = Array.isArray(p?.stage_names)
      ? (p.stage_names as unknown[]).filter((s): s is string => typeof s === "string" && s.trim().length > 0)
      : [];
    out.push({ id, name, stageNames });
  }
  return out;
}

/**
 * People in the caller's catalogue matching what was typed, searched by PICA
 * (pica_people_query `query`: any part of a name, stage name or email, accents
 * ignored, server-side search_people_ids). The suggestion list is drawn from
 * what one dialog loads, and PICA lists people by surname with blanks last, so
 * a one-word name or a band can sit past it (founder smoke 2026-11-23); this
 * finds them anyway. Best-effort for callers: they catch.
 */
export async function searchPeople(client: PicaMcpClient, text: string): Promise<PersonCandidate[]> {
  const query = text.trim();
  if (!query) return [];
  return toPersonCandidates(await client.callTool("pica_people_query", { query, limit: 10 }));
}

/** Flat, de-duplicated list of every name + stage name, for the dialog datalist. */
export function candidateNames(candidates: PersonCandidate[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const c of candidates) {
    for (const n of [c.name, ...c.stageNames]) {
      const t = n.trim();
      if (!t || seen.has(norm(t))) continue;
      seen.add(norm(t));
      out.push(t);
    }
  }
  return out;
}

/** Whether any candidate has exactly this name or stage name (case and spaces aside). */
export function hasExactMatch(name: string, candidates: PersonCandidate[]): boolean {
  const q = norm(name);
  return !!q && candidates.some((c) => norm(c.name) === q || c.stageNames.some((s) => norm(s) === q));
}

/**
 * Resolve a typed performer name to a person id by EXACT (case/space-insensitive)
 * match against any candidate's name or stage names. Returns the id only when
 * EXACTLY ONE candidate matches; undefined for zero or ambiguous (>1) matches —
 * the server then resolves the free-text name (PICA's name resolver).
 */
export function resolvePersonId(name: string, candidates: PersonCandidate[]): string | undefined {
  const q = norm(name);
  if (!q) return undefined;
  const hits = candidates.filter(
    (c) => norm(c.name) === q || c.stageNames.some((s) => norm(s) === q),
  );
  return hits.length === 1 ? hits[0]!.id : undefined;
}

/**
 * Fetch the org's people for the typeahead. Best-effort: callers catch and fall
 * back to no suggestions. Paginated with a safety cap so a large org isn't
 * silently truncated to one page (the typeahead degrades gracefully if the cap
 * is hit).
 */
export async function fetchPeopleCandidates(
  client: PicaMcpClient,
  /** The connected account's own name: also searched for in PICA (see below). */
  ownName?: string | null,
): Promise<PersonCandidate[]> {
  const all: PersonCandidate[] = [];
  // PICA lists people by surname with blanks last, so a one-word name (the
  // founder's own stage name, smoke 2026-11-23, twice) sits at the very end of a big
  // catalogue, past what one dialog loads. The account holder's own name is
  // the one most often typed, so it is also looked up by name, which PICA
  // matches ignoring accents (search_people_ids).
  const own = ownName?.trim();
  if (own) {
    try {
      all.push(...toPersonCandidates(await client.callTool("pica_people_query", { query: own, limit: 50 })));
    } catch {
      /* best-effort: the full list below still loads */
    }
  }
  // Every page, followed by has_more / next_offset: a page PICA trimmed is
  // short but not the last (the old loop stopped there). The first page
  // failing throws, so the caller's reconnect can retry; a later one keeps
  // what loaded.
  const loaded = await loadAllPages(client, "pica_people_query", {}, toPersonCandidates, {
    pageSize: PEOPLE_PAGE,
    cap: PEOPLE_CAP,
  });
  all.push(...loaded.rows);
  const seen = new Set<string>();
  return all.filter((c) => (seen.has(c.id) ? false : (seen.add(c.id), true)));
}

/** A person in the caller's own catalogue with an email on file, for "share with…". */
export interface EmailContact {
  name: string;
  email: string;
}

/**
 * Shape a pica_people_query result into contacts that have an email.
 * Drops rows without a name or a usable email; one row per email
 * (case-insensitive), first wins.
 */
export function toEmailContacts(raw: unknown): EmailContact[] {
  const obj = raw as { people?: unknown; items?: unknown; data?: unknown } | null;
  const list = Array.isArray(raw)
    ? raw
    : (obj?.people ?? obj?.items ?? (obj?.data as { people?: unknown })?.people ?? []);
  if (!Array.isArray(list)) return [];
  const out: EmailContact[] = [];
  const seen = new Set<string>();
  for (const p of list as Array<Record<string, unknown>>) {
    const name = typeof p?.name === "string" ? p.name.trim() : "";
    const email = typeof p?.email === "string" ? p.email.trim() : "";
    if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) continue;
    const key = email.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name, email });
  }
  return out;
}

/**
 * The caller's own catalogue's people with an email on file (pica_people_query
 * is scoped to the key's organisation, read:people). Used only to fill in the
 * share dialog's recipient: held in memory for that one dialog, never written
 * to the extension's storage or logged. Best-effort: callers catch and fall
 * back to a plain email field. Paginated with the same cap as the typeahead.
 */
export async function fetchEmailContacts(client: PicaMcpClient): Promise<EmailContact[]> {
  const all = (
    await loadAllPages(client, "pica_people_query", { has_email: true }, toEmailContacts, {
      pageSize: PEOPLE_PAGE,
      cap: PEOPLE_CAP,
    })
  ).rows;
  const seen = new Set<string>();
  return all.filter((c) => {
    const k = c.email.toLowerCase();
    return seen.has(k) ? false : (seen.add(k), true);
  });
}
