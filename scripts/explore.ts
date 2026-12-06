// Read-only reconnaissance of the WB sandbox API (stage 1). Never writes stocks.
// Full request/response log: logs/explore.log. Summary and stock snapshot: docs/explore/.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { loadConfig } from '../src/config.ts';
import { parseStocksCsv } from '../src/csv.ts';
import { createFileLogger } from '../src/logger.ts';
import { createCatalogApi, resolveWarehouse } from '../src/wb/catalog.ts';
import { createHttpClient } from '../src/wb/http.ts';
import { createStocksApi } from '../src/wb/stocks.ts';

const OUT_DIR = 'docs/explore';
// Exploration compares the API with the sample export from the task, not the exchange folder
const SAMPLE_CSV = process.env.EXPLORE_CSV ?? 'stocks.csv';

const main = async (): Promise<void> => {
  const config = loadConfig();
  const logger = createFileLogger('logs/explore.log', { maxBytes: config.logMaxBytes, maxFiles: config.logMaxFiles });
  const http = createHttpClient({ ...config.wb, logger, maxRetries: config.maxRetries, logFullRequestBody: false });
  const catalog = createCatalogApi(http, { common: config.wb.commonUrl, marketplace: config.wb.marketplaceUrl, content: config.wb.contentUrl });

  await catalog.ping();
  const warehouses = await catalog.getWarehouses();
  const warehouse = resolveWarehouse(warehouses, config.wb.warehouseName, config.wb.warehouseId);
  const sizes = await catalog.getSizeIndex();
  // dryRun is forced: this script must never write
  const stocksApi = createStocksApi({ http, logger, marketplaceUrl: config.wb.marketplaceUrl, warehouse, batchSize: config.batchSize, dryRun: true });
  const stocks = await stocksApi.read(warehouse.id, [...sizes.barcodesByChrtId.keys()]);

  const parsedCsv = parseStocksCsv(await readFile(SAMPLE_CSV, 'utf8'));
  // Exploration compares barcodes only, warehouses are merged
  const csv = { items: new Map([...parsedCsv.byWarehouse.values()].flatMap((w) => [...w.items])), rejectedBarcodes: new Set([...parsedCsv.byWarehouse.values()].flatMap((w) => [...w.rejectedBarcodes])) };
  const csvBarcodes = new Set([...csv.items.keys(), ...csv.rejectedBarcodes]);
  const csvOnly = [...csvBarcodes].filter((b) => !sizes.chrtIdByBarcode.has(b));
  const wbOnly = [...sizes.chrtIdByBarcode.keys()].filter((b) => !csvBarcodes.has(b));
  const multiBarcodeSizes = [...sizes.barcodesByChrtId].filter(([, skus]) => skus.length > 1);
  const amounts = [...stocks.values()];

  const summary = {
    warehouses,
    warehouse,
    sizes: sizes.barcodesByChrtId.size,
    barcodesOnWb: sizes.chrtIdByBarcode.size,
    csvBarcodes: csvBarcodes.size,
    csvMatched: csvBarcodes.size - csvOnly.length,
    csvOnly,
    wbOnly,
    stocksPositive: amounts.filter((a) => a > 0).length,
    stocksZero: amounts.filter((a) => a === 0).length,
    multiBarcodeSizes: multiBarcodeSizes.map(([chrtId, skus]) => ({
      chrtId,
      wbAmount: stocks.get(chrtId) ?? null,
      skus: skus.map((sku) => ({ sku, csv: csv.items.get(sku) ?? null })),
    })),
  };

  await mkdir(OUT_DIR, { recursive: true });
  await writeFile(`${OUT_DIR}/summary.json`, JSON.stringify(summary, null, 2));
  await writeFile(`${OUT_DIR}/stocks-before.json`, JSON.stringify([...stocks].map(([chrtId, amount]) => ({ chrtId, amount }))));
  const { warehouses: _w, csvOnly: _c, wbOnly: _o, multiBarcodeSizes: _m, ...short } = summary;
  process.stdout.write(`${JSON.stringify({ ...short, csvOnly: csvOnly.length, wbOnly: wbOnly.length, multiBarcodeSizes: multiBarcodeSizes.length }, null, 2)}\n`);
};

main().catch((err: unknown) => {
  process.stderr.write(`explore failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
