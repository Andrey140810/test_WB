import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseStocksCsv } from '../src/csv.ts';
import { buildStockPlan, checkZeroing, collectBatchResults, findNotApplied, splitByCurrent, type PlannedStock } from '../src/plan.ts';
import type { SizeIndex } from '../src/wb/catalog.ts';

const indexOf = (sizes: Record<number, string[]>): SizeIndex => {
  const index: SizeIndex = { chrtIdByBarcode: new Map(), barcodesByChrtId: new Map() };
  for (const [chrt, skus] of Object.entries(sizes)) {
    index.barcodesByChrtId.set(Number(chrt), skus);
    for (const sku of skus) index.chrtIdByBarcode.set(sku, Number(chrt));
  }
  return index;
};

const fileOf = (...rows: string[]) => parseStocksCsv(['баркод;остаток', ...rows].join('\n')).byWarehouse.get('') ?? { items: new Map<string, number>(), rejectedBarcodes: new Set<string>() };

describe('buildStockPlan', () => {
  const index = indexOf({ 1: ['111'], 2: ['221', '222'], 3: ['331', '332'], 4: ['441', '442'] });

  it('maps barcodes to sizes and sums barcodes of one size (owner: "складывай")', () => {
    const plan = buildStockPlan(fileOf('111;5', '221;81', '222;48'), index);
    assert.deepEqual(plan.stocks, [
      { chrtId: 1, amount: 5, barcodes: ['111'] },
      { chrtId: 2, amount: 129, barcodes: ['221', '222'] },
    ]);
    assert.deepEqual(plan.problems, []);
  });

  it('skips a size when one of its barcodes has an invalid line', () => {
    const plan = buildStockPlan(fileOf('331;10', '332;н/д'), index);
    assert.deepEqual(plan.stocks, []);
    assert.deepEqual(plan.problems, [{ barcodes: ['331'], chrtId: 3, reason: 'size_has_invalid_line', detail: '332' }]);
  });

  it('skips a size when the file has only part of its barcodes: a missing line is not zero', () => {
    const plan = buildStockPlan(fileOf('441;10'), index);
    assert.deepEqual(plan.stocks, []);
    assert.deepEqual(plan.problems, [{ barcodes: ['441'], chrtId: 4, reason: 'size_incomplete', detail: '442' }]);
  });

  it('reports barcodes that are not on WB', () => {
    const plan = buildStockPlan(fileOf('999;1'), index);
    assert.deepEqual(plan.problems, [{ barcodes: ['999'], chrtId: null, reason: 'not_on_wb', detail: null }]);
  });
});

const stock = (chrtId: number, amount: number): PlannedStock => ({ chrtId, amount, barcodes: [`b${chrtId}`] });

describe('splitByCurrent', () => {
  it('sends only items that differ from WB', () => {
    const { toSend, alreadyActual } = splitByCurrent([stock(1, 5), stock(2, 7), stock(3, 0)], new Map([[1, 5], [2, 6]]));
    assert.deepEqual(toSend.map((s) => s.chrtId), [2, 3]);
    assert.deepEqual(alreadyActual.map((s) => s.chrtId), [1]);
  });
});

describe('checkZeroing', () => {
  const guard = { maxPercent: 30, minCount: 2 };
  const current = new Map([[1, 5], [2, 5], [3, 5], [4, 5], [5, 0]]);

  it('flags mass zeroing of in-stock items', () => {
    const result = checkZeroing([stock(1, 0), stock(2, 0), stock(3, 0)], current, 5, guard);
    assert.deepEqual(result, { suspicious: true, zeroed: 3, positiveNow: 4 });
  });

  it('ignores zeroing below the minimal count and items that were already zero', () => {
    assert.equal(checkZeroing([stock(1, 0), stock(5, 0)], current, 5, guard).suspicious, false);
  });

  it('can be disabled', () => {
    assert.equal(checkZeroing([stock(1, 0), stock(2, 0), stock(3, 0)], current, 5, { ...guard, maxPercent: 0 }).suspicious, false);
  });
});

describe('collectBatchResults and findNotApplied', () => {
  const planned = new Map([1, 2, 3, 4].map((id) => [id, stock(id, id)]));

  it('splits accepted items from rejected and failed ones', () => {
    const { accepted, problems } = collectBatchResults([
      { items: [stock(1, 1), stock(2, 2)], status: 'partially_applied', rejected: [{ chrtId: 2, amount: 2, code: 'NotFound', message: 'Not found' }], error: null },
      { items: [stock(3, 3)], status: 'failed', rejected: [], error: 'HTTP 500' },
      { items: [stock(4, 4)], status: 'applied', rejected: [], error: null },
    ], planned);

    assert.deepEqual(accepted.map((s) => s.chrtId), [1, 4]);
    assert.deepEqual(problems.map((p) => [p.chrtId, p.reason, p.detail]), [
      [2, 'rejected_by_wb', 'NotFound: Not found'],
      [3, 'batch_failed', 'HTTP 500'],
    ]);
  });

  it('reports accepted items that WB did not actually apply', () => {
    const problems = findNotApplied([stock(1, 1), stock(4, 4)], new Map([[1, 1], [4, 9]]));
    assert.deepEqual(problems.map((p) => [p.chrtId, p.reason, p.detail]), [[4, 'not_applied', 'sent 4, WB has 9']]);
  });
});
