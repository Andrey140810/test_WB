const WB_MAX_BATCH_SIZE = 1000;
const MAX_PORT = 65_535;
const BYTES_IN_MB = 1024 * 1024;

export interface TelegramAlertConfig {
  botToken: string;
  chatId: string;
}

export interface Config {
  wb: {
    token: string;
    contentUrl: string;
    marketplaceUrl: string;
    commonUrl: string;
    warehouseName: string;
    warehouseId: number | null;
    /** File warehouse label → WB warehouse name. Empty: single-warehouse file goes to warehouseName. */
    warehouseMap: Map<string, string>;
    /** Minimal pause between requests to the same host: sandbox allows 1 request/sec. */
    requestIntervalMs: number;
  };
  stocksFile: string;
  pollIntervalSec: number;
  staleAfterMin: number;
  alertTelegram: TelegramAlertConfig | null;
  batchSize: number;
  maxRetries: number;
  /** Max share (%) of in-stock items a pass may zero without --confirm. 0 disables the guard. */
  zeroGuardPercent: number;
  statusHost: string;
  statusPort: number;
  statusFile: string;
  logFile: string;
  logMaxBytes: number;
  logMaxFiles: number;
  logFullRequestBody: boolean;
  dryRun: boolean;
}

export class ConfigError extends Error {
  readonly problems: string[];

  constructor(problems: string[]) {
    super(`Invalid configuration:\n- ${problems.join('\n- ')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

type Env = Record<string, string | undefined>;

/** Collects all problems instead of failing on the first one, so the user fixes .env in one go. */
class EnvReader {
  readonly problems: string[] = [];
  private readonly env: Env;

  constructor(env: Env) {
    this.env = env;
  }

  private raw(name: string): string | undefined {
    const value = this.env[name]?.trim();
    return value === '' ? undefined : value;
  }

  string(name: string, fallback?: string): string {
    const value = this.raw(name) ?? fallback;
    if (value === undefined) {
      this.problems.push(`${name} is required`);
      return '';
    }
    return value;
  }

  optionalString(name: string): string | null {
    return this.raw(name) ?? null;
  }

  url(name: string, fallback: string): string {
    const value = this.string(name, fallback);
    try {
      const url = new URL(value);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('protocol');
      return value.replace(/\/+$/, '');
    } catch {
      this.problems.push(`${name} must be an http(s) URL, got "${value}"`);
      return '';
    }
  }

  int(name: string, fallback: number, min: number, max = Number.MAX_SAFE_INTEGER): number {
    const value = this.raw(name);
    if (value === undefined) return fallback;
    const parsed = Number(value);
    if (!/^\d+$/.test(value) || parsed < min || parsed > max) {
      this.problems.push(`${name} must be an integer in [${min}, ${max}], got "${value}"`);
      return fallback;
    }
    return parsed;
  }

  optionalInt(name: string, min: number): number | null {
    return this.raw(name) === undefined ? null : this.int(name, 0, min);
  }

  bool(name: string, fallback: boolean): boolean {
    const value = this.raw(name)?.toLowerCase();
    if (value === undefined) return fallback;
    if (['true', '1', 'yes'].includes(value)) return true;
    if (['false', '0', 'no'].includes(value)) return false;
    this.problems.push(`${name} must be true or false, got "${value}"`);
    return fallback;
  }
}

/** WB_WAREHOUSES="Основной=Основной склад;Люберцы=Склад Люберцы" */
const readWarehouseMap = (reader: EnvReader): Map<string, string> => {
  const raw = reader.optionalString('WB_WAREHOUSES');
  const map = new Map<string, string>();
  if (!raw) return map;
  for (const pair of raw.split(';').map((p) => p.trim()).filter(Boolean)) {
    const [label, name] = pair.split('=').map((v) => v.trim());
    if (!label || !name) reader.problems.push(`WB_WAREHOUSES: "${pair}" must look like "label=WB warehouse name"`);
    else map.set(label, name);
  }
  return map;
};

const readTelegram = (reader: EnvReader): TelegramAlertConfig | null => {
  const botToken = reader.optionalString('ALERT_TG_BOT_TOKEN');
  const chatId = reader.optionalString('ALERT_TG_CHAT_ID');
  if (botToken && chatId) return { botToken, chatId };
  if (botToken || chatId) reader.problems.push('ALERT_TG_BOT_TOKEN and ALERT_TG_CHAT_ID must be set together');
  return null;
};

export const loadConfig = (env: Env = process.env): Config => {
  const reader = new EnvReader(env);
  const token = reader.string('WB_TOKEN');
  if (/\s/.test(token)) reader.problems.push('WB_TOKEN must not contain whitespace');

  const config: Config = {
    wb: {
      token,
      contentUrl: reader.url('WB_CONTENT_URL', 'https://content-api.essentq.ru'),
      marketplaceUrl: reader.url('WB_MARKETPLACE_URL', 'https://marketplace-api.essentq.ru'),
      commonUrl: reader.url('WB_COMMON_URL', 'https://common-api.essentq.ru'),
      warehouseName: reader.string('WB_WAREHOUSE_NAME', 'Основной склад'),
      warehouseId: reader.optionalInt('WB_WAREHOUSE_ID', 1),
      warehouseMap: readWarehouseMap(reader),
      requestIntervalMs: reader.int('WB_REQUEST_INTERVAL_MS', 1100, 0, 60_000),
    },
    stocksFile: reader.string('STOCKS_FILE', './data/stocks.csv'),
    pollIntervalSec: reader.int('POLL_INTERVAL_SEC', 60, 10),
    staleAfterMin: reader.int('STALE_AFTER_MIN', 60, 1),
    alertTelegram: readTelegram(reader),
    batchSize: reader.int('BATCH_SIZE', WB_MAX_BATCH_SIZE, 1, WB_MAX_BATCH_SIZE),
    maxRetries: reader.int('MAX_RETRIES', 3, 0, 10),
    zeroGuardPercent: reader.int('ZERO_GUARD_PERCENT', 30, 0, 100),
    statusHost: reader.string('STATUS_HOST', '127.0.0.1'),
    statusPort: reader.int('STATUS_PORT', 8080, 1, MAX_PORT),
    statusFile: reader.string('STATUS_FILE', './status/last-pass.json'),
    logFile: reader.string('LOG_FILE', './logs/service.log'),
    logMaxBytes: reader.int('LOG_MAX_SIZE_MB', 10, 1, 1024) * BYTES_IN_MB,
    logMaxFiles: reader.int('LOG_MAX_FILES', 5, 0, 100),
    logFullRequestBody: reader.bool('LOG_FULL_REQUEST_BODY', false),
    dryRun: reader.bool('DRY_RUN', false),
  };

  if (reader.problems.length > 0) throw new ConfigError(reader.problems);
  return config;
};
