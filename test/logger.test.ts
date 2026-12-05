import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFileLogger, maskSecret } from '../src/logger.ts';

describe('maskSecret', () => {
  it('keeps only a short prefix of a JWT', () => {
    const masked = maskSecret('eyJhbGciOiJIUzI1NiJ9.payload.signature');
    assert.equal(masked, 'eyJh…***');
  });

  it('hides short secrets completely', () => {
    assert.equal(maskSecret('abc'), '***');
  });
});

describe('createFileLogger', () => {
  let dir = '';
  before(async () => { dir = await mkdtemp(join(tmpdir(), 'logger-')); });
  after(async () => { await rm(dir, { recursive: true, force: true }); });

  it('writes one JSON object per line', async () => {
    const file = join(dir, 'lines', 'service.log');
    const logger = createFileLogger(file, { stdout: false });
    logger.info('a', { n: 1 });
    logger.debug('b');

    const lines = (await readFile(file, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(lines.map((l) => [l.level, l.event]), [['info', 'a'], ['debug', 'b']]);
    assert.equal(lines[0].n, 1);
  });

  it('rotates by size and keeps at most maxFiles old files', async () => {
    const sub = join(dir, 'rotate');
    const file = join(sub, 'service.log');
    const logger = createFileLogger(file, { maxBytes: 300, maxFiles: 2, stdout: false });
    for (let i = 0; i < 30; i++) logger.info('event', { i, padding: 'x'.repeat(50) });

    assert.deepEqual((await readdir(sub)).sort(), ['service.log', 'service.log.1', 'service.log.2']);
    for (const name of ['service.log', 'service.log.1', 'service.log.2']) {
      const content = await readFile(join(sub, name), 'utf8');
      assert.ok(Buffer.byteLength(content) <= 300, `${name} is within the limit`);
      for (const line of content.trim().split('\n')) JSON.parse(line);
    }
    const last = (await readFile(file, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(last.at(-1).i, 29, 'the newest entry is in the current file');
  });
});
