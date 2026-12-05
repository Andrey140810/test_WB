import { isObject } from '../guards.ts';
import type { HttpClient, HttpResponse } from './http.ts';

const CARDS_PAGE_LIMIT = 100;

export interface Warehouse {
  id: number;
  name: string;
}

/** Stocks on WB are keyed by size (chrtId); one size may have several barcodes. */
export interface SizeIndex {
  chrtIdByBarcode: Map<string, number>;
  barcodesByChrtId: Map<number, string[]>;
}

export class WbResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WbResponseError';
  }
}

export class WarehouseResolveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WarehouseResolveError';
  }
}

interface CardSize {
  chrtID: number;
  skus: string[];
}

interface CardsPage {
  cards: Array<{ sizes: CardSize[] }>;
  cursor: { updatedAt?: string; nmID?: number; total: number };
}

const isWarehouseList = (value: unknown): value is Warehouse[] =>
  Array.isArray(value) && value.every((w) => isObject(w) && typeof w.id === 'number' && typeof w.name === 'string');

const isCardSize = (value: unknown): value is CardSize =>
  isObject(value) && typeof value.chrtID === 'number' && Array.isArray(value.skus) && value.skus.every((s) => typeof s === 'string');

const isCardsPage = (value: unknown): value is CardsPage =>
  isObject(value)
  && Array.isArray(value.cards)
  && value.cards.every((c) => isObject(c) && Array.isArray(c.sizes) && c.sizes.every(isCardSize))
  && isObject(value.cursor)
  && typeof value.cursor.total === 'number';

const expectOk = (response: HttpResponse, what: string): unknown => {
  if (response.status !== 200) throw new WbResponseError(`${what}: HTTP ${response.status} ${JSON.stringify(response.data)}`);
  return response.data;
};

export interface CatalogApi {
  ping(): Promise<void>;
  getWarehouses(): Promise<Warehouse[]>;
  getSizeIndex(): Promise<SizeIndex>;
}

export const createCatalogApi = (http: HttpClient, urls: { common: string; marketplace: string; content: string }): CatalogApi => ({
  async ping() {
    expectOk(await http.request('GET', `${urls.common}/ping`), 'ping');
  },

  async getWarehouses() {
    const data = expectOk(await http.request('GET', `${urls.marketplace}/api/v3/warehouses`), 'warehouses');
    if (!isWarehouseList(data)) throw new WbResponseError('warehouses: unexpected response shape');
    return data;
  },

  async getSizeIndex() {
    const index: SizeIndex = { chrtIdByBarcode: new Map(), barcodesByChrtId: new Map() };
    let cursor: Record<string, unknown> = { limit: CARDS_PAGE_LIMIT };
    for (;;) {
      const response = await http.request('POST', `${urls.content}/content/v2/get/cards/list`, {
        settings: { cursor, filter: { withPhoto: -1 } },
      });
      const page = expectOk(response, 'cards/list');
      if (!isCardsPage(page)) throw new WbResponseError('cards/list: unexpected response shape');

      for (const size of page.cards.flatMap((c) => c.sizes)) {
        index.barcodesByChrtId.set(size.chrtID, size.skus);
        for (const sku of size.skus) {
          const known = index.chrtIdByBarcode.get(sku);
          if (known !== undefined && known !== size.chrtID) {
            throw new WbResponseError(`barcode ${sku} belongs to two sizes (${known}, ${size.chrtID})`);
          }
          index.chrtIdByBarcode.set(sku, size.chrtID);
        }
      }
      if (page.cursor.total < CARDS_PAGE_LIMIT) return index;
      cursor = { limit: CARDS_PAGE_LIMIT, updatedAt: page.cursor.updatedAt, nmID: page.cursor.nmID };
    }
  },
});

/**
 * Picks our warehouse strictly by name. Never falls back to "the first one":
 * the other warehouse belongs to another project.
 */
export const resolveWarehouse = (warehouses: Warehouse[], name: string, expectedId: number | null): Warehouse => {
  const matches = warehouses.filter((w) => w.name === name);
  const [match] = matches;
  if (!match) {
    throw new WarehouseResolveError(`Warehouse "${name}" not found. Available: ${warehouses.map((w) => `"${w.name}" (${w.id})`).join(', ')}`);
  }
  if (matches.length > 1) {
    throw new WarehouseResolveError(`Several warehouses named "${name}": ${matches.map((w) => w.id).join(', ')}. Set the exact name.`);
  }
  if (expectedId !== null && match.id !== expectedId) {
    throw new WarehouseResolveError(`Warehouse "${name}" has id ${match.id}, but WB_WAREHOUSE_ID=${expectedId}`);
  }
  return match;
};
