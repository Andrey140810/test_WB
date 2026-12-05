import type { Config } from './config.ts';
import type { Logger } from './logger.ts';

export interface SyncDeps {
  config: Config;
  logger: Logger;
}

export interface PassOptions {
  /** Operator confirmed a suspicious pass (see README). */
  confirmed: boolean;
}

export type PassOutcome = 'ok' | 'partial' | 'failed' | 'stale' | 'skipped';

export interface PassResult {
  outcome: PassOutcome;
  startedAt: string;
  finishedAt: string;
}

/** One synchronization pass: read file → map barcodes → send stocks → save status. Filled in stages 3–5. */
export const runPass = async ({ logger }: SyncDeps, _options: PassOptions): Promise<PassResult> => {
  const startedAt = new Date().toISOString();
  logger.warn('pass.not_implemented');
  return { outcome: 'skipped', startedAt, finishedAt: new Date().toISOString() };
};
