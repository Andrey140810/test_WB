import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderPage } from '../src/page.ts';
import { createStatusServer } from '../src/server.ts';
import { EMPTY_COUNTS, saveSnapshot, type StatusSnapshot, type SyncReport } from '../src/status.ts';
import { createMemoryLogger } from './helpers.ts';

const NOW = new Date('2026-12-06T10:00:00Z');

const report: SyncReport = {
  outcome: 'partial',
  message: 'Обновлено 2 из 3',
  startedAt: '2026-12-06T09:58:00.000Z',
  finishedAt: '2026-12-06T09:58:04.500Z',
  dryRun: false,
  file: { path: 'data/stocks.csv', exists: true, modifiedAt: '2026-12-06T09:57:00.000Z' },
  warehouses: [{ id: 843941, name: 'Основной склад' }],
  counts: { ...EMPTY_COUNTS, fileRows: 3038, sent: 3, applied: 2, problems: 1, rowErrors: 1 },
  rowErrors: [{ line: 1221, raw: '2015757181290;<script>alert(1)</script>', barcode: '2015757181290', warehouse: '', reason: 'invalid_amount' }],
  problems: [{ barcodes: ['2000000000001'], chrtId: 5, reason: 'rejected_by_wb', detail: 'NotFound: Not found' }],
};

const snapshot: StatusSnapshot = {
  lastCheck: { outcome: 'stale', message: 'Файл не обновлялся 90 мин', startedAt: report.startedAt, finishedAt: '2026-12-06T09:59:00.000Z', file: report.file },
  lastSync: report,
};

const file = { path: 'data/stocks.csv', modifiedAt: '2026-12-06T08:30:00.000Z' };

describe('renderPage', () => {
  const html = renderPage({ snapshot, file, staleAfterMin: 60, now: NOW });

  it('shows the current problem as an alert banner', () => {
    assert.match(html, /banner--bad" role="alert"/);
    assert.match(html, /Файл устарел или его нет/);
    assert.match(html, /Файл не обновлялся 90 мин/);
  });

  it('shows when the last sync was and how many items were updated', () => {
    assert.match(html, /06\.12\.2026, 12:58:04 МСК, 4\.5 с/);
    assert.match(html, /Обновлено<\/dt><dd class="facts__value">2</);
    assert.match(html, /Основной склад \(843941\)/);
  });

  it('lists what failed with human-readable reasons', () => {
    assert.match(html, /Не прошло: товары: 1/);
    assert.match(html, /WB отклонил/);
    assert.match(html, /Остаток — не число/);
  });

  it('escapes file content', () => {
    assert.equal(html.includes('<script>alert(1)</script>'), false);
    assert.match(html, /&#60;script&#62;/);
  });

  it('marks a stale file age', () => {
    assert.match(html, /facts__value--bad">1 ч 30 мин \(порог 60 мин\)/);
  });

  it('renders before the first pass', () => {
    assert.match(renderPage({ snapshot: null, file: { path: 'x', modifiedAt: null }, staleAfterMin: 60, now: NOW }), /Проходов ещё не было/);
  });
});

describe('status server', () => {
  let dir = '';
  let base = '';
  let server: ReturnType<typeof createStatusServer>;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'page-'));
    const statusFile = join(dir, 'status.json');
    await saveSnapshot(statusFile, snapshot);
    server = createStatusServer({ statusFile, stocksFile: join(dir, 'missing.csv'), staleAfterMin: 60, logger: createMemoryLogger() });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    server.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('serves the HTML page', async () => {
    const res = await fetch(`${base}/`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /text\/html/);
    assert.match(await res.text(), /файла нет/);
  });

  it('serves the same data as JSON with live file info', async () => {
    const res = await fetch(`${base}/status.json`);
    const data = await res.json() as StatusSnapshot & { file: { modifiedAt: string | null } };
    assert.equal(data.lastSync?.counts.applied, 2);
    assert.equal(data.file.modifiedAt, null);
  });

  it('answers 404 for anything else', async () => {
    assert.equal((await fetch(`${base}/admin`)).status, 404);
    assert.equal((await fetch(`${base}/`, { method: 'POST' })).status, 404);
  });
});
