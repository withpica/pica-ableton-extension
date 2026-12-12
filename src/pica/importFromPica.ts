// Copyright (c) 2025-2026 Withpica Ltd. All rights reserved.

import { createWriteStream } from "node:fs";
import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ImportCancelled } from "../core/importPlan";

/**
 * Import from PICA, Ableton side. The decisions (which song, which files,
 * tempo, names, the read-only client) live in src/core/importPlan.ts so other
 * PICA apps reuse them unchanged; this file adds the Node download to disk.
 */
export * from "../core/importPlan";

/**
 * Stream a signed URL to `dir/<name>`, reporting progress (0..1, or null when
 * the size is unknown). On any failure or cancel the partial file is removed
 * and the error is thrown; on success the path is returned and the caller
 * removes it once Live has its own copy.
 */
export async function downloadToFile(
  fetchFn: typeof fetch,
  url: string,
  dir: string,
  name: string,
  opts: { signal?: AbortSignal; onProgress?: (fraction: number | null) => void } = {},
): Promise<string> {
  const path = join(dir, name);
  if (opts.signal?.aborted) throw new ImportCancelled();
  try {
    const res = await fetchFn(url, { signal: opts.signal });
    if (!res.ok || !res.body) throw new Error(`the download failed (${res.status})`);
    const total = Number(res.headers.get("content-length")) || 0;
    let got = 0;
    const counted = Readable.fromWeb(res.body as any);
    counted.on("data", (chunk: Buffer) => {
      got += chunk.length;
      opts.onProgress?.(total > 0 ? Math.min(1, got / total) : null);
    });
    await pipeline(counted, createWriteStream(path), { signal: opts.signal });
    return path;
  } catch (e) {
    await unlink(path).catch(() => undefined);
    if (opts.signal?.aborted || (e as Error)?.name === "AbortError") throw new ImportCancelled();
    throw e;
  }
}

/** Remove a temp file; never throws. */
export async function removeTemp(path: string): Promise<void> {
  await unlink(path).catch(() => undefined);
}

