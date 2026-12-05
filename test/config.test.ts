import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigError, loadConfig } from '../src/config.ts';

const BASE_ENV = { WB_TOKEN: 'token-value' };

const problemsOf = (env: Record<string, string>): string[] => {
  try {
    loadConfig(env);
  } catch (err) {
    if (err instanceof ConfigError) return err.problems;
    throw err;
  }
  return [];
};

describe('loadConfig', () => {
  it('applies defaults when only the token is set', () => {
    const config = loadConfig(BASE_ENV);
    assert.equal(config.wb.warehouseName, 'Основной склад');
    assert.equal(config.wb.warehouseId, null);
    assert.equal(config.batchSize, 1000);
    assert.equal(config.pollIntervalSec, 60);
    assert.equal(config.staleAfterMin, 60);
    assert.equal(config.alertTelegram, null);
    assert.equal(config.dryRun, false);
  });

  it('requires the token', () => {
    assert.deepEqual(problemsOf({}), ['WB_TOKEN is required']);
  });

  it('strips trailing slashes from URLs', () => {
    const config = loadConfig({ ...BASE_ENV, WB_MARKETPLACE_URL: 'https://example.test/' });
    assert.equal(config.wb.marketplaceUrl, 'https://example.test');
  });

  it('rejects batch size above the WB limit of 1000', () => {
    assert.match(problemsOf({ ...BASE_ENV, BATCH_SIZE: '1001' })[0] ?? '', /BATCH_SIZE/);
  });

  it('reports every problem at once', () => {
    const problems = problemsOf({ WB_COMMON_URL: 'not a url', MAX_RETRIES: 'many', DRY_RUN: 'maybe' });
    assert.equal(problems.length, 4);
  });

  it('requires both Telegram settings together', () => {
    assert.match(problemsOf({ ...BASE_ENV, ALERT_TG_CHAT_ID: '42' })[0] ?? '', /set together/);
  });

  it('parses optional warehouse id and booleans', () => {
    const config = loadConfig({ ...BASE_ENV, WB_WAREHOUSE_ID: '843941', DRY_RUN: 'true' });
    assert.equal(config.wb.warehouseId, 843941);
    assert.equal(config.dryRun, true);
  });
});
