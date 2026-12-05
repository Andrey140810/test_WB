import { parseArgs } from 'node:util';
import { createAlerter, createTelegramNotify } from './alert.ts';
import { ConfigError, loadConfig } from './config.ts';
import { createFileLogger, maskSecret } from './logger.ts';
import { runEvery } from './scheduler.ts';
import type { PassOutcome } from './status.ts';
import { createSyncService } from './sync.ts';
import { createCatalogApi } from './wb/catalog.ts';
import { createHttpClient } from './wb/http.ts';
import { createStocksApi } from './wb/stocks.ts';

const MS_IN_SEC = 1000;
const SUCCESS_OUTCOMES: ReadonlySet<PassOutcome> = new Set(['ok', 'unchanged', 'dry_run']);

const main = async (): Promise<number> => {
  const { values: args } = parseArgs({
    options: {
      once: { type: 'boolean', default: false },
      confirm: { type: 'boolean', default: process.env.CONFIRM === '1' },
    },
  });

  const config = loadConfig();
  const logger = createFileLogger(config.logFile);
  logger.info('service.start', {
    mode: args.once ? 'once' : 'loop',
    dryRun: config.dryRun,
    confirmed: args.confirm,
    token: maskSecret(config.wb.token),
    marketplaceUrl: config.wb.marketplaceUrl,
    contentUrl: config.wb.contentUrl,
    stocksFile: config.stocksFile,
  });

  const http = createHttpClient({
    token: config.wb.token,
    logger,
    maxRetries: config.maxRetries,
    requestIntervalMs: config.wb.requestIntervalMs,
    logFullRequestBody: config.logFullRequestBody,
  });
  const sync = createSyncService({
    config,
    logger,
    catalog: createCatalogApi(http, { common: config.wb.commonUrl, marketplace: config.wb.marketplaceUrl, content: config.wb.contentUrl }),
    createStocksApi: (warehouse) => createStocksApi({
      http,
      logger,
      marketplaceUrl: config.wb.marketplaceUrl,
      warehouse,
      batchSize: config.batchSize,
      dryRun: config.dryRun,
    }),
    alerter: createAlerter(logger, config.alertTelegram ? createTelegramNotify(config.alertTelegram) : null),
  }, { confirmed: args.confirm });

  if (args.once) {
    const report = await sync.runPass();
    process.stdout.write(`${report.outcome}: ${report.message}\n`);
    return SUCCESS_OUTCOMES.has(report.outcome) ? 0 : 1;
  }

  const controller = new AbortController();
  const stop = (signal: string): void => {
    logger.info('service.stop', { signal });
    controller.abort();
  };
  process.once('SIGINT', () => stop('SIGINT'));
  process.once('SIGTERM', () => stop('SIGTERM'));

  // runPass never throws: every failure becomes a "failed" report
  await runEvery(config.pollIntervalSec * MS_IN_SEC, async () => {
    await sync.runPass();
  }, controller.signal);
  return 0;
};

main().then(
  (code) => { process.exitCode = code; },
  (err: unknown) => {
    const message = err instanceof ConfigError ? err.message : err instanceof Error ? err.stack : String(err);
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  },
);
