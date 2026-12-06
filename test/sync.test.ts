import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.ts';
import type { PassOutcome, StatusSnapshot } from '../src/status.ts';
import { createSyncService } from '../src/sync.ts';
import type { CatalogApi, SizeIndex, Warehouse } from '../src/wb/catalog.ts';
import { WbAuthError } from '../src/wb/http.ts';
import type { BatchResult, StockItem, StocksApi } from '../src/wb/stocks.ts';
import { createMemoryLogger } from './helpers.ts';

const OUR: Warehouse = { id: 843941, name: 'Основной склад' };
const WAREHOUSES: Warehouse[] = [{ id: 517449, name: 'Склад Люберцы' }, OUR];
const SIZES: Record<number, string[]> = { 1: ['111'], 2: ['221', '222'], 3: ['333'] };

/** In-memory WB: keeps stocks per chrtId, applies writes, can be told to misbehave. */
const createFakeWb = (initial: Record<number, number>, sizes: Record<number, string[]>, dryRun: boolean) => {
  const stocks = new Map(Object.entries(initial).map(([k, v]) => [Number(k), v]));
  const writes: StockItem[][] = [];
  const state = { rejectChrtIds: new Set<number>(), ignoreWrites: false, authError: false };

  const index: SizeIndex = { chrtIdByBarcode: new Map(), barcodesByChrtId: new Map() };
  for (const [chrt, skus] of Object.entries(sizes)) {
    index.barcodesByChrtId.set(Number(chrt), skus);
    for (const sku of skus) index.chrtIdByBarcode.set(sku, Number(chrt));
  }

  const catalog: CatalogApi = {
    ping: async () => {},
    getWarehouses: async () => {
      if (state.authError) throw new WbAuthError('HTTP 401');
      return WAREHOUSES;
    },
    getSizeIndex: async () => index,
  };

  const stocksApi: StocksApi = {
    read: async (_id, chrtIds) => new Map(chrtIds.flatMap((id) => (stocks.has(id) ? [[id, stocks.get(id) ?? 0]] : []))),
    update: async (_id, items): Promise<BatchResult[]> => {
      // mirrors the real client: dry run sends nothing
      if (dryRun) return [{ items, status: 'dry_run', rejected: [], error: null }];
      writes.push(items);
      const rejected = items.filter((i) => state.rejectChrtIds.has(i.chrtId)).map((i) => ({ ...i, code: 'NotFound', message: 'Not found' }));
      if (!state.ignoreWrites) for (const i of items) if (!state.rejectChrtIds.has(i.chrtId)) stocks.set(i.chrtId, i.amount);
      return [{ items, status: rejected.length > 0 ? 'partially_applied' : 'applied', rejected, error: null }];
    },
  };
  return { catalog, stocksApi, stocks, writes, state };
};

