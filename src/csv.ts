const BOM = '﻿';
const SUPPORTED_DELIMITERS = [';', ',', '\t'] as const;
const BARCODE_HEADERS = ['баркод', 'штрихкод', 'barcode', 'sku'];
const AMOUNT_HEADERS = ['остаток', 'количество', 'amount', 'stock', 'quantity', 'qty'];
const WAREHOUSE_HEADERS = ['склад', 'warehouse'];
/** Label used when the file has no warehouse column (single-warehouse export). */
export const DEFAULT_WAREHOUSE_LABEL = '';

export type RowErrorReason =
  | 'wrong_column_count'
  | 'empty_warehouse'
  | 'invalid_barcode'
  | 'empty_amount'
  | 'negative_amount'
  | 'fractional_amount'
  | 'invalid_amount'
  | 'conflicting_duplicate'
  | 'duplicate_of_invalid';

export interface RowError {
  /** 1-based line number in the file, header is line 1. */
  line: number;
  raw: string;
  /** Null when the barcode itself could not be read. */
  barcode: string | null;
  /** Warehouse label from the file; DEFAULT_WAREHOUSE_LABEL when the file has no warehouse column. */
  warehouse: string;
  reason: RowErrorReason;
}

export interface CollapsedDuplicate {
  warehouse: string;
  barcode: string;
  amount: number;
  lines: number[];
}

export interface WarehouseStocks {
  /** Barcode → amount, only for barcodes that are safe to send. */
  items: Map<string, number>;
  /** Barcodes that must not be touched on WB because some of their lines are invalid or conflicting. */
  rejectedBarcodes: Set<string>;
}

export interface ParsedStocks {
  /** Warehouse label from the file → its stocks. Duplicates and conflicts are judged per warehouse. */
  byWarehouse: Map<string, WarehouseStocks>;
  errors: RowError[];
  /** Same barcode with the same amount on several lines: sent once, reported as a warning. */
  duplicates: CollapsedDuplicate[];
  dataRows: number;
}

/** The file as a whole is unusable: nothing from it may be sent. */
export class CsvFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CsvFormatError';
  }
}

interface ValidRow {
  line: number;
  warehouse: string;
  barcode: string;
  amount: number;
}

type RowParse = { ok: true; row: ValidRow } | { ok: false; error: RowError };

const unquote = (value: string): string => value.trim().replace(/^"(.*)"$/, '$1').trim();

const detectDelimiter = (header: string): string => {
  const delimiter = SUPPORTED_DELIMITERS.find((d) => header.includes(d));
  if (!delimiter) throw new CsvFormatError(`Cannot detect delimiter in header "${header}"`);
  return delimiter;
};

const findColumn = (columns: string[], names: string[], label: string): number => {
  const index = columns.findIndex((c) => names.includes(c.toLowerCase()));
  if (index === -1) throw new CsvFormatError(`Column "${label}" not found in header: ${columns.join(', ')}`);
  return index;
};

const amountError = (value: string): RowErrorReason | null => {
  if (value === '') return 'empty_amount';
  if (/^-\d+([.,]\d+)?$/.test(value)) return 'negative_amount';
  if (/^\d+[.,]\d+$/.test(value)) return 'fractional_amount';
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) return 'invalid_amount';
  return null;
};

interface Columns {
  barcode: number;
  amount: number;
  warehouse: number | null;
  count: number;
}

const parseRow = (raw: string, line: number, delimiter: string, cols: Columns): RowParse => {
  const fields = raw.split(delimiter).map(unquote);
  const barcodeField = fields[cols.barcode] ?? '';
  const barcode = /^\d+$/.test(barcodeField) ? barcodeField : null;
  const warehouse = cols.warehouse === null ? DEFAULT_WAREHOUSE_LABEL : (fields[cols.warehouse] ?? '');
  const fail = (reason: RowErrorReason): RowParse => ({ ok: false, error: { line, raw, barcode, warehouse, reason } });

  if (fields.length !== cols.count) return fail('wrong_column_count');
  if (cols.warehouse !== null && warehouse === '') return fail('empty_warehouse');
  if (barcode === null) return fail('invalid_barcode');
  const amountField = fields[cols.amount] ?? '';
  const reason = amountError(amountField);
  if (reason) return fail(reason);
  return { ok: true, row: { line, warehouse, barcode, amount: Number(amountField) } };
};

