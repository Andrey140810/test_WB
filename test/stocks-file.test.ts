import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkStocksFile, STABILITY_WINDOW_MS } from '../src/stocks-file.ts';

const HOUR_MS = 60 * 60 * 1000;

describe('checkStocksFile', () => {
  let dir = '';
  before(async () => { dir = await mkdtemp(join(tmpdir(), 'stocks-file-')); });
  after(async () => { await rm(dir, { recursive: true, force: true }); });

  const writeAged = async (name: string, content: string, ageMs: number): Promise<string> => {
    const path = join(dir, name);
    await writeFile(path, content);
    const time = new Date(Date.now() - ageMs);
    await utimes(path, time, time);
    return path;
  };

  const noSleep = { now: Date.now, sleep: async () => {} };

  it('reports a missing file', async () => {
    assert.deepEqual(await checkStocksFile(join(dir, 'nope.csv'), { staleAfterMs: HOUR_MS, ...noSleep }), { state: 'missing' });
  });

  it('reports a file older than the threshold as stale, without reading it', async () => {
    const path = await writeAged('old.csv', 'x', 2 * HOUR_MS);
    const result = await checkStocksFile(path, { staleAfterMs: HOUR_MS, ...noSleep });
    assert.equal(result.state, 'stale');
  });

  it('reads a fresh, settled file and hashes its content', async () => {
    const path = await writeAged('ok.csv', 'баркод;остаток\n1;2\n', 60_000);
    const result = await checkStocksFile(path, { staleAfterMs: HOUR_MS, ...noSleep });
    assert.equal(result.state, 'ready');
    if (result.state === 'ready') {
      assert.equal(result.content, 'баркод;остаток\n1;2\n');
      assert.match(result.sha256, /^[0-9a-f]{64}$/);
    }
  });

  it('waits and skips a file that is still being written', async () => {
    const path = await writeAged('writing.csv', 'баркод;остаток\n', 0);
    const waits: number[] = [];
    const result = await checkStocksFile(path, {
      staleAfterMs: HOUR_MS,
      now: Date.now,
      sleep: async (ms) => {
        waits.push(ms);
        await writeFile(path, 'баркод;остаток\n1;2\n3;4\n');
      },
    });
    assert.equal(result.state, 'unstable');
    assert.deepEqual(waits, [STABILITY_WINDOW_MS]);
  });
});
