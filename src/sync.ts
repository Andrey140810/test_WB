import { setTimeout as delay } from 'node:timers/promises';
import type { Alerter } from './alert.ts';
import type { Config } from './config.ts';
import { CsvFormatError, DEFAULT_WAREHOUSE_LABEL, parseStocksCsv, type WarehouseStocks } from './csv.ts';
import type { Logger } from './logger.ts';
import { buildStockPlan, checkZeroing, collectBatchResults, findNotApplied, splitByCurrent, type ItemProblem, type PlannedStock } from './plan.ts';
import { EMPTY_COUNTS, loadSnapshot, mergeIntoSnapshot, saveSnapshot, type PassOutcome, type SyncReport } from './status.ts';
import { checkStocksFile } from './stocks-file.ts';
import { resolveWarehouse, WarehouseResolveError, WbResponseError, type CatalogApi, type SizeIndex, type Warehouse } from './wb/catalog.ts';
import { WbAuthError, WbUnavailableError } from './wb/http.ts';
import { WarehouseGuardError, type StocksApi } from './wb/stocks.ts';

/** Cards rarely change; refreshing barcode → chrtId mapping hourly saves ~7 requests per pass. */
const CATALOG_TTL_MS = 60 * 60 * 1000;
const ZEROING_MIN_COUNT = 10;
const MS_IN_MIN = 60_000;

export interface SyncDeps {
  config: Config;
  logger: Logger;
  catalog: CatalogApi;
  createStocksApi: (warehouse: Warehouse) => StocksApi;
  alerter: Alerter;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface SyncOptions {
  /** Operator allowed one suspicious pass (mass zeroing). Consumed by the first pass that uses it. */
  confirmed: boolean;
}

export interface SyncService {
  runPass(): Promise<SyncReport>;
}

type Verdict = [PassOutcome, string];

const KNOWN_ERRORS = [CsvFormatError, WbAuthError, WbUnavailableError, WbResponseError, WarehouseResolveError, WarehouseGuardError];

const describeError = (err: unknown): string => {
  if (err instanceof CsvFormatError) return `Файл не похож на выгрузку остатков: ${err.message}. В WB ничего не отправлено`;
  if (err instanceof WbAuthError) return `WB отклонил токен: ${err.message}`;
  if (err instanceof WbUnavailableError) return `WB недоступен: ${err.message}`;
  if (err instanceof Error) return err.message;
  return String(err);
};

export const createSyncService = (deps: SyncDeps, options: SyncOptions): SyncService => {
  const { config, logger, catalog, alerter } = deps;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => delay(ms));

  let catalogCache: { warehouses: Warehouse[]; index: SizeIndex; loadedAt: number } | null = null;
  // Persisted in the status file: a restart must not resend an old file over WB-side order decrements
  let lastSyncedHash: string | null | undefined;
  let confirmationAvailable = options.confirmed;

  const loadCatalog = async (): Promise<{ warehouses: Warehouse[]; index: SizeIndex }> => {
    if (catalogCache && now() - catalogCache.loadedAt < CATALOG_TTL_MS) return catalogCache;
    const warehouses = await catalog.getWarehouses();
    const index = await catalog.getSizeIndex();
    catalogCache = { warehouses, index, loadedAt: now() };
    logger.info('catalog.loaded', { warehouses, sizes: index.barcodesByChrtId.size, barcodes: index.chrtIdByBarcode.size });
    return catalogCache;
  };

  /** File label → our WB warehouse. Unknown labels are never guessed. */
  const warehouseFor = (label: string, warehouses: Warehouse[]): Warehouse | null => {
    if (label === DEFAULT_WAREHOUSE_LABEL) return resolveWarehouse(warehouses, config.wb.warehouseName, config.wb.warehouseId);
    const name = config.wb.warehouseMap.get(label);
    return name ? resolveWarehouse(warehouses, name, null) : null;
  };

  interface WarehouseWork {
    warehouse: Warehouse;
    stocksApi: StocksApi;
    current: Map<number, number>;
    toSend: PlannedStock[];
  }

  const prepareWarehouse = async (label: string, stocks: WarehouseStocks, warehouses: Warehouse[], index: SizeIndex, report: SyncReport): Promise<WarehouseWork | null> => {
    const warehouse = warehouseFor(label, warehouses);
    if (!warehouse) {
      report.problems.push({ warehouse: label, barcodes: [], chrtId: null, reason: 'unknown_warehouse', detail: `${stocks.items.size} баркодов; добавьте склад в WB_WAREHOUSES` });
      return null;
    }
    report.warehouses.push(warehouse);
    const plan = buildStockPlan(stocks, index);
    report.problems.push(...plan.problems.map((p) => ({ ...p, warehouse: warehouse.name })));
    report.counts.sizesPlanned += plan.stocks.length;

    const stocksApi = deps.createStocksApi(warehouse);
    const current = await stocksApi.read(warehouse.id, plan.stocks.map((s) => s.chrtId));
    const { toSend, alreadyActual } = splitByCurrent(plan.stocks, current);
    report.counts.alreadyActual += alreadyActual.length;
    return { warehouse, stocksApi, current, toSend };
  };

