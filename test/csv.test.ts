import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CsvFormatError, parseStocksCsv, type RowErrorReason } from '../src/csv.ts';

const csv = (...lines: string[]): string => lines.join('\r\n');

const single = (content: string) => parseStocksCsv(content).byWarehouse.get('') ?? { items: new Map<string, number>(), rejectedBarcodes: new Set<string>() };

const reasonsOf = (content: string): Array<[number, RowErrorReason]> =>
  parseStocksCsv(content).errors.map((e) => [e.line, e.reason]);

describe('parseStocksCsv: real sample export', () => {
  const parsed = parseStocksCsv(readFileSync(new URL('../stocks.csv', import.meta.url), 'utf8'));
  const main = parsed.byWarehouse.get('') ?? { items: new Map<string, number>(), rejectedBarcodes: new Set<string>() };

  it('reads all data rows', () => {
    assert.equal(parsed.dataRows, 3038);
  });

  it('reports every broken line with its file line number', () => {
    assert.deepEqual(parsed.errors.map((e) => [e.line, e.raw, e.reason]), [
      [239, '2092841222343;-1', 'negative_amount'],
      [273, '2030012837019;88', 'conflicting_duplicate'],
      [815, '2013274341968;-3', 'negative_amount'],
      [1053, '2088553028090;12,5', 'fractional_amount'],
      [1221, '2015757181290;н/д', 'invalid_amount'],
      [2187, '2030012837019;48', 'conflicting_duplicate'],
      [2599, '2024070888366;', 'empty_amount'],
    ]);
  });

  it('collapses duplicates with equal amounts', () => {
    assert.deepEqual(parsed.duplicates, [
      { warehouse: '', barcode: '2012291497931', amount: 191, lines: [574, 1931] },
      { warehouse: '', barcode: '2045959654339', amount: 168, lines: [1446, 2286] },
    ]);
  });

  it('keeps only safe barcodes: 3035 unique minus 5 broken minus 1 conflicting', () => {
    assert.equal(main.items.size, 3029);
    assert.equal(main.items.get('2094246199510'), 39);
    assert.equal(main.items.get('2048683051283'), 0);
    for (const barcode of ['2092841222343', '2030012837019', '2024070888366']) {
      assert.equal(main.items.has(barcode), false);
      assert.equal(main.rejectedBarcodes.has(barcode), true);
    }
  });
});

describe('parseStocksCsv: format tolerance', () => {
  it('strips BOM and accepts LF line endings', () => {
    const main = single('﻿баркод;остаток\n2000000000001;5\n');
    assert.equal(main.items.get('2000000000001'), 5);
  });

  it('finds columns by name, not by position', () => {
    const main = single(csv('Остаток;Баркод', '7;2000000000001'));
    assert.equal(main.items.get('2000000000001'), 7);
  });

  it('supports comma delimiter and quoted fields', () => {
    const main = single(csv('"barcode","amount"', '"0000000000017","3"'));
    assert.equal(main.items.get('0000000000017'), 3, 'leading zeros are preserved');
  });

  it('ignores empty lines', () => {
    const parsed = parseStocksCsv(csv('баркод;остаток', '', '2000000000001;1', '  ', ''));
    assert.equal(parsed.dataRows, 1);
    assert.deepEqual(parsed.errors, []);
  });
});

describe('parseStocksCsv: broken rows', () => {
  it('classifies invalid values', () => {
    assert.deepEqual(reasonsOf(csv(
      'баркод;остаток',
      '2.09E+12;5',
      '2000000000002;1;extra',
      '2000000000003; ',
      '2000000000004;-0,5',
      '2000000000005;3.0',
      '2000000000006;abc',
      ';4',
    )), [
      [2, 'invalid_barcode'],
      [3, 'wrong_column_count'],
      [4, 'empty_amount'],
      [5, 'negative_amount'],
      [6, 'fractional_amount'],
      [7, 'invalid_amount'],
      [8, 'invalid_barcode'],
    ]);
  });

  it('rejects all lines of a barcode when one of them is invalid', () => {
    const parsed = parseStocksCsv(csv('баркод;остаток', '2000000000001;5', '2000000000001;н/д'));
    const main = single(csv('баркод;остаток', '2000000000001;5', '2000000000001;н/д'));
    assert.equal(main.items.size, 0);
    assert.deepEqual(parsed.errors.map((e) => [e.line, e.reason]), [
      [2, 'duplicate_of_invalid'],
      [3, 'invalid_amount'],
    ]);
  });
});

describe('parseStocksCsv: unusable file', () => {
  for (const [name, content] of [
    ['empty file', ''],
    ['no delimiter in header', 'баркод остаток\n1 2'],
    ['missing amount column', 'баркод;цена\n2000000000001;100'],
  ] as const) {
    it(`throws on ${name}`, () => {
      assert.throws(() => parseStocksCsv(content), CsvFormatError);
    });
  }
});

describe('parseStocksCsv: warehouse column', () => {
  const parsed = parseStocksCsv(csv(
    'баркод;склад;остаток',
    '2000000000001;Основной;5',
    '2000000000001;Люберцы;7',
    '2000000000002;Люберцы;н/д',
    '2000000000002;Основной;3',
    '2000000000003;;1',
  ));

  it('keeps the same barcode on different warehouses apart', () => {
    assert.equal(parsed.byWarehouse.get('Основной')?.items.get('2000000000001'), 5);
    assert.equal(parsed.byWarehouse.get('Люберцы')?.items.get('2000000000001'), 7);
  });

  it('rejects a broken line only on its own warehouse', () => {
    assert.equal(parsed.byWarehouse.get('Люберцы')?.rejectedBarcodes.has('2000000000002'), true);
    assert.equal(parsed.byWarehouse.get('Основной')?.items.get('2000000000002'), 3);
  });

  it('reports a line without a warehouse', () => {
    assert.deepEqual(parsed.errors.map((e) => [e.line, e.warehouse, e.reason]), [
      [4, 'Люберцы', 'invalid_amount'],
      [6, '', 'empty_warehouse'],
    ]);
  });
});
