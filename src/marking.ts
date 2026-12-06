import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { isObject } from './guards.ts';

const GS = '\u001D';
const GTIN_LENGTH = 14;
/** Chestny ZNAK code: 01 + GTIN(14) + 21 + serial, then GS-separated tails (93 crypto tail, …). */
const CODE_PATTERN = /^01(\d{14})21[^\u001D]+(\u001D.+)?$/;

export interface MarkingCode {
  code: string;
  gtin: string;
}

export interface CodeFileProblem {
  line: number;
  reason: string;
}

export interface MarkedOrder {
  id: number;
  article: string;
  skus: string[];
  warehouseId: number;
}

export interface Assignment {
  orderId: number;
  code: string;
  supplyId: string | null;
  /** The order is in the supply. */
  inSupply: boolean;
  /** WB accepted the code for the order. */
  codeAttached: boolean;
}

export interface MarkingState {
  supplyId: string | null;
  assignments: Assignment[];
  /** Orders put into the supply without a code (owner prints the code himself). */
  withoutCode?: number[];
}

/** One code per line. GS separators stay inside the code: a line is split only on CR/LF. */
export const parseMarkingCodes = (content: string): { codes: MarkingCode[]; problems: CodeFileProblem[] } => {
  const codes: MarkingCode[] = [];
  const problems: CodeFileProblem[] = [];
  const seen = new Set<string>();
  content.replace(/^﻿/, '').split(/\r?\n/).forEach((raw, i) => {
    const code = raw.trim();
    if (code === '') return;
    const match = CODE_PATTERN.exec(code);
    if (!match?.[1]) problems.push({ line: i + 1, reason: 'not a Chestny ZNAK code (01 + GTIN + 21 + serial)' });
    else if (seen.has(code)) problems.push({ line: i + 1, reason: 'duplicate code' });
    else {
      seen.add(code);
      codes.push({ code, gtin: match[1] });
    }
  });
  return { codes, problems };
};

/** EAN-13 barcode → GTIN-14 (leading zero). */
export const gtinOfBarcode = (barcode: string): string => barcode.padStart(GTIN_LENGTH, '0');

export interface MarkingPlan {
  matched: Array<{ order: MarkedOrder; code: MarkingCode }>;
  /** Marked orders without a fitting free code: not touched, a human decides. */
  withoutCode: MarkedOrder[];
  unusedCodes: MarkingCode[];
}

/**
 * Each code goes to at most one order and only to an order whose barcode has the same GTIN.
 * A code is never "spent" on a product it does not belong to.
 */
export const planMarking = (orders: MarkedOrder[], codes: MarkingCode[], usedCodes: ReadonlySet<string>): MarkingPlan => {
  const free = codes.filter((c) => !usedCodes.has(c.code));
  const matched: MarkingPlan['matched'] = [];
  const withoutCode: MarkedOrder[] = [];
  for (const order of [...orders].sort((a, b) => a.id - b.id)) {
    const gtins = new Set(order.skus.map(gtinOfBarcode));
    const index = free.findIndex((c) => gtins.has(c.gtin));
    const code = index === -1 ? undefined : free.splice(index, 1)[0];
    if (code) matched.push({ order, code });
    else withoutCode.push(order);
  }
  return { matched, withoutCode, unusedCodes: free };
};

export const describeCode = (code: string): string => code.replace(new RegExp(GS, 'g'), '<GS>');

const isState = (value: unknown): value is MarkingState =>
  isObject(value) && (value.supplyId === null || typeof value.supplyId === 'string') && Array.isArray(value.assignments);

export const loadMarkingState = async (path: string): Promise<MarkingState> => {
  try {
    const data: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (isState(data)) return data;
  } catch {
    // no state yet
  }
  return { supplyId: null, assignments: [] };
};

export const saveMarkingState = async (path: string, state: MarkingState): Promise<void> => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(`${path}.tmp`, JSON.stringify(state, null, 2));
  await rename(`${path}.tmp`, path);
};
