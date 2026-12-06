import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { RowError } from './csv.ts';
import { isObject } from './guards.ts';
import type { ItemProblem } from './plan.ts';
import type { Warehouse } from './wb/catalog.ts';

/**
 * - ok / partial / failed / dry_run / needs_confirmation: a sync attempt (stored as lastSync);
 * - stale / unstable / unchanged: nothing to send this time (only lastCheck is updated).
 */
export type PassOutcome = 'ok' | 'partial' | 'failed' | 'dry_run' | 'needs_confirmation' | 'stale' | 'unstable' | 'unchanged';

export interface FileInfo {
  path: string;
  exists: boolean;
  modifiedAt: string | null;
}

export interface PassCounts {
  fileRows: number;
  rowErrors: number;
  sizesPlanned: number;
  alreadyActual: number;
  sent: number;
  applied: number;
  problems: number;
}

export interface SyncReport {
  outcome: PassOutcome;
  message: string;
  startedAt: string;
  finishedAt: string;
  dryRun: boolean;
  file: FileInfo;
  warehouses: Warehouse[];
  counts: PassCounts;
  rowErrors: RowError[];
  problems: ItemProblem[];
}

export interface StatusSnapshot {
  lastCheck: Pick<SyncReport, 'outcome' | 'message' | 'startedAt' | 'finishedAt' | 'file'>;
  lastSync: SyncReport | null;
  /** Hash of the last fully synced file. Persisted so a restart does not resend it over WB-side order decrements. */
  lastSyncedHash?: string | null;
}

export const EMPTY_COUNTS: PassCounts = { fileRows: 0, rowErrors: 0, sizesPlanned: 0, alreadyActual: 0, sent: 0, applied: 0, problems: 0 };

const SYNC_OUTCOMES: ReadonlySet<PassOutcome> = new Set(['ok', 'partial', 'failed', 'dry_run', 'needs_confirmation']);

export const isSyncAttempt = (outcome: PassOutcome): boolean => SYNC_OUTCOMES.has(outcome);

export const mergeIntoSnapshot = (previous: StatusSnapshot | null, report: SyncReport, lastSyncedHash: string | null): StatusSnapshot => {
  const { outcome, message, startedAt, finishedAt, file } = report;
  return {
    lastCheck: { outcome, message, startedAt, finishedAt, file },
    lastSync: isSyncAttempt(outcome) ? report : (previous?.lastSync ?? null),
    lastSyncedHash,
  };
};

const isSnapshot = (value: unknown): value is StatusSnapshot =>
  isObject(value) && isObject(value.lastCheck) && (value.lastSync === null || isObject(value.lastSync));

export const loadSnapshot = async (path: string): Promise<StatusSnapshot | null> => {
  try {
    const data: unknown = JSON.parse(await readFile(path, 'utf8'));
    return isSnapshot(data) ? data : null;
  } catch {
    // missing or corrupted status file: start from scratch, it is rewritten after the pass
    return null;
  }
};

/** Write-then-rename, so the status page never reads a half-written file. */
export const saveSnapshot = async (path: string, snapshot: StatusSnapshot): Promise<void> => {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  await writeFile(tmp, JSON.stringify(snapshot, null, 2));
  await rename(tmp, path);
};
