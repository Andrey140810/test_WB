import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { runEvery } from '../src/scheduler.ts';

describe('runEvery', () => {
  it('never runs the task concurrently, even when it is slower than the interval', async () => {
    const controller = new AbortController();
    let running = 0;
    let maxRunning = 0;
    let runs = 0;

    await runEvery(1, async () => {
      running++;
      maxRunning = Math.max(maxRunning, running);
      await sleep(5);
      running--;
      if (++runs === 3) controller.abort();
    }, controller.signal);

    assert.equal(runs, 3);
    assert.equal(maxRunning, 1);
  });

  it('stops during the pause when aborted', async () => {
    const controller = new AbortController();
    const started = Date.now();
    setTimeout(() => controller.abort(), 20);
    await runEvery(60_000, async () => {}, controller.signal);
    assert.ok(Date.now() - started < 1000);
  });
});
