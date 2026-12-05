import { setTimeout as sleep } from 'node:timers/promises';

/**
 * Runs the task, then waits for the rest of the interval. Runs never overlap:
 * a slow pass (e.g. WB rate limits) delays the next one instead of stacking up.
 */
export const runEvery = async (intervalMs: number, task: () => Promise<void>, signal: AbortSignal): Promise<void> => {
  while (!signal.aborted) {
    const startedAt = Date.now();
    await task();
    const rest = Math.max(intervalMs - (Date.now() - startedAt), 0);
    try {
      await sleep(rest, undefined, { signal });
    } catch {
      // aborted during the pause: the loop condition ends the run
    }
  }
};
