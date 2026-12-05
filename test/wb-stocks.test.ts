import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createStocksApi, WarehouseGuardError, type StocksApiOptions } from '../src/wb/stocks.ts';
import { createTestHttp, type FakeReply } from './helpers.ts';

const OUR = { id: 843941, name: 'Основной склад' };
const FOREIGN_ID = 517449;

const setup = (replies: FakeReply[], overrides: Partial<StocksApiOptions> = {}) => {
  const env = createTestHttp(replies, { maxRetries: 1 });
  const api = createStocksApi({
    http: env.http,
    logger: env.logger,
    marketplaceUrl: 'https://marketplace.test',
    warehouse: OUR,
    batchSize: 2,
    dryRun: false,
    ...overrides,
  });
  return { api, ...env };
};

const items = (...ids: number[]) => ids.map((chrtId) => ({ chrtId, amount: chrtId * 10 }));

describe('stocks: warehouse guard', () => {
  it('refuses to write to another warehouse before sending anything', async () => {
    const { api, fetch } = setup([]);
    await assert.rejects(api.update(FOREIGN_ID, items(1)), WarehouseGuardError);
    assert.equal(fetch.requests.length, 0);
  });

  it('refuses to read another warehouse', async () => {
    const { api, fetch } = setup([]);
    await assert.rejects(api.read(FOREIGN_ID, [1]), WarehouseGuardError);
    assert.equal(fetch.requests.length, 0);
  });

  it('guards even in dry run', async () => {
    const { api } = setup([], { dryRun: true });
    await assert.rejects(api.update(FOREIGN_ID, items(1)), WarehouseGuardError);
  });
});

describe('stocks: update', () => {
  it('sends batches sequentially to our warehouse in the chrtId format', async () => {
    const { api, fetch } = setup([{ status: 204 }, { status: 204 }]);
    const results = await api.update(OUR.id, items(1, 2, 3));

    assert.deepEqual(results.map((r) => r.status), ['applied', 'applied']);
    assert.deepEqual(fetch.requests.map((r) => [r.method, r.url]), [
      ['PUT', 'https://marketplace.test/api/v3/stocks/843941'],
      ['PUT', 'https://marketplace.test/api/v3/stocks/843941'],
    ]);
    assert.deepEqual(fetch.requests[0]?.body, { stocks: [{ chrtId: 1, amount: 10 }, { chrtId: 2, amount: 20 }] });
  });

  it('treats 409 as partial: only listed items are rejected, the batch is not resent', async () => {
    const conflict = [{ data: [{ sku: '', chrtId: 2, amount: 20 }], code: 'NotFound', message: 'Not found' }];
    const { api, fetch } = setup([{ status: 409, body: conflict }]);
    const [result] = await api.update(OUR.id, items(1, 2));

    assert.equal(result?.status, 'partially_applied');
    assert.deepEqual(result?.rejected, [{ chrtId: 2, amount: 20, code: 'NotFound', message: 'Not found' }]);
    assert.equal(fetch.requests.length, 1);
  });

  it('marks the batch failed on unparseable 409 and on 400', async () => {
    const { api } = setup([
      { status: 409, body: { weird: true } },
      { status: 400, body: { code: 'IncorrectRequestBody' } },
    ]);
    const results = await api.update(OUR.id, items(1, 2, 3, 4));
    assert.deepEqual(results.map((r) => r.status), ['failed', 'failed']);
    assert.match(results[1]?.error ?? '', /IncorrectRequestBody/);
  });

  it('keeps going after a batch that failed even with retries', async () => {
    const { api } = setup([{ status: 500 }, { status: 500 }, { status: 204 }]);
    const results = await api.update(OUR.id, items(1, 2, 3));
    assert.deepEqual(results.map((r) => r.status), ['failed', 'applied']);
    assert.match(results[0]?.error ?? '', /HTTP 500/);
  });

  it('sends nothing in dry run', async () => {
    const { api, fetch } = setup([], { dryRun: true });
    const results = await api.update(OUR.id, items(1, 2, 3));
    assert.deepEqual(results.map((r) => r.status), ['dry_run', 'dry_run']);
    assert.equal(fetch.requests.length, 0);
  });
});

describe('stocks: read', () => {
  it('reads in batches and collapses per-barcode duplicates of a size', async () => {
    const { api, fetch } = setup([
      { status: 200, body: { stocks: [{ chrtId: 1, amount: 5 }, { chrtId: 2, amount: 7 }, { chrtId: 2, amount: 7 }] } },
      { status: 200, body: { stocks: [{ chrtId: 3, amount: 0 }] } },
    ]);
    const stocks = await api.read(OUR.id, [1, 2, 3]);
    assert.deepEqual([...stocks], [[1, 5], [2, 7], [3, 0]]);
    assert.deepEqual(fetch.requests[0]?.body, { chrtIds: [1, 2] });
  });
});
