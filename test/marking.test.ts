import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { gtinOfBarcode, parseMarkingCodes, planMarking, type MarkedOrder } from '../src/marking.ts';

const GS = '\u001D';
const code = (gtin: string, serial: string) => `01${gtin}21${serial}${GS}93abcd`;

const order = (id: number, sku: string): MarkedOrder => ({ id, article: 'TS-0430', skus: [sku], warehouseId: 843941 });

describe('parseMarkingCodes', () => {
  it('keeps GS separators inside a code and splits only on line breaks', () => {
    const { codes, problems } = parseMarkingCodes(`${code('02058717751447', 'AAA')}\r\n${code('02091501094313', 'BBB')}\r\n`);
    assert.deepEqual(problems, []);
    assert.deepEqual(codes.map((c) => c.gtin), ['02058717751447', '02091501094313']);
    assert.ok(codes[0]?.code.includes(GS));
  });

  it('rejects malformed and duplicate codes', () => {
    const good = code('02058717751447', 'AAA');
    const { codes, problems } = parseMarkingCodes(`garbage\n${good}\n${good}\n`);
    assert.equal(codes.length, 1);
    assert.deepEqual(problems.map((p) => p.line), [1, 3]);
  });
});

describe('planMarking', () => {
  const codes = parseMarkingCodes([
    code('02058717751447', 'A'),
    code('02091501094313', 'B'),
    code('02078862082456', 'C'),
  ].join('\n')).codes;

  it('gives each order a code of its own GTIN and never a foreign one', () => {
    const plan = planMarking([order(3, '2007321400227'), order(1, '2058717751447'), order(2, '2091501094313')], codes, new Set());
    assert.deepEqual(plan.matched.map((m) => [m.order.id, m.code.gtin]), [[1, '02058717751447'], [2, '02091501094313']]);
    assert.deepEqual(plan.withoutCode.map((o) => o.id), [3]);
    assert.deepEqual(plan.unusedCodes.map((c) => c.gtin), ['02078862082456']);
  });

  it('never reuses a code, also across runs', () => {
    const first = codes[0]?.code ?? '';
    const plan = planMarking([order(1, '2058717751447'), order(2, '2058717751447')], codes, new Set([first]));
    assert.equal(plan.matched.length, 0);
    assert.equal(plan.withoutCode.length, 2);
  });

  it('maps EAN-13 to GTIN-14', () => {
    assert.equal(gtinOfBarcode('2058717751447'), '02058717751447');
  });
});
