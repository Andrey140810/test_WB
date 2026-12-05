const BOM = '﻿';
const SUPPORTED_DELIMITERS = [';', ',', '\t'] as const;
const BARCODE_HEADERS = ['баркод', 'штрихкод', 'barcode', 'sku'];
const AMOUNT_HEADERS = ['остаток', 'количество', 'amount', 'stock', 'quantity', 'qty'];

export type RowErrorReason =
  | 'wrong_column_count'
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
  reason: RowErrorReason;
}

export interface CollapsedDuplicate {
  barcode: string;
  amount: number;
  lines: number[];
}

export interface ParsedStocks {
  /** Barcode → amount, only for barcodes that are safe to send. */
  items: Map<string, number>;
  errors: RowError[];
  /** Same barcode with the same amount on several lines: sent once, reported as a warning. */
  duplicates: CollapsedDuplicate[];
  /** Barcodes that must not be touched on WB because some of their lines are invalid or conflicting. */
  rejectedBarcodes: Set<string>;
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

const parseRow = (raw: string, line: number, delimiter: string, barcodeCol: number, amountCol: number, columnCount: number): RowParse => {
  const fields = raw.split(delimiter).map(unquote);
  const barcodeField = fields[barcodeCol] ?? '';
  const barcode = /^\d+$/.test(barcodeField) ? barcodeField : null;
  const fail = (reason: RowErrorReason): RowParse => ({ ok: false, error: { line, raw, barcode, reason } });

  if (fields.length !== columnCount) return fail('wrong_column_count');
  if (barcode === null) return fail('invalid_barcode');
  const amountField = fields[amountCol] ?? '';
  const reason = amountError(amountField);
  if (reason) return fail(reason);
  return { ok: true, row: { line, barcode, amount: Number(amountField) } };
};

const groupByBarcode = (rows: ValidRow[]): Map<string, ValidRow[]> => {
  const groups = new Map<string, ValidRow[]>();
  for (const row of rows) {
    const group = groups.get(row.barcode);
    if (group) group.push(row);
    else groups.set(row.barcode, [row]);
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
  const barcodeCol = findColumn(columns, BARCODE_HEADERS, 'баркод');
  const amountCol = findColumn(columns, AMOUNT_HEADERS, 'остаток');

  const errors: RowError[] = [];
  const validRows: ValidRow[] = [];
  let dataRows = 0;
  lines.slice(1).forEach((raw, index) => {
    if (raw.trim() === '') return;
    dataRows++;
    const parsed = parseRow(raw, index + 2, delimiter, barcodeCol, amountCol, columns.length);
    if (parsed.ok) validRows.push(parsed.row);
    else errors.push(parsed.error);
  });

  const rejectedBarcodes = new Set(errors.flatMap((e) => (e.barcode === null ? [] : [e.barcode])));
  const items = new Map<string, number>();
  const duplicates: CollapsedDuplicate[] = [];
  const rawByLine = new Map(lines.map((raw, i) => [i + 1, raw]));
  const rejectRows = (rows: ValidRow[], reason: RowErrorReason): void => {
    for (const row of rows) errors.push({ line: row.line, raw: rawByLine.get(row.line) ?? '', barcode: row.barcode, reason });
  };

  for (const [barcode, rows] of groupByBarcode(validRows)) {
    const [first] = rows;
    if (!first) continue;
    if (rejectedBarcodes.has(barcode)) {
      rejectRows(rows, 'duplicate_of_invalid');
    } else if (rows.some((r) => r.amount !== first.amount)) {
      rejectedBarcodes.add(barcode);
      rejectRows(rows, 'conflicting_duplicate');
    } else {
      items.set(barcode, first.amount);
      if (rows.length > 1) duplicates.push({ barcode, amount: first.amount, lines: rows.map((r) => r.line) });
    }
  }

  errors.sort((a, b) => a.line - b.line);
  return { items, errors, duplicates, rejectedBarcodes, dataRows };
};
