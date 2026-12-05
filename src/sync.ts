import { setTimeout as delay } from 'node:timers/promises';
import type { Alerter } from './alert.ts';
import type { Config } from './config.ts';
import { CsvFormatError, parseStocksCsv } from './csv.ts';
import type { Logger } from './logger.ts';
import { buildStockPlan, checkZeroing, collectBatchResults, findNotApplied, splitByCurrent } from './plan.ts';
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

  let catalogCache: { warehouse: Warehouse; index: SizeIndex; loadedAt: number } | null = null;
  // In memory on purpose: after a restart (and in --once) the file is always sent
  let lastSyncedHash: string | null = null;
  let confirmationAvailable = options.confirmed;

  const loadCatalog = async (): Promise<{ warehouse: Warehouse; index: SizeIndex }> => {
    if (catalogCache && now() - catalogCache.loadedAt < CATALOG_TTL_MS) return catalogCache;
    const warehouse = resolveWarehouse(await catalog.getWarehouses(), config.wb.warehouseName, config.wb.warehouseId);
    const index = await catalog.getSizeIndex();
    catalogCache = { warehouse, index, loadedAt: now() };
    logger.info('catalog.loaded', { warehouse, sizes: index.barcodesByChrtId.size, barcodes: index.chrtIdByBarcode.size });
    return catalogCache;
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

    const { warehouse, index } = await loadCatalog();
    report.warehouse = warehouse;
    const plan = buildStockPlan(parsed, index);
    report.problems.push(...plan.problems);
    report.counts.sizesPlanned = plan.stocks.length;

    const stocksApi = deps.createStocksApi(warehouse);
    const current = await stocksApi.read(warehouse.id, plan.stocks.map((s) => s.chrtId));
    const { toSend, alreadyActual } = splitByCurrent(plan.stocks, current);
    report.counts.alreadyActual = alreadyActual.length;

    const zeroing = checkZeroing(toSend, current, plan.stocks.length, { maxPercent: config.zeroGuardPercent, minCount: ZEROING_MIN_COUNT });
    if (zeroing.suspicious && !confirmationAvailable) {
      return ['needs_confirmation', `Файл обнулил бы ${zeroing.zeroed} из ${zeroing.positiveNow} товаров, которые сейчас в наличии. `
        + 'В WB ничего не отправлено. Если файл верный — запустите с --confirm (или CONFIRM=1)'];
    }

    if (toSend.length === 0) {
      if (!config.dryRun) lastSyncedHash = file.sha256;
      return ['ok', `Все ${alreadyActual.length} позиций на WB уже совпадают с файлом`];
    }

    // Audit trail: request bodies are shortened in the log, this keeps every change "was → now"
    logger.info('stocks.sending', {
      dryRun: config.dryRun,
      items: toSend.map((s) => ({ chrtId: s.chrtId, barcodes: s.barcodes, was: current.get(s.chrtId) ?? null, now: s.amount })),
    });
    const results = await stocksApi.update(warehouse.id, toSend);
    report.counts.sent = toSend.length;
    if (config.dryRun) return ['dry_run', `DRY_RUN: отправили бы ${toSend.length} позиций, в WB ничего не записано`];
    if (zeroing.suspicious) {
      confirmationAvailable = false;
      logger.warn('pass.confirmed_zeroing', { zeroed: zeroing.zeroed, positiveNow: zeroing.positiveNow });
    }

    const sent = collectBatchResults(results, new Map(toSend.map((s) => [s.chrtId, s])));
    const readBack = sent.accepted.length > 0 ? await stocksApi.read(warehouse.id, sent.accepted.map((s) => s.chrtId)) : new Map<number, number>();
    const notApplied = findNotApplied(sent.accepted, readBack);
    report.problems.push(...sent.problems, ...notApplied);
    report.counts.applied = sent.accepted.length - notApplied.length;

    const failedOnWb = sent.problems.length + notApplied.length;
    if (failedOnWb === 0) {
      lastSyncedHash = file.sha256;
      return ['ok', `Обновлено ${report.counts.applied}, уже совпадали ${alreadyActual.length}`];
    }
    return [
      report.counts.applied > 0 ? 'partial' : 'failed',
      `Обновлено ${report.counts.applied} из ${toSend.length}, на стороне WB не прошло ${failedOnWb}`,
    ];
  };

  const persist = async (report: SyncReport): Promise<void> => {
    try {
      await saveSnapshot(config.statusFile, mergeIntoSnapshot(await loadSnapshot(config.statusFile), report));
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
        warehouse: null,
        counts: { ...EMPTY_COUNTS },
        rowErrors: [],
        problems: [],
      };

      try {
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
