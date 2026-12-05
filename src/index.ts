import { parseArgs } from 'node:util';
import { ConfigError, loadConfig } from './config.ts';
import { createFileLogger, maskSecret } from './logger.ts';
import { runEvery } from './scheduler.ts';
import { runPass, type PassResult } from './sync.ts';

const MS_IN_SEC = 1000;
const SUCCESS_OUTCOMES: ReadonlySet<PassResult['outcome']> = new Set(['ok', 'skipped']);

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
    token: maskSecret(config.wb.token),
    marketplaceUrl: config.wb.marketplaceUrl,
    contentUrl: config.wb.contentUrl,
    stocksFile: config.stocksFile,
  });

  const deps = { config, logger };
  const options = { confirmed: args.confirm };

  if (args.once) {
    const result = await runPass(deps, options);
    return SUCCESS_OUTCOMES.has(result.outcome) ? 0 : 1;
  }

  const controller = new AbortController();
  const stop = (signal: string): void => {
    logger.info('service.stop', { signal });
    controller.abort();
  };
  process.once('SIGINT', () => stop('SIGINT'));
  process.once('SIGTERM', () => stop('SIGTERM'));

  await runEvery(config.pollIntervalSec * MS_IN_SEC, async () => {
    try {
      await runPass(deps, options);
    } catch (err) {
      logger.error('pass.crashed', { error: err instanceof Error ? err.stack : String(err) });
    }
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