describe('sync pass', () => {
  let dir = '';
  let csvPath = '';
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'sync-'));
    csvPath = join(dir, 'stocks.csv');
  });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  const writeCsv = async (rows: string[], ageMs = 60_000): Promise<void> => {
    await writeFile(csvPath, ['баркод;остаток', ...rows].join('\r\n'));
    const time = new Date(Date.now() - ageMs);
    await utimes(csvPath, time, time);
  };

  const setup = (
    wbStocks: Record<number, number>,
    { env = {}, confirmed = false, sizes = SIZES }: { env?: Record<string, string>; confirmed?: boolean; sizes?: Record<number, string[]> } = {},
  ) => {
    const logger = createMemoryLogger();
    const alerts: string[] = [];
    const config = loadConfig({
      WB_TOKEN: 't',
      STOCKS_FILE: csvPath,
      STATUS_FILE: join(dir, 'status.json'),
      ZERO_GUARD_PERCENT: '30',
      ...env,
    });
    const wb = createFakeWb(wbStocks, sizes, config.dryRun);
    const service = createSyncService({
      config,
      logger,
      catalog: wb.catalog,
      createStocksApi: () => wb.stocksApi,
      alerter: { onPass: async (outcome: PassOutcome, message: string) => { alerts.push(`${outcome}: ${message}`); } },
      sleep: async () => {},
    }, { confirmed });
    return { service, wb, logger, alerts };
  };

  const readStatus = async (): Promise<StatusSnapshot> => JSON.parse(await readFile(join(dir, 'status.json'), 'utf8'));

  it('sends only changed sizes, sums barcodes of one size and verifies the result', async () => {
    await writeCsv(['111;5', '221;81', '222;48', '333;7', '999;1', '777;н/д']);
    const { service, wb } = setup({ 1: 5, 2: 0, 3: 1 });

    const report = await service.runPass();

    assert.equal(report.outcome, 'ok');
    assert.deepEqual(wb.writes, [[{ chrtId: 2, amount: 129, barcodes: ['221', '222'] }, { chrtId: 3, amount: 7, barcodes: ['333'] }]]);
    assert.deepEqual(report.counts, { fileRows: 6, rowErrors: 1, sizesPlanned: 3, alreadyActual: 1, sent: 2, applied: 2, problems: 1 });
    assert.equal(report.problems[0]?.reason, 'not_on_wb');
    assert.equal((await readStatus()).lastSync?.outcome, 'ok');
  });

  it('does not resend a file that was already fully synced', async () => {
    await writeCsv(['111;9']);
    const { service, wb } = setup({ 1: 5 });
    await service.runPass();
    const second = await service.runPass();

    assert.equal(second.outcome, 'unchanged');
    assert.equal(wb.writes.length, 1);
    const status = await readStatus();
    assert.equal(status.lastCheck.outcome, 'unchanged');
    assert.equal(status.lastSync?.outcome, 'ok', 'details of the real sync are kept for the page');
  });

  it('remembers the synced file across restarts: orders reduce WB stock, an old file must not undo that', async () => {
    await writeCsv(['111;9']);
    const first = setup({ 1: 5 });
    await first.service.runPass();
    const restarted = setup({ 1: 8 });
    const report = await restarted.service.runPass();
    assert.equal(report.outcome, 'unchanged');
    assert.deepEqual(restarted.wb.writes, []);
  });

  it('syncs every warehouse from the file and refuses unknown ones', async () => {
    await writeFile(csvPath, ['баркод;склад;остаток', '111;Основной;9', '111;Люберцы;4', '333;Казань;1'].join('\n'));
    const { service, wb } = setup({ 1: 5 }, { env: { WB_WAREHOUSES: 'Основной=Основной склад;Люберцы=Склад Люберцы' } });
    const report = await service.runPass();
    assert.deepEqual(report.warehouses.map((w) => w.id), [843941, 517449]);
    assert.equal(wb.writes.length, 2);
    assert.deepEqual(report.problems.map((p) => [p.warehouse, p.reason]), [['Казань', 'unknown_warehouse']]);
  });

  for (const [name, prepare] of [
    ['missing', async () => {}],
    ['older than the threshold', () => writeCsv(['111;9'], 2 * 60 * 60 * 1000)],
  ] as const) {
    it(`sends nothing and calls a human when the file is ${name}`, async () => {
      await prepare();
      const { service, wb, alerts } = setup({ 1: 5 });
      const report = await service.runPass();

      assert.equal(report.outcome, 'stale');
      assert.deepEqual(wb.writes, []);
      assert.equal(wb.stocks.get(1), 5, 'stock on WB is untouched — no "set everything to 1"');
      assert.match(alerts[0] ?? '', /^stale: .*ничего не отправлено/);
    });
  }

  it('sends nothing when the file is not a stocks export', async () => {
    await writeFile(csvPath, '<html>error</html>');
    const { service, wb } = setup({ 1: 5 });
    const report = await service.runPass();
    assert.equal(report.outcome, 'failed');
    assert.deepEqual(wb.writes, []);
  });

  it('lets a few zeroed items through: the guard needs more than 10', async () => {
    await writeCsv(['111;0', '221;0', '222;0', '333;0']);
    const { service } = setup({ 1: 5, 2: 5, 3: 5 });
    assert.equal((await service.runPass()).outcome, 'ok');
  });

  it('waits for confirmation before zeroing many in-stock items, then lets one pass through', async () => {
    const ids = Array.from({ length: 20 }, (_, i) => i + 100);
    const sizes = Object.fromEntries(ids.map((id) => [id, [String(id)]]));
    const wbStocks = Object.fromEntries(ids.map((id) => [id, 5]));
    await writeCsv(ids.map((id) => `${id};0`));

    const strict = setup(wbStocks, { sizes });
    const blocked = await strict.service.runPass();
    assert.equal(blocked.outcome, 'needs_confirmation');
    assert.match(blocked.message, /20 из 20/);
    assert.deepEqual(strict.wb.writes, []);

    const confirmed = setup(wbStocks, { sizes, confirmed: true });
    assert.equal((await confirmed.service.runPass()).outcome, 'ok');
    assert.equal(confirmed.wb.writes.length, 1);
  });

  it('reports items rejected by WB and items WB silently ignored', async () => {
    await writeCsv(['111;9', '333;7']);
    const { service, wb } = setup({ 1: 5, 3: 1 });
    wb.state.rejectChrtIds.add(1);
    let report = await service.runPass();
    assert.equal(report.outcome, 'partial');
    assert.deepEqual(report.problems.map((p) => [p.chrtId, p.reason]), [[1, 'rejected_by_wb']]);
    assert.equal(report.counts.applied, 1);

    // partial pass is not remembered as synced: the same file is retried, only the leftover is sent
    wb.state.rejectChrtIds.clear();
    wb.state.ignoreWrites = true;
    report = await service.runPass();
    assert.deepEqual(wb.writes.at(-1)?.map((i) => i.chrtId), [1]);
    assert.deepEqual(report.problems.map((p) => [p.chrtId, p.reason]), [[1, 'not_applied']]);
    assert.equal(report.outcome, 'failed');
  });

  it('turns a bad token into a failed pass with a clear message', async () => {
    await writeCsv(['111;9']);
    const { service, wb } = setup({ 1: 5 });
    wb.state.authError = true;
    const report = await service.runPass();
    assert.equal(report.outcome, 'failed');
    assert.match(report.message, /токен/);
  });

  it('computes everything but sends nothing in dry run', async () => {
    await writeCsv(['111;9']);
    const { service, wb } = setup({ 1: 5 }, { env: { DRY_RUN: 'true' } });
    const report = await service.runPass();
    assert.equal(report.outcome, 'dry_run');
    assert.equal(report.counts.sent, 1);
    assert.equal(wb.stocks.get(1), 5);
    assert.deepEqual(wb.writes, []);
  });
});
