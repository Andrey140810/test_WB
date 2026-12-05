// Read-only reconnaissance of the WB sandbox API (stage 1).
// Never sends write requests: only GET and read-only POSTs (cards/list, stocks read).
import { readFile, mkdir, writeFile } from 'node:fs/promises';

const OUT_DIR = 'docs/explore';
const CARDS_PAGE_LIMIT = 100;
const STOCKS_READ_BATCH = 1000;
const MAX_429_WAITS = 10;
const DEFAULT_429_WAIT_SEC = 5;

interface Env {
  token: string;
  common: string;
  marketplace: string;
  content: string;
  warehouseName: string;
  stocksFile: string;
}

interface CardSize {
  chrtID: number;
  skus: string[];
}

interface Card {
  nmID: number;
  sizes: CardSize[];
}

interface CardsResponse {
  cards: Card[];
  cursor: { updatedAt?: string; nmID?: number; total: number };
}

interface Warehouse {
  id: number;
  name: string;
}

interface CallLog {
  method: string;
  url: string;
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

const readEnv = (): Env => {
  const token = process.env.WB_TOKEN;
  if (!token) throw new Error('WB_TOKEN is not set (.env)');
  return {
    token,
    common: process.env.WB_COMMON_URL ?? '',
    marketplace: process.env.WB_MARKETPLACE_URL ?? '',
    content: process.env.WB_CONTENT_URL ?? '',
    warehouseName: process.env.WB_WAREHOUSE_NAME ?? 'Основной склад',
    stocksFile: process.env.EXPLORE_CSV ?? 'stocks.csv',
  };
};

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const calls: CallLog[] = [];

const call = async <T>(env: Env, method: 'GET' | 'POST', url: string, body?: unknown): Promise<{ status: number; data: T }> => {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, {
      method,
      headers: { Authorization: env.token, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    const headers = Object.fromEntries(res.headers.entries());
    let data: unknown = text;
    try {
      data = JSON.parse(text);
    } catch {
      // non-JSON body is kept as text
    }
    calls.push({ method, url, status: res.status, headers, body: data });
    process.stdout.write(`${method} ${url} -> ${res.status} remaining=${headers['x-ratelimit-remaining'] ?? '-'}\n`);

    if (res.status === 429 && attempt < MAX_429_WAITS) {
      const retrySec = Number(headers['x-ratelimit-retry'] ?? headers['retry-after'] ?? DEFAULT_429_WAIT_SEC);
      process.stdout.write(`  429 headers: ${JSON.stringify(headers)}\n  waiting ${retrySec}s\n`);
      await sleep(Math.max(retrySec, 1) * 1000);
      continue;
    }
    return { status: res.status, data: data as T };
  }
};

const fetchAllCards = async (env: Env): Promise<Card[]> => {
  const cards: Card[] = [];
  let cursor: { limit: number; updatedAt?: string; nmID?: number } = { limit: CARDS_PAGE_LIMIT };
  for (;;) {
    const { status, data } = await call<CardsResponse>(env, 'POST', `${env.content}/content/v2/get/cards/list`, {
      settings: { cursor, filter: { withPhoto: -1 } },
    });
    if (status !== 200) throw new Error(`cards/list failed: ${status} ${JSON.stringify(data)}`);
    cards.push(...data.cards);
    if (data.cursor.total < CARDS_PAGE_LIMIT) return cards;
    cursor = { limit: CARDS_PAGE_LIMIT, updatedAt: data.cursor.updatedAt, nmID: data.cursor.nmID };
  }
};

const parseCsvBarcodes = async (path: string): Promise<Map<string, string>> => {
  const lines = (await readFile(path, 'utf8')).split(/\r?\n/).slice(1).filter(Boolean);
  const map = new Map<string, string>();
  for (const line of lines) {
    const [barcode = '', amount = ''] = line.split(';');
    map.set(barcode.trim(), amount.trim());
  }
  return map;
};

const chunk = <T>(arr: T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(arr.length / size) }, (_, i) => arr.slice(i * size, (i + 1) * size));

const main = async (): Promise<void> => {
  const env = readEnv();
  await mkdir(OUT_DIR, { recursive: true });

  await call(env, 'GET', `${env.common}/ping`);
  const { data: warehouses } = await call<Warehouse[]>(env, 'GET', `${env.marketplace}/api/v3/warehouses`);
  const matched = warehouses.filter((w) => w.name === env.warehouseName);
  if (matched.length !== 1) throw new Error(`Expected exactly one warehouse "${env.warehouseName}", got ${matched.length}`);
  const [warehouse] = matched;
  if (!warehouse) throw new Error('unreachable');

  const cards = await fetchAllCards(env);
  const barcodeToChrt = new Map<string, number>();
  const multiChrt: string[] = [];
  for (const card of cards) {
    for (const size of card.sizes) {
      for (const sku of size.skus) {
        if (barcodeToChrt.has(sku) && barcodeToChrt.get(sku) !== size.chrtID) multiChrt.push(sku);
        barcodeToChrt.set(sku, size.chrtID);
      }
    }
  }
  const multiSkuSizes = cards.flatMap((c) => c.sizes.map((s) => ({ nmID: c.nmID, ...s }))).filter((s) => s.skus.length !== 1);

  const csv = await parseCsvBarcodes(env.stocksFile);
  const csvOnly = [...csv.keys()].filter((b) => !barcodeToChrt.has(b));
  const wbOnly = [...barcodeToChrt.keys()].filter((b) => !csv.has(b));

  const chrtIds = [...new Set(barcodeToChrt.values())];
  const stocks: { chrtId: number; amount: number }[] = [];
  for (const part of chunk(chrtIds, STOCKS_READ_BATCH)) {
    const { status, data } = await call<{ stocks: { chrtId: number; amount: number }[] }>(
      env, 'POST', `${env.marketplace}/api/v3/stocks/${warehouse.id}`, { chrtIds: part },
    );
    if (status !== 200) throw new Error(`stocks read failed: ${status} ${JSON.stringify(data)}`);
    stocks.push(...data.stocks);
  }

  const summary = {
    warehouses,
    warehouse,
    cards: cards.length,
    sizes: cards.reduce((n, c) => n + c.sizes.length, 0),
    barcodesOnWb: barcodeToChrt.size,
    sizesWithSkuCountNotOne: multiSkuSizes.length,
    barcodesMappedToSeveralChrt: multiChrt,
    csvBarcodes: csv.size,
    csvMatched: csv.size - csvOnly.length,
    csvOnly,
    wbOnlyCount: wbOnly.length,
    stocksReturned: stocks.length,
    stocksPositive: stocks.filter((s) => s.amount > 0).length,
    stocksZero: stocks.filter((s) => s.amount === 0).length,
    stockEntriesForMultiSkuSizes: multiSkuSizes.map((size) => ({
      nmID: size.nmID,
      chrtID: size.chrtID,
      skus: size.skus.map((sku) => ({ sku, csv: csv.get(sku) ?? null })),
      wbStocks: stocks.filter((st) => st.chrtId === size.chrtID).map((st) => st.amount),
    })),
  };

  const redacted = calls.map((c) => ({ ...c, body: Array.isArray((c.body as CardsResponse)?.cards) ? '<cards omitted>' : c.body }));
  await writeFile(`${OUT_DIR}/summary.json`, JSON.stringify(summary, null, 2));
  await writeFile(`${OUT_DIR}/calls.json`, JSON.stringify(redacted, null, 2));
  await writeFile(`${OUT_DIR}/stocks-before.json`, JSON.stringify(stocks));
  process.stdout.write(`${JSON.stringify({ ...summary, warehouses: undefined, csvOnly: csvOnly.length, stockEntriesForMultiSkuSizes: summary.stockEntriesForMultiSkuSizes.slice(0, 8) }, null, 2)}\n`);
};

main().catch((err: unknown) => {
  process.stderr.write(`explore failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
