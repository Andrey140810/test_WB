import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createAlerter } from '../src/alert.ts';
import { createMemoryLogger } from './helpers.ts';

describe('alerter', () => {
  it('calls a human once when a problem starts and once when it is over', async () => {
    const sent: string[] = [];
    const alerter = createAlerter(createMemoryLogger(), async (text) => { sent.push(text); });

    await alerter.onPass('ok', 'fine');
    await alerter.onPass('stale', 'file is old');
    await alerter.onPass('stale', 'file is old');
    await alerter.onPass('unstable', 'being written');
    await alerter.onPass('ok', 'updated 3');
    await alerter.onPass('ok', 'updated 1');

    assert.equal(sent.length, 2);
    assert.match(sent[0] ?? '', /file is old/);
    assert.match(sent[1] ?? '', /снова в порядке/);
  });

  it('alerts again when the problem changes', async () => {
    const sent: string[] = [];
    const alerter = createAlerter(createMemoryLogger(), async (text) => { sent.push(text); });
    await alerter.onPass('stale', 'old');
    await alerter.onPass('failed', 'bad token');
    assert.equal(sent.length, 2);
  });

  it('logs the problem even without Telegram and survives notifier failures', async () => {
    const logger = createMemoryLogger();
    await createAlerter(logger, null).onPass('failed', 'boom');
    await createAlerter(logger, async () => { throw new Error('telegram down'); }).onPass('failed', 'boom');
    assert.deepEqual(logger.entries.map((e) => e.event), ['alert.problem', 'alert.problem', 'alert.failed']);
  });
});
