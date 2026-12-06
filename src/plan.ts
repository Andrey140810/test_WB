import type { WarehouseStocks } from './csv.ts';
import type { SizeIndex } from './wb/catalog.ts';
import type { BatchResult, StockItem } from './wb/stocks.ts';

export type ItemProblemReason =
  | 'not_on_wb'
  | 'unknown_warehouse'
  | 'size_has_invalid_line'
  | 'size_incomplete'
  | 'rejected_by_wb'
  | 'batch_failed'
  | 'not_applied';

export interface ItemProblem {
  /** WB warehouse name (or the unknown label from the file). */
  warehouse?: string;
  barcodes: string[];
  chrtId: number | null;
  reason: ItemProblemReason;
  detail: string | null;
}

export interface PlannedStock extends StockItem {
  barcodes: string[];
}

export interface StockPlan {
  stocks: PlannedStock[];
  problems: ItemProblem[];
}

export interface ZeroingGuard {
  /** 0 disables the guard. */
  maxPercent: number;
  /** Small numbers of zeroed items never trigger the guard. */
  minCount: number;
}

/**
 * Turns per-barcode file rows into per-size WB stocks.
 * Several barcodes of one size are summed (owner's decision); a size is skipped
 * when any of its barcodes is invalid or missing in the file, because the sum would be a guess.
 */
export const buildStockPlan = (parsed: WarehouseStocks, index: SizeIndex): StockPlan => {
  const problems: ItemProblem[] = [];
  const touchedSizes = new Set<number>();

  for (const barcode of parsed.items.keys()) {
    const chrtId = index.chrtIdByBarcode.get(barcode);
    if (chrtId === undefined) problems.push({ barcodes: [barcode], chrtId: null, reason: 'not_on_wb', detail: null });
    else touchedSizes.add(chrtId);
  }

  const stocks: PlannedStock[] = [];
  for (const chrtId of touchedSizes) {
    const barcodes = index.barcodesByChrtId.get(chrtId) ?? [];
    const present = barcodes.filter((b) => parsed.items.has(b));
    const invalid = barcodes.filter((b) => parsed.rejectedBarcodes.has(b));
    const missing = barcodes.filter((b) => !parsed.items.has(b) && !parsed.rejectedBarcodes.has(b));

    if (invalid.length > 0) {
      problems.push({ barcodes: present, chrtId, reason: 'size_has_invalid_line', detail: invalid.join(', ') });
    } else if (missing.length > 0) {
      problems.push({ barcodes: present, chrtId, reason: 'size_incomplete', detail: missing.join(', ') });
    } else {
      const amount = present.reduce((sum, b) => sum + (parsed.items.get(b) ?? 0), 0);
      stocks.push({ chrtId, amount, barcodes: present });
    }
  }
  return { stocks, problems };
};

export const splitByCurrent = (
  stocks: PlannedStock[],
  current: Map<number, number>,
): { toSend: PlannedStock[]; alreadyActual: PlannedStock[] } => ({
  toSend: stocks.filter((s) => current.get(s.chrtId) !== s.amount),
  alreadyActual: stocks.filter((s) => current.get(s.chrtId) === s.amount),
});

/** Protects against a broken export wiping out stocks: too many positive → 0 needs a human. */
export const checkZeroing = (
  toSend: PlannedStock[],
  current: Map<number, number>,
  plannedCount: number,
  guard: ZeroingGuard,
): { suspicious: boolean; zeroed: number; positiveNow: number } => {
  const zeroed = toSend.filter((s) => s.amount === 0 && (current.get(s.chrtId) ?? 0) > 0).length;
  const positiveNow = [...current.values()].filter((a) => a > 0).length;
  const base = Math.max(positiveNow, 1);
  const suspicious = guard.maxPercent > 0
    && plannedCount > 0
    && zeroed > guard.minCount
    && (zeroed / base) * 100 > guard.maxPercent;
  return { suspicious, zeroed, positiveNow };
};

export interface SendOutcome {
  /** Items WB accepted (204, or 409 minus the rejected ones). */
  accepted: PlannedStock[];
  problems: ItemProblem[];
}

export const collectBatchResults = (results: BatchResult[], planned: Map<number, PlannedStock>): SendOutcome => {
  const accepted: PlannedStock[] = [];
  const problems: ItemProblem[] = [];
  const barcodesOf = (chrtId: number): string[] => planned.get(chrtId)?.barcodes ?? [];

  for (const batch of results) {
    if (batch.status === 'failed') {
      problems.push(...batch.items.map((i) => ({ barcodes: barcodesOf(i.chrtId), chrtId: i.chrtId, reason: 'batch_failed' as const, detail: batch.error })));
      continue;
    }
    const rejected = new Map(batch.rejected.map((r) => [r.chrtId, r]));
    for (const item of batch.items) {
      const rejection = rejected.get(item.chrtId);
      const plannedItem = planned.get(item.chrtId);
      if (rejection) {
        problems.push({ barcodes: barcodesOf(item.chrtId), chrtId: item.chrtId, reason: 'rejected_by_wb', detail: `${rejection.code}: ${rejection.message}` });
      } else if (plannedItem) {
        accepted.push(plannedItem);
      }
    }
  }
  return { accepted, problems };
};

/** WB may answer 204 and still not apply a change, so accepted items are re-read and compared. */
export const findNotApplied = (accepted: PlannedStock[], readBack: Map<number, number>): ItemProblem[] =>
  accepted
    .filter((s) => readBack.get(s.chrtId) !== s.amount)
    .map((s) => ({
      barcodes: s.barcodes,
      chrtId: s.chrtId,
      reason: 'not_applied',
      detail: `sent ${s.amount}, WB has ${readBack.get(s.chrtId) ?? 'nothing'}`,
    }));
