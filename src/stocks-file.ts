import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';

/** A file modified less than this ago may still be being written by the warehouse program. */
export const STABILITY_WINDOW_MS = 2000;

export type FileCheck =
  | { state: 'missing' }
  | { state: 'stale'; modifiedAt: Date; ageMs: number }
  | { state: 'unstable'; modifiedAt: Date }
  | { state: 'ready'; modifiedAt: Date; ageMs: number; content: string; sha256: string };

export interface FileCheckOptions {
  staleAfterMs: number;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

interface FileStamp {
  size: number;
  mtimeMs: number;
}

const stampOf = async (path: string): Promise<FileStamp | null> => {
  try {
    const { size, mtimeMs } = await stat(path);
    return { size, mtimeMs };
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return null;
    throw err;
  }
};

const sameStamp = (a: FileStamp | null, b: FileStamp | null): boolean =>
  a !== null && b !== null && a.size === b.size && a.mtimeMs === b.mtimeMs;

/**
 * Freshness is judged by mtime (owner's decision). The content is used only if the file
 * did not change while we were looking at it.
 */
export const checkStocksFile = async (path: string, { staleAfterMs, now, sleep }: FileCheckOptions): Promise<FileCheck> => {
  const first = await stampOf(path);
  if (!first) return { state: 'missing' };

  const modifiedAt = new Date(first.mtimeMs);
  const ageMs = now() - first.mtimeMs;
  if (ageMs > staleAfterMs) return { state: 'stale', modifiedAt, ageMs };

  let before = first;
  if (ageMs < STABILITY_WINDOW_MS) {
    await sleep(STABILITY_WINDOW_MS);
    const second = await stampOf(path);
    if (!second || !sameStamp(first, second)) return { state: 'unstable', modifiedAt };
    before = second;
  }

  const content = await readFile(path, 'utf8');
  if (!sameStamp(before, await stampOf(path))) return { state: 'unstable', modifiedAt };

  return { state: 'ready', modifiedAt, ageMs, content, sha256: createHash('sha256').update(content).digest('hex') };
};
