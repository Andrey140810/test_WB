// Marked orders (Chestny ZNAK): collect them into a supply and attach codes.
// Runs separately from the stock service, so the service never has to stop.
// Without --apply it only prints the plan.
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { loadConfig } from './config.ts';
import { createFileLogger } from './logger.ts';
import { describeCode, loadMarkingState, parseMarkingCodes, planMarking, saveMarkingState, type MarkingState } from './marking.ts';
import { createHttpClient } from './wb/http.ts';
import { createOrdersApi } from './wb/orders.ts';

const CODES_FILE = process.env.MARKING_CODES_FILE ?? './data/marking-codes.txt';
const STATE_FILE = process.env.MARKING_STATE_FILE ?? './status/marking.json';
const MARKED_ARTICLES = new Set((process.env.MARKED_ARTICLES ?? 'TS-0205,TS-0430').split(',').map((a) => a.trim()).filter(Boolean));

const print = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

const main = async (): Promise<number> => {
  const { values: args } = parseArgs({
    options: {
      apply: { type: 'boolean', default: false },
      // Owner (06.12): orders without a code go to the supply anyway, the code is printed and attached by the warehouse
      'include-without-code': { type: 'boolean', default: false },
    },
  });
  const includeWithoutCode = args['include-without-code'];
  const config = loadConfig();
  const logger = createFileLogger(config.logFile, { maxBytes: config.logMaxBytes, maxFiles: config.logMaxFiles, stdout: false });
  const http = createHttpClient({ token: config.wb.token, logger, maxRetries: config.maxRetries, requestIntervalMs: config.wb.requestIntervalMs, logFullRequestBody: true });
  const orders = createOrdersApi(http, config.wb.marketplaceUrl);

  const { codes, problems } = parseMarkingCodes(await readFile(CODES_FILE, 'utf8'));
  for (const p of problems) print(`! codes file line ${p.line}: ${p.reason}`);
  const state: MarkingState = await loadMarkingState(STATE_FILE);
  const used = new Set(state.assignments.map((a) => a.code));
  const handled = new Set([...state.assignments.map((a) => a.orderId), ...(state.withoutCode ?? [])]);

  const newOrders = await orders.getNewOrders();
  const marked = newOrders.filter((o) => (o.requiredMeta.includes('sgtin') || MARKED_ARTICLES.has(o.article)) && !handled.has(o.id));
  const plan = planMarking(marked, codes, used);

  print(`codes: ${codes.length} (used before: ${used.size}); new orders: ${newOrders.length}; marked to handle: ${marked.length}`);
  for (const { order, code } of plan.matched) print(`  + order ${order.id} ${order.article} ${order.skus.join(',')} ← ${describeCode(code.code)}`);
  for (const order of plan.withoutCode) {
    print(`  - order ${order.id} ${order.article} ${order.skus.join(',')}: NO matching code, ${includeWithoutCode ? 'goes to the supply WITHOUT a code' : 'not touched'}`);
  }
  for (const code of plan.unusedCodes) print(`  · unused code GTIN ${code.gtin}: ${describeCode(code.code)}`);
  logger.info('marking.plan', {
    matched: plan.matched.map(({ order, code }) => ({ orderId: order.id, article: order.article, skus: order.skus, gtin: code.gtin })),
    withoutCode: plan.withoutCode.map((o) => ({ orderId: o.id, article: o.article, skus: o.skus })),
    unusedGtins: plan.unusedCodes.map((c) => c.gtin),
  });

  const pendingCodes = state.assignments.filter((a) => a.inSupply && !a.codeAttached);
  if (!args.apply) {
    print(`dry run: nothing changed. Pending from earlier runs: ${pendingCodes.length}. Run with --apply to act.`);
    return 0;
  }
  const supplyOnly = includeWithoutCode ? plan.withoutCode : [];
  if (plan.matched.length === 0 && supplyOnly.length === 0 && pendingCodes.length === 0) {
    print('nothing to do');
    return plan.withoutCode.length === 0 ? 0 : 1;
  }

  if (plan.matched.length > 0 || supplyOnly.length > 0) {
    if (!state.supplyId) {
      state.supplyId = await orders.createSupply(`Маркированные ${[...MARKED_ARTICLES].join(', ')}`);
      print(`supply created: ${state.supplyId}`);
    }
    // Reserve codes before touching WB: a crash must not let a code go to a second order
    const fresh = plan.matched.map(({ order, code }) => ({ orderId: order.id, code: code.code, supplyId: state.supplyId, inSupply: false, codeAttached: false }));
    state.assignments.push(...fresh);
    await saveMarkingState(STATE_FILE, state);

    const orderIds = [...fresh.map((a) => a.orderId), ...supplyOnly.map((o) => o.id)];
    await orders.addToSupply(state.supplyId, orderIds);
    for (const a of fresh) a.inSupply = true;
    state.withoutCode = [...new Set([...(state.withoutCode ?? []), ...supplyOnly.map((o) => o.id)])];
    await saveMarkingState(STATE_FILE, state);
    print(`orders added to supply ${state.supplyId}: ${orderIds.join(', ')}`);
  }

  let failed = 0;
  for (const assignment of state.assignments.filter((a) => a.inSupply && !a.codeAttached)) {
    const error = await orders.attachSgtin(assignment.orderId, assignment.code);
    if (error) {
      failed++;
      print(`  ! order ${assignment.orderId}: code not attached: ${error}`);
    } else {
      assignment.codeAttached = true;
      print(`  ✓ order ${assignment.orderId}: code attached`);
    }
    await saveMarkingState(STATE_FILE, state);
  }
  logger.info('marking.done', { supplyId: state.supplyId, assignments: state.assignments.map(({ code: _c, ...rest }) => rest), failed });
  return failed === 0 && (includeWithoutCode || plan.withoutCode.length === 0) ? 0 : 1;
};

main().then(
  (code) => { process.exitCode = code; },
  (err: unknown) => {
    process.stderr.write(`marking failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  },
);