const keyOf = (warehouse: string, barcode: string): string => `${warehouse}\u0000${barcode}`;

const groupByKey = (rows: ValidRow[]): Map<string, ValidRow[]> => {
  const groups = new Map<string, ValidRow[]>();
  for (const row of rows) {
    const key = keyOf(row.warehouse, row.barcode);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return groups;
};

/**
 * Parses the warehouse export. Never guesses: a barcode with any invalid or conflicting line
 * is excluded entirely, so its stock on WB stays untouched.
 */
export const parseStocksCsv = (content: string): ParsedStocks => {
  const lines = content.replace(new RegExp(`^${BOM}`), '').split(/\r?\n/);
  const header = lines[0]?.trim() ?? '';
  if (header === '') throw new CsvFormatError('File is empty or has no header');

  const delimiter = detectDelimiter(header);
  const columns = header.split(delimiter).map(unquote);
  const warehouseIndex = columns.findIndex((c) => WAREHOUSE_HEADERS.includes(c.toLowerCase()));
  const cols: Columns = {
    barcode: findColumn(columns, BARCODE_HEADERS, 'баркод'),
    amount: findColumn(columns, AMOUNT_HEADERS, 'остаток'),
    warehouse: warehouseIndex === -1 ? null : warehouseIndex,
    count: columns.length,
  };

  const errors: RowError[] = [];
  const validRows: ValidRow[] = [];
  let dataRows = 0;
  lines.slice(1).forEach((raw, index) => {
    if (raw.trim() === '') return;
    dataRows++;
    const parsed = parseRow(raw, index + 2, delimiter, cols);
    if (parsed.ok) validRows.push(parsed.row);
    else errors.push(parsed.error);
  });

  const byWarehouse = new Map<string, WarehouseStocks>();
  const stocksOf = (warehouse: string): WarehouseStocks => {
    let stocks = byWarehouse.get(warehouse);
    if (!stocks) {
      stocks = { items: new Map(), rejectedBarcodes: new Set() };
      byWarehouse.set(warehouse, stocks);
    }
    return stocks;
  };
  // A row with an empty warehouse cannot be attributed to any warehouse, so it rejects nothing else
  for (const e of errors) {
    if (e.barcode !== null && (cols.warehouse === null || e.warehouse !== '')) stocksOf(e.warehouse).rejectedBarcodes.add(e.barcode);
  }

  const duplicates: CollapsedDuplicate[] = [];
  const rawByLine = new Map(lines.map((raw, i) => [i + 1, raw]));
  const rejectRows = (rows: ValidRow[], reason: RowErrorReason): void => {
    for (const row of rows) errors.push({ line: row.line, raw: rawByLine.get(row.line) ?? '', barcode: row.barcode, warehouse: row.warehouse, reason });
  };

  for (const rows of groupByKey(validRows).values()) {
    const [first] = rows;
    if (!first) continue;
    const stocks = stocksOf(first.warehouse);
    if (stocks.rejectedBarcodes.has(first.barcode)) {
      rejectRows(rows, 'duplicate_of_invalid');
    } else if (rows.some((r) => r.amount !== first.amount)) {
      stocks.rejectedBarcodes.add(first.barcode);
      rejectRows(rows, 'conflicting_duplicate');
    } else {
      stocks.items.set(first.barcode, first.amount);
      if (rows.length > 1) duplicates.push({ warehouse: first.warehouse, barcode: first.barcode, amount: first.amount, lines: rows.map((r) => r.line) });
    }
  }

  errors.sort((a, b) => a.line - b.line);
  return { byWarehouse, errors, duplicates, dataRows };
};
