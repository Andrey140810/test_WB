import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createCatalogApi, resolveWarehouse, WarehouseResolveError, WbResponseError } from '../src/wb/catalog.ts';
import { createTestHttp } from './helpers.ts';

const URLS = { common: 'https://common.test', marketplace: 'https://marketplace.test', content: 'https://content.test' };

const WAREHOUSES = [
  { id: 517449, name: 'Склад Люберцы' },
  { id: 843941, name: 'Основной склад' },
];

describe('resolveWarehouse', () => {
  it('finds our warehouse by exact name', () => {
    assert.equal(resolveWarehouse(WAREHOUSES, 'Основной склад', null).id, 843941);
  });

  it('accepts a matching explicit id', () => {
    assert.equal(resolveWarehouse(WAREHOUSES, 'Основной склад', 843941).id, 843941);
  });

  it('fails instead of picking another warehouse', () => {
    assert.throws(() => resolveWarehouse(WAREHOUSES, 'Нет такого', null), WarehouseResolveError);
  });

  it('fails when the explicit id points to a different warehouse', () => {
    assert.throws(() => resolveWarehouse(WAREHOUSES, 'Основной склад', 517449), /WB_WAREHOUSE_ID=517449/);
  });

  it('fails on ambiguous names', () => {
    const twins = [...WAREHOUSES, { id: 1, name: 'Основной склад' }];
    assert.throws(() => resolveWarehouse(twins, 'Основной склад', null), /Several warehouses/);
  });
});

describe('catalog: size index', () => {
  const card = (...sizes: Array<[number, string[]]>) => ({ sizes: sizes.map(([chrtID, skus]) => ({ chrtID, skus })) });

  it('walks all pages with the cursor and indexes sizes with several barcodes', async () => {
    const fullPage = { cards: Array.from({ length: 100 }, (_, i) => card([i + 1, [`b${i + 1}`]])), cursor: { updatedAt: 'T1', nmID: 7, total: 100 } };
    const lastPage = { cards: [card([500, ['x1', 'x2']])], cursor: { updatedAt: 'T2', nmID: 8, total: 1 } };
    const { http, fetch } = createTestHttp([{ status: 200, body: fullPage }, { status: 200, body: lastPage }]);

    const index = await createCatalogApi(http, URLS).getSizeIndex();

    assert.equal(index.chrtIdByBarcode.size, 102);
    assert.equal(index.chrtIdByBarcode.get('x2'), 500);
    assert.deepEqual(index.barcodesByChrtId.get(500), ['x1', 'x2']);
    assert.deepEqual(fetch.requests[1]?.body, {
      settings: { cursor: { limit: 100, updatedAt: 'T1', nmID: 7 }, filter: { withPhoto: -1 } },
    });
  });

  it('rejects a barcode that belongs to two sizes', async () => {
    const page = { cards: [card([1, ['same']]), card([2, ['same']])], cursor: { total: 2 } };
    const { http } = createTestHttp([{ status: 200, body: page }]);
    await assert.rejects(createCatalogApi(http, URLS).getSizeIndex(), WbResponseError);
  });

  it('rejects an unexpected response shape', async () => {
    const { http } = createTestHttp([{ status: 200, body: { cards: [{ sizes: [{ chrtID: '1' }] }] } }]);
    await assert.rejects(createCatalogApi(http, URLS).getSizeIndex(), /unexpected response shape/);
  });
});
