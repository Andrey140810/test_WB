import { isObject } from '../guards.ts';
import type { Logger } from '../logger.ts';
import { WbUnavailableError, type HttpClient } from './http.ts';
import { WbResponseError, type Warehouse } from './catalog.ts';

export interface StockItem {
  chrtId: number;
  amount: number;
}

export interface RejectedStock extends StockItem {
  code: string;
  message: string;
}

/**
 * - applied: WB answered 204;
 * - partially_applied: 409, WB applied everything except `rejected`;
 * - failed: nothing is known to be applied (400/404/…, or WB unavailable after retries);
 * - dry_run: nothing was sent.
 */
export type BatchStatus = 'applied' | 'partially_applied' | 'failed' | 'dry_run';

export interface BatchResult {
  items: StockItem[];
  status: BatchStatus;
  rejected: RejectedStock[];
  error: string | null;
}

/** A request targeted a warehouse other than ours. Thrown before anything is sent. */
export class WarehouseGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WarehouseGuardError';
  }
}

export interface StocksApiOptions {
  http: HttpClient;
  logger: Logger;
  marketplaceUrl: string;
  /** The only warehouse this API may read or write. */
  warehouse: Warehouse;
  batchSize: number;
  dryRun: boolean;
}

export interface StocksApi {
  read(warehouseId: number, chrtIds: number[]): Promise<Map<number, number>>;
  /** Sends batches strictly one after another; one failed batch does not stop the rest. */
  update(warehouseId: number, items: StockItem[]): Promise<BatchResult[]>;
}

const isStockItem = (value: unknown): value is StockItem =>
  isObject(value) && typeof value.chrtId === 'number' && typeof value.amount === 'number';

const isStocksResponse = (value: unknown): value is { stocks: StockItem[] } =>
  isObject(value) && Array.isArray(value.stocks) && value.stocks.every(isStockItem);

/** 409 body: [{ code, message, data: [{ sku, chrtId, amount }] }] */
const parseConflict = (data: unknown): RejectedStock[] | null => {
  if (!Array.isArray(data)) return null;
  const rejected: RejectedStock[] = [];
  for (const group of data) {
    if (!isObject(group) || !Array.isArray(group.data) || !group.data.every(isStockItem)) return null;
    const code = typeof group.code === 'string' ? group.code : 'Unknown';
    const message = typeof group.message === 'string' ? group.message : '';
    rejected.push(...group.data.map((item) => ({ chrtId: item.chrtId, amount: item.amount, code, message })));
  }
  return rejected.length > 0 ? rejected : null;
};

const chunk = <T>(items: T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));

export const createStocksApi = (options: StocksApiOptions): StocksApi => {
  const { http, logger, marketplaceUrl, warehouse, batchSize, dryRun } = options;

  const urlFor = (warehouseId: number): string => {
    if (warehouseId !== warehouse.id) {
      throw new WarehouseGuardError(`Refusing to touch warehouse ${warehouseId}: only "${warehouse.name}" (${warehouse.id}) is allowed`);
    }
    return `${marketplaceUrl}/api/v3/stocks/${warehouseId}`;
  };

  const sendBatch = async (url: string, items: StockItem[]): Promise<BatchResult> => {
    const result = (status: BatchStatus, rejected: RejectedStock[] = [], error: string | null = null): BatchResult =>
      ({ items, status, rejected, error });

    let response;
    try {
      response = await http.request('PUT', url, { stocks: items });
    } catch (err) {
      if (err instanceof WbUnavailableError) return result('failed', [], err.message);
      throw err;
    }

    if (response.status === 204) return result('applied');
    if (response.status === 409) {
      const rejected = parseConflict(response.data);
      // Unparseable 409: we cannot tell what was applied, so the batch counts as failed
      return rejected
        ? result('partially_applied', rejected)
        : result('failed', [], `HTTP 409 ${JSON.stringify(response.data)}`);
    }
    return result('failed', [], `HTTP ${response.status} ${JSON.stringify(response.data)}`);
  };

  return {
    async read(warehouseId, chrtIds) {
      const url = urlFor(warehouseId);
      const stocks = new Map<number, number>();
      for (const part of chunk(chrtIds, batchSize)) {
        const response = await http.request('POST', url, { chrtIds: part });
        if (response.status !== 200 || !isStocksResponse(response.data)) {
          throw new WbResponseError(`stocks read: HTTP ${response.status} ${JSON.stringify(response.data)}`);
        }
        // WB returns a size once per barcode; amounts are equal, so duplicates collapse
        for (const item of response.data.stocks) stocks.set(item.chrtId, item.amount);
      }
      return stocks;
    },

    async update(warehouseId, items) {
      const url = urlFor(warehouseId);
      const batches = chunk(items, batchSize);
      if (dryRun) {
        logger.info('wb.stocks.dry_run', { warehouseId, items: items.length, batches: batches.length, preview: items.slice(0, 5) });
        return batches.map((part) => ({ items: part, status: 'dry_run', rejected: [], error: null }));
      }
      const results: BatchResult[] = [];
      for (const part of batches) results.push(await sendBatch(url, part));
      return results;
    },
  };
};