  /** Sends one warehouse and verifies it. Returns problems reported by WB. */
  const sendWarehouse = async ({ warehouse, stocksApi, current, toSend }: WarehouseWork, report: SyncReport): Promise<ItemProblem[]> => {
    // Audit trail: request bodies are shortened in the log, this keeps every change "was → now"
    logger.info('stocks.sending', {
      warehouse,
      dryRun: config.dryRun,
      items: toSend.map((s) => ({ chrtId: s.chrtId, barcodes: s.barcodes, was: current.get(s.chrtId) ?? null, now: s.amount })),
    });
    const results = await stocksApi.update(warehouse.id, toSend);
    report.counts.sent += toSend.length;
    if (config.dryRun) return [];

    const sent = collectBatchResults(results, new Map(toSend.map((s) => [s.chrtId, s])));
    const readBack = sent.accepted.length > 0 ? await stocksApi.read(warehouse.id, sent.accepted.map((s) => s.chrtId)) : new Map<number, number>();
    const notApplied = findNotApplied(sent.accepted, readBack);
    report.counts.applied += sent.accepted.length - notApplied.length;
    return [...sent.problems, ...notApplied].map((p) => ({ ...p, warehouse: warehouse.name }));
  };

  const execute = async (report: SyncReport): Promise<Verdict> => {
    const path = config.stocksFile;
    const file = await checkStocksFile(path, { staleAfterMs: config.staleAfterMin * MS_IN_MIN, now, sleep });
    if (file.state === 'missing') return ['stale', `Файла ${path} нет. В WB ничего не отправлено`];

    report.file = { path, exists: true, modifiedAt: file.modifiedAt.toISOString() };
    if (file.state === 'stale') {
      const minutes = Math.round(file.ageMs / MS_IN_MIN);
      return ['stale', `Файл не обновлялся ${minutes} мин (порог ${config.staleAfterMin} мин). В WB ничего не отправлено`];
    }
    if (file.state === 'unstable') return ['unstable', 'Файл сейчас записывается, ждём следующего прохода'];
    if (file.sha256 === lastSyncedHash) return ['unchanged', 'Файл не менялся с последнего успешного прохода'];

    const parsed = parseStocksCsv(file.content);
    report.rowErrors = parsed.errors;
    report.counts.fileRows = parsed.dataRows;
    if (parsed.duplicates.length > 0) logger.warn('csv.duplicates_collapsed', { duplicates: parsed.duplicates });

    const { warehouses, index } = await loadCatalog();
    const work: WarehouseWork[] = [];
    for (const [label, stocks] of parsed.byWarehouse) {
      const prepared = await prepareWarehouse(label, stocks, warehouses, index, report);
      if (prepared) work.push(prepared);
    }

    // The guard is checked for every warehouse before anything is sent: all or nothing
    for (const { warehouse, current, toSend } of work) {
      const planned = toSend.length + [...current.keys()].length;
      const zeroing = checkZeroing(toSend, current, planned, { maxPercent: config.zeroGuardPercent, minCount: ZEROING_MIN_COUNT });
      if (zeroing.suspicious && !confirmationAvailable) {
        return ['needs_confirmation', `Файл обнулил бы на складе «${warehouse.name}» ${zeroing.zeroed} из ${zeroing.positiveNow} товаров, которые сейчас в наличии. `
          + 'В WB ничего не отправлено. Если файл верный — запустите с --confirm (или CONFIRM=1)'];
      }
    }

    const wbProblems: ItemProblem[] = [];
    for (const item of work.filter((w) => w.toSend.length > 0)) wbProblems.push(...await sendWarehouse(item, report));
    report.problems.push(...wbProblems);
    if (confirmationAvailable && report.counts.sent > 0 && !config.dryRun) confirmationAvailable = false;

    if (config.dryRun) return ['dry_run', `DRY_RUN: отправили бы ${report.counts.sent} позиций, в WB ничего не записано`];
    if (wbProblems.length === 0) {
      lastSyncedHash = file.sha256;
      return report.counts.sent === 0
        ? ['ok', `Все ${report.counts.alreadyActual} позиций на WB уже совпадают с файлом`]
        : ['ok', `Обновлено ${report.counts.applied}, уже совпадали ${report.counts.alreadyActual}`];
    }
    return [
      report.counts.applied > 0 ? 'partial' : 'failed',
      `Обновлено ${report.counts.applied} из ${report.counts.sent}, на стороне WB не прошло ${wbProblems.length}`,
    ];
  };

  const persist = async (report: SyncReport): Promise<void> => {
    try {
      await saveSnapshot(config.statusFile, mergeIntoSnapshot(await loadSnapshot(config.statusFile), report, lastSyncedHash ?? null));
    } catch (err) {
      logger.error('status.save_failed', { error: err instanceof Error ? err.message : String(err) });
    }
  };

  return {
    async runPass() {
      const startedAt = new Date(now()).toISOString();
      const report: SyncReport = {
        outcome: 'failed',
        message: '',
        startedAt,
        finishedAt: startedAt,
        dryRun: config.dryRun,
        file: { path: config.stocksFile, exists: false, modifiedAt: null },
        warehouses: [],
        counts: { ...EMPTY_COUNTS },
        rowErrors: [],
        problems: [],
      };

      try {
        if (lastSyncedHash === undefined) lastSyncedHash = (await loadSnapshot(config.statusFile))?.lastSyncedHash ?? null;
        [report.outcome, report.message] = await execute(report);
      } catch (err) {
        report.outcome = 'failed';
        report.message = describeError(err);
        if (!KNOWN_ERRORS.some((cls) => err instanceof cls)) {
          logger.error('pass.crashed', { error: err instanceof Error ? err.stack : String(err) });
        }
      }

      report.finishedAt = new Date(now()).toISOString();
      report.counts.rowErrors = report.rowErrors.length;
      report.counts.problems = report.problems.length;
      const level = report.outcome === 'failed' || report.outcome === 'stale' || report.outcome === 'needs_confirmation' ? 'error' : 'info';
      logger[level]('pass.finished', { outcome: report.outcome, message: report.message, counts: report.counts });

      await persist(report);
      await alerter.onPass(report.outcome, report.message);
      return report;
    },
  };
};
