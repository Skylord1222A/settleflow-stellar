'use strict';
const TEST_MERCHANT_TOKEN = 'test-token-a';
// 200 additional hard tests (round 3), all NEW relative to matching.test.js,
// hard.test.js, hard100.test.js, step2/3/4.test.js. Covers: invoice
// validation, matching (partial/over/under/wrong-memo/duplicate/idempotency),
// Horizon failures + pagination, reports + attestation hashes, API bad input,
// security (injection / XSS / redaction / prototype pollution / file exposure),
// and load/stress. No network access: Horizon and Soroban are mocked or offline.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const sdk = require('@stellar/stellar-sdk');

const money = require('../server/money');
const {
  reconcile, reconcileAll, computeStatus, paymentMatchesInvoice,
  assetsEqual, generateMemoCode, STATUSES,
} = require('../server/engine');
const { Store, newId } = require('../server/store');
const { createInvoice, isValidDueDate } = require('../server/invoices');
const { seedIfEmpty } = require('../server/seed');
const { normalizeHorizonPayment, fetchWalletPayments, scanWallets } = require('../server/horizon');
const { buildReport, buildCsv, buildHtml } = require('../server/report');
const attest = require('../scripts/lib/attest');
const stellar = require('../scripts/lib/stellar');
const wallets = require('../scripts/lib/wallets');
const soroban = require('../scripts/lib/soroban');

const ROOT = path.join(__dirname, '..');
const USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const USDC = { code: 'USDC', issuer: USDC_ISSUER };
const XLM = { code: 'XLM' };
const WALLET_A = 'GAKDEMUODSWEDDC65BH3EGAEAU6X6V6CGYS36VWOIY6FIQFEB4U5XCQK';
const WALLET_B = 'GBGZID6BWPKMW2S46JSAJAL5IIF5TFOO5O7EGRLZ33C6U3GTER5RJRZH';
const WALLET_C = 'GBTEHTVE3AVMIGEMFL5QAKGFBURXTIJTG6XLHWMKO3CJ7FX3WXGIPR2E';
const TX_RE = /^[0-9a-f]{64}$/;
const SECRET_RE = /\bS[A-Z2-7]{55}\b/;
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeInvoice(overrides = {}) {
  return {
    id: 'inv-1',
    memoCode: 'SF-ABC234',
    customer: 'Acme Corp',
    amount: '100.0',
    asset: USDC,
    dueDate: '2026-12-31',
    receivingWallet: WALLET_A,
    createdAt: '2026-12-01T00:00:00.000Z',
    payments: [],
    receivedAmount: '0.0',
    status: 'UNPAID',
    ...overrides,
  };
}

function makePayment(overrides = {}) {
  return {
    txId: 'tx-1',
    from: 'PAYER',
    to: WALLET_A,
    amount: '100.0',
    asset: USDC,
    memo: 'SF-ABC234',
    ledgerCreatedAt: '2026-12-02T00:00:00Z',
    ...overrides,
  };
}

function jsonRes(obj, { ok = true, status = 200 } = {}) {
  return { ok, status, json: async () => obj, text: async () => JSON.stringify(obj) };
}

function textRes(text, { ok = true, status = 200 } = {}) {
  return { ok, status, json: async () => JSON.parse(text), text: async () => text };
}

async function withFetchMock(impl, fn) {
  const original = global.fetch;
  global.fetch = impl;
  try {
    return await fn();
  } finally {
    global.fetch = original;
  }
}

// Mock fetch ONLY for the server's outbound Horizon calls: requests to our
// own test server (baseUrl) are passed through to the real fetch.
async function withServerFetchMock(handler, fn) {
  const original = global.fetch;
  global.fetch = (url, opts) => {
    if (String(url).startsWith(baseUrl)) return original(url, opts);
    return handler(url, opts);
  };
  try {
    return await fn();
  } finally {
    global.fetch = original;
  }
}

function memoOf(seed) {
  let n = seed;
  let out = '';
  for (let i = 0; i < 6; i++) {
    out += ALPHABET[n % ALPHABET.length];
    n = Math.floor(n / ALPHABET.length);
  }
  return `SF-${out}`;
}

// Parse a whole CSV document (CRLF rows, quoted fields, doubled quotes,
// embedded commas/newlines inside quotes).
function parseCsv(csv) {
  const rows = [];
  let row = [];
  let cur = '';
  let inQ = false;
  for (let i = 0; i < csv.length; i++) {
    const c = csv[i];
    if (inQ) {
      if (c === '"') {
        if (csv[i + 1] === '"') { cur += '"'; i++; } else inQ = false;
      } else cur += c;
    } else if (c === '"') inQ = true;
    else if (c === ',') { row.push(cur); cur = ''; }
    else if (c === '\r' && csv[i + 1] === '\n') {
      row.push(cur); rows.push(row); row = []; cur = ''; i++;
    } else cur += c;
  }
  if (cur !== '' || row.length > 0) { row.push(cur); rows.push(row); }
  return rows;
}

// ===========================================================================
// A. money (9)

test('money: integer strings pad to exact stroops and zero parses', () => {
  assert.equal(money.toStroops('0'), 0n);
  assert.equal(money.toStroops('7'), 70000000n);
  assert.equal(money.toStroops(' 7 '), 70000000n);
  assert.equal(money.toStroops('1234567'), 12345670000000n);
});

test('money: number inputs are exact for safe integers, rejected for 1e-7/1e21/NaN/Infinity', () => {
  assert.equal(money.toStroops(7), 70000000n);
  assert.equal(money.toStroops(0.25), 2500000n);
  for (const bad of [1e-7, 1e21, NaN, Infinity, -Infinity]) {
    assert.throws(() => money.toStroops(bad), `expected throw for ${bad}`);
  }
});

test('money: rejects scientific, hex, fullwidth, comma and double-dot strings', () => {
  for (const bad of ['1E3', '0x10', '１２.５', '12.5.5', 'NaN', 'Infinity', '--3']) {
    assert.throws(() => money.toStroops(bad), `expected throw for ${JSON.stringify(bad)}`);
  }
});

test('money: rejects 8-decimal strings at the money layer (7 is the Stellar max)', () => {
  assert.throws(() => money.toStroops('5.00000000'), /more than 7 decimals/);
  assert.throws(() => money.toStroops('0.12345678'));
  assert.equal(money.toStroops('0.1234567'), 1234567n);
});

test('money: fromStroops handles negative-zero, huge and max-precision values', () => {
  assert.equal(money.fromStroops(-0n), '0.0');
  assert.equal(money.fromStroops(10n ** 19n), '1000000000000.0'); // 10^19 stroops = 10^12 units
  assert.equal(money.fromStroops(9999999999999999n), '999999999.9999999');
  assert.equal(money.fromStroops(1n), '0.0000001');
});

test('money: compareAmounts works across number/string types and throws on garbage', () => {
  assert.equal(money.compareAmounts(1.5, '1.5'), 0);
  assert.equal(money.compareAmounts('2', 3), -1);
  assert.throws(() => money.compareAmounts({}, '1'));
  assert.throws(() => money.compareAmounts('1', null));
});

test('money: exactness beyond Number.MAX_SAFE_INTEGER (no float drift)', () => {
  const big = '9007199254740993';
  assert.equal(money.toStroops(big), 9007199254740993n * 10000000n);
  assert.equal(money.fromStroops(money.toStroops(big)), `${big}.0`);
  // The classic float trap 0.1+0.2 is exact in stroops.
  assert.equal(money.toStroops('0.1') + money.toStroops('0.2'), money.toStroops('0.3'));
});

test('money: round-trip over 50 varied magnitudes is exact', () => {
  for (let i = 0; i < 50; i++) {
    const whole = BigInt(i * 137 + 1);
    const frac = (i % 7) + 1; // 1..7 decimals
    const s = `${whole}.${'1'.repeat(frac)}`;
    assert.equal(money.fromStroops(money.toStroops(s)), s, s);
  }
  assert.equal(money.toStroops('1.0000000'), money.toStroops('1'));
});

test('money: SCALE constants and stroop arithmetic stay BigInt end to end', () => {
  assert.equal(typeof money.toStroops('1'), 'bigint');
  assert.equal(money.SCALE_POW * 3n, 30000000n);
  assert.equal(money.fromStroops(money.SCALE_POW * 3n), '3.0');
});

// ===========================================================================
// B. engine / matching (28)

test('engine: memo matching is case-sensitive and whitespace-exact', () => {
  const inv = makeInvoice();
  assert.equal(paymentMatchesInvoice(makePayment({ memo: 'sf-abc234' }), inv), false);
  assert.equal(paymentMatchesInvoice(makePayment({ memo: 'SF-ABC234 ' }), inv), false);
  assert.equal(paymentMatchesInvoice(makePayment({ memo: ' SF-ABC234' }), inv), false);
  assert.equal(paymentMatchesInvoice(makePayment({ memo: 'SF-ABC234' }), inv), true);
  const out = reconcile([inv], [makePayment({ txId: 'lc', memo: 'sf-abc234' })]);
  assert.equal(out.unmatched.length, 1);
  assert.equal(out.invoices[0].status, 'UNPAID');
});

test('engine: wallet match is an exact string comparison', () => {
  const inv = makeInvoice();
  assert.equal(paymentMatchesInvoice(makePayment({ to: inv.receivingWallet.toLowerCase() }), inv), false);
  assert.equal(paymentMatchesInvoice(makePayment({ to: ` ${inv.receivingWallet}` }), inv), false);
});

test('engine: asset code comparison is case-sensitive', () => {
  const inv = makeInvoice();
  assert.equal(paymentMatchesInvoice(makePayment({ asset: { code: 'usdc', issuer: USDC_ISSUER } }), inv), false);
});

test('engine: XLM ignores issuer, USDC requires the exact issuer string', () => {
  assert.equal(assetsEqual({ code: 'XLM', issuer: USDC_ISSUER }, XLM), true);
  assert.equal(assetsEqual({ code: 'XLM', extra: 1 }, XLM), true);
  assert.equal(assetsEqual(USDC, { code: 'USDC', issuer: USDC_ISSUER.toLowerCase() }), false);
  assert.equal(assetsEqual(USDC, { code: 'USDC', issuer: ` ${USDC_ISSUER}` }), false);
});

test('engine: first invoice wins when two invoices collide on memo+wallet+asset', () => {
  const a = makeInvoice({ id: 'a' });
  const b = makeInvoice({ id: 'b' });
  const out = reconcile([a, b], [makePayment({ txId: 'c1' })]);
  assert.equal(out.invoices[0].payments.length, 1);
  assert.equal(out.invoices[1].payments.length, 0);
  assert.equal(out.invoices[0].status, 'PAID');
  assert.equal(out.invoices[1].status, 'UNPAID');
});

test('engine: same memo + wallet but different assets route to the right invoice', () => {
  const usdcInv = makeInvoice({ memoCode: 'SF-MULTI1', asset: USDC, amount: '5' });
  const xlmInv = makeInvoice({ id: 'inv-2', memoCode: 'SF-MULTI1', asset: XLM, amount: '5' });
  const out = reconcile([usdcInv, xlmInv], [
    makePayment({ txId: 'mu-u', memo: 'SF-MULTI1', asset: USDC, amount: '5' }),
    makePayment({ txId: 'mu-x', memo: 'SF-MULTI1', asset: XLM, amount: '5' }),
  ]);
  assert.equal(out.unmatched.length, 0);
  const byAsset = Object.fromEntries(out.invoices.map((i) => [i.asset.code, i]));
  assert.equal(byAsset.USDC.payments.length, 1);
  assert.equal(byAsset.XLM.payments.length, 1);
  assert.equal(byAsset.USDC.status, 'PAID');
  assert.equal(byAsset.XLM.status, 'PAID');
});

test('engine: re-observed duplicate with a different amount keeps the original', () => {
  const inv = makeInvoice();
  const first = reconcile([inv], [makePayment({ txId: 'dd', amount: '3.0' })]);
  const again = reconcile(first.invoices, [makePayment({ txId: 'dd', amount: '9.0' })]);
  assert.equal(again.invoices[0].receivedAmount, '3.0');
  assert.equal(again.invoices[0].payments[0].amount, '3.0');
  assert.equal(again.duplicates.length, 1);
});

test('engine: partials from the SAME payer accumulate too', () => {
  const inv = makeInvoice();
  const out = reconcile([inv], [
    makePayment({ txId: 's1', from: 'ONE', amount: '10' }),
    makePayment({ txId: 's2', from: 'ONE', amount: '20' }),
    makePayment({ txId: 's3', from: 'ONE', amount: '70.0' }),
  ]);
  assert.equal(out.invoices[0].status, 'PAID');
  assert.equal(out.invoices[0].receivedAmount, '100.0');
  assert.equal(out.invoices[0].payments.length, 3);
});

test('engine: zero-amount payment attaches but the invoice stays UNPAID', () => {
  const inv = makeInvoice();
  const out = reconcile([inv], [makePayment({ txId: 'z0', amount: '0' })]);
  assert.equal(out.applied.length, 1);
  assert.equal(out.invoices[0].payments.length, 1);
  assert.equal(out.invoices[0].receivedAmount, '0.0');
  assert.equal(out.invoices[0].status, 'UNPAID');
});

test('engine: payments preserve insertion order across batches', () => {
  const inv = makeInvoice();
  let state = [inv];
  const order = ['b1', 'b2', 'b3'];
  for (const txId of order) {
    state = reconcile(state, [makePayment({ txId, amount: '1' })]).invoices;
  }
  assert.deepEqual(state[0].payments.map((p) => p.txId), order);
});

test('engine: trailing zeros are equivalent - "100.0000000" pays a "100.0" invoice', () => {
  const inv = makeInvoice();
  const out = reconcile([inv], [makePayment({ txId: 'tz', amount: '100.0000000' })]);
  assert.equal(out.invoices[0].status, 'PAID');
  assert.equal(out.invoices[0].receivedAmount, '100.0');
});

test('engine: one-stroop overpay boundary via accumulation', () => {
  const inv = makeInvoice();
  const out = reconcile([inv], [
    makePayment({ txId: 'o1', amount: '99.9999999' }),
    makePayment({ txId: 'o2', amount: '0.0000002' }),
  ]);
  assert.equal(out.invoices[0].status, 'OVERPAID');
  assert.equal(out.invoices[0].receivedAmount, '100.0000001');
});

test('engine: invoice without a payments field is tolerated', () => {
  const inv = makeInvoice();
  delete inv.payments;
  const out = reconcile([inv], [makePayment({ txId: 'np', amount: '40' })]);
  assert.equal(out.invoices[0].status, 'PARTIAL');
  assert.equal(out.invoices[0].payments.length, 1);
});

test('engine: payment already on the invoice is skipped even when re-fed verbatim', () => {
  const inv = makeInvoice({ payments: [makePayment({ txId: 'pre', amount: '40' })] });
  const out = reconcile([inv], [makePayment({ txId: 'pre', amount: '40' })]);
  assert.equal(out.invoices[0].payments.length, 1);
  assert.equal(out.duplicates.length, 1);
  assert.equal(out.applied.length, 0);
});

test('engine: ledgerCreatedAt null and value are both preserved on applied payments', () => {
  const inv = makeInvoice();
  const out = reconcile([inv], [
    makePayment({ txId: 't-null', amount: '1', ledgerCreatedAt: null }),
    makePayment({ txId: 't-date', amount: '1', ledgerCreatedAt: '2026-12-09T01:02:03Z' }),
  ]);
  assert.equal(out.invoices[0].payments[0].ledgerCreatedAt, null);
  assert.equal(out.invoices[0].payments[1].ledgerCreatedAt, '2026-12-09T01:02:03Z');
});

test('engine: applied/unmatched/duplicates carry the exact input payment objects', () => {
  const inv = makeInvoice();
  const ok = makePayment({ txId: 'ref-ok' });
  const bad = makePayment({ txId: 'ref-bad', memo: 'SF-NOPE00' });
  const dup = makePayment({ txId: 'ref-ok' });
  const out = reconcile([inv], [ok, bad, dup]);
  assert.equal(out.applied[0], ok);
  assert.equal(out.unmatched[0], bad);
  assert.equal(out.duplicates[0], dup);
});

test('engine: 50 payments across 25 invoices in one batch all land correctly', () => {
  const invoices = [];
  const payments = [];
  for (let i = 0; i < 25; i++) {
    const memo = memoOf(i + 400);
    const wallet = i % 2 ? WALLET_B : WALLET_A;
    const asset = i % 2 ? XLM : USDC;
    invoices.push(makeInvoice({ id: `m${i}`, memoCode: memo, amount: '10', receivingWallet: wallet, asset }));
    payments.push(makePayment({ txId: `mp-${i}a`, memo, to: wallet, asset, amount: '4' }));
    payments.push(makePayment({ txId: `mp-${i}b`, memo, to: wallet, asset, amount: '6' }));
  }
  const out = reconcile(invoices, payments);
  assert.equal(out.applied.length, 50);
  assert.equal(out.unmatched.length, 0);
  for (const inv of out.invoices) {
    assert.equal(inv.status, 'PAID', inv.memoCode);
    assert.equal(inv.payments.length, 2);
  }
});

test('engine: three partials from three payers overpay with the exact sum', () => {
  const inv = makeInvoice({ amount: '30' });
  const out = reconcile([inv], [
    makePayment({ txId: 't1', from: 'P1', amount: '10.5' }),
    makePayment({ txId: 't2', from: 'P2', amount: '10.5' }),
    makePayment({ txId: 't3', from: 'P3', amount: '10.5' }),
  ]);
  assert.equal(out.invoices[0].status, 'OVERPAID');
  assert.equal(out.invoices[0].receivedAmount, '31.5');
  assert.equal(new Set(out.invoices[0].payments.map((p) => p.from)).size, 3);
});

test('engine: an already-PAID invoice receiving another payment becomes OVERPAID', () => {
  const inv = makeInvoice();
  const paid = reconcile([inv], [makePayment({ txId: 'p1' })]);
  const more = reconcile(paid.invoices, [makePayment({ txId: 'p2', amount: '1' })]);
  assert.equal(more.invoices[0].status, 'OVERPAID');
  assert.equal(more.invoices[0].payments.length, 2);
  assert.equal(more.invoices[0].receivedAmount, '101.0');
});

test('engine: the same memo on two wallets matches per receiving wallet', () => {
  const invA = makeInvoice({ memoCode: 'SF-SAME99', receivingWallet: WALLET_A });
  const invB = makeInvoice({ id: 'inv-2', memoCode: 'SF-SAME99', receivingWallet: WALLET_B });
  const out = reconcile([invA, invB], [
    makePayment({ txId: 'sw-a', memo: 'SF-SAME99', to: WALLET_A, amount: '5' }),
    makePayment({ txId: 'sw-b', memo: 'SF-SAME99', to: WALLET_B, amount: '7' }),
  ]);
  assert.equal(out.invoices[0].status, 'PARTIAL');
  assert.equal(out.invoices[1].status, 'PARTIAL');
  assert.equal(out.unmatched.length, 0);
});

test('engine: reconcileAll dedups repeated txIds in its input', () => {
  const inv = makeInvoice();
  const p = makePayment({ txId: 'ra', amount: '50' });
  const out = reconcileAll([inv], [p, { ...p }, p]);
  assert.equal(out.invoices[0].payments.length, 1);
  assert.equal(out.invoices[0].receivedAmount, '50.0');
  assert.equal(out.invoices[0].status, 'PARTIAL');
});

test('engine: reconcileAll retro-matches a payment after its invoice appears (full recompute)', () => {
  // Payment observed first (unmatched), invoice created afterwards: a full
  // recompute attaches it - the documented reconcileAll semantics.
  const p = makePayment({ txId: 'retro', memo: 'SF-RETRO1', amount: '9' });
  const before = reconcileAll([], [p]);
  assert.equal(before.unmatched.length, 1);
  const inv = makeInvoice({ memoCode: 'SF-RETRO1', amount: '9' });
  const after = reconcileAll([inv], [p]);
  assert.equal(after.invoices[0].status, 'PAID');
  assert.equal(after.unmatched.length, 0);
});

test('engine: reconcileAll preserves non-derived invoice fields on recompute', () => {
  const inv = makeInvoice({ customer: 'Keep Me', dueDate: '2027-01-31', id: 'keep-1', createdAt: '2025-01-01T00:00:00.000Z' });
  const out = reconcileAll([inv], [makePayment({ txId: 'kp', amount: '1' })]);
  const r = out.invoices[0];
  assert.equal(r.customer, 'Keep Me');
  assert.equal(r.dueDate, '2027-01-31');
  assert.equal(r.id, 'keep-1');
  assert.equal(r.createdAt, '2025-01-01T00:00:00.000Z');
  assert.equal(r.receivingWallet, WALLET_A);
});

test('engine: 2000 payments over 100 invoices - incremental equals full recompute', () => {
  const invoices = [];
  const payments = [];
  for (let i = 0; i < 100; i++) {
    const memo = memoOf(i + 8000);
    invoices.push(makeInvoice({ id: `s${i}`, memoCode: memo, amount: '10', asset: XLM }));
    for (let j = 0; j < 20; j++) {
      payments.push(makePayment({ txId: `sp-${i}-${j}`, memo, asset: XLM, amount: '0.5', pagingToken: String(i * 20 + j + 1) }));
    }
  }
  let state = invoices;
  for (let start = 0; start < payments.length; start += 250) {
    state = reconcile(state, payments.slice(start, start + 250)).invoices;
  }
  const full = reconcileAll(invoices, payments);
  const slim = (list) => list.map((inv) => ({
    memoCode: inv.memoCode, status: inv.status, receivedAmount: inv.receivedAmount,
    txIds: inv.payments.map((p) => p.txId),
  }));
  assert.deepEqual(slim(state), slim(full.invoices));
  for (const inv of full.invoices) {
    assert.equal(inv.status, 'PAID');
    assert.equal(inv.payments.length, 20);
  }
});

test('engine: generateMemoCode stays unique across 300 sequential calls', () => {
  const codes = new Set();
  for (let i = 0; i < 300; i++) {
    const c = generateMemoCode([...codes]);
    assert.ok(!codes.has(c), `collision at ${c}`);
    codes.add(c);
  }
  assert.equal(codes.size, 300);
});

test('engine: generateMemoCode avoids 500 pre-taken codes every time', () => {
  const taken = new Set();
  for (let i = 0; i < 500; i++) taken.add(memoOf(i + 30000));
  for (let i = 0; i < 100; i++) {
    const c = generateMemoCode([...taken]);
    assert.ok(!taken.has(c));
    taken.add(c);
  }
});

test('engine: computeStatus tiny target, trailing-zero target and bad amount', () => {
  assert.equal(computeStatus('0.0000001', 1n), 'PAID');
  assert.equal(computeStatus('7.0000000', money.toStroops('7')), 'PAID');
  assert.throws(() => computeStatus('abc', 1n));
  assert.throws(() => computeStatus('1.12345678', 1n));
});

test('engine: computeStatus 1-stroop boundary ladder', () => {
  const t = money.toStroops('5');
  assert.equal(computeStatus('5', t - 2n), 'PARTIAL');
  assert.equal(computeStatus('5', t - 1n), 'PARTIAL');
  assert.equal(computeStatus('5', t), 'PAID');
  assert.equal(computeStatus('5', t + 1n), 'OVERPAID');
  assert.equal(computeStatus('5', 0n), 'UNPAID');
});

test('engine: empty payment batch leaves every invoice state unchanged', () => {
  const invs = [
    makeInvoice({ memoCode: 'SF-KEEP01', payments: [makePayment({ txId: 'k1', amount: '1' })], receivedAmount: '1.0', status: 'PARTIAL' }),
    makeInvoice({ id: 'inv-2', memoCode: 'SF-KEEP02' }),
  ];
  const out = reconcile(structuredClone(invs), []);
  assert.equal(out.invoices[0].status, 'PARTIAL');
  assert.equal(out.invoices[1].status, 'UNPAID');
  assert.deepEqual(out.applied, []);
  assert.deepEqual(out.unmatched, []);
  assert.deepEqual(out.duplicates, []);
});

test('engine: STATUSES export is the stable four-value ladder', () => {
  assert.deepEqual(STATUSES, ['UNPAID', 'PARTIAL', 'PAID', 'OVERPAID']);
});

// ===========================================================================
// C. invoice validation (15)

test('validation: whitespace-only customer is rejected', () => {
  const dir = tmpDir('sf200-val-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    assert.throws(() => createInvoice(store, {
      customer: '   ', amount: '1', asset: 'USDC', dueDate: '2026-12-31', receivingWallet: WALLET_A,
    }, { usdcIssuer: USDC_ISSUER }), /customer is required/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('validation: non-string customer types are rejected', () => {
  const dir = tmpDir('sf200-val-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    for (const customer of [42, {}, [], true]) {
      assert.throws(() => createInvoice(store, {
        customer, amount: '1', asset: 'USDC', dueDate: '2026-12-31', receivingWallet: WALLET_A,
      }, { usdcIssuer: USDC_ISSUER }), /customer is required/, JSON.stringify(customer));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('validation: amount with surrounding spaces is accepted and normalized', () => {
  const dir = tmpDir('sf200-val-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    const inv = createInvoice(store, {
      customer: 'Spacey', amount: ' 12.5 ', asset: 'USDC', dueDate: '2026-12-31', receivingWallet: WALLET_A,
    }, { usdcIssuer: USDC_ISSUER });
    assert.equal(inv.amount, '12.5');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('validation: amount as a JSON number 12.5 is accepted', () => {
  const dir = tmpDir('sf200-val-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    const inv = createInvoice(store, {
      customer: 'Numeric', amount: 12.5, asset: 'USDC', dueDate: '2026-12-31', receivingWallet: WALLET_A,
    }, { usdcIssuer: USDC_ISSUER });
    assert.equal(inv.amount, '12.5');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('validation: amount as the number 1e-7 is rejected (scientific notation)', () => {
  const dir = tmpDir('sf200-val-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    assert.throws(() => createInvoice(store, {
      customer: 'Tiny', amount: 1e-7, asset: 'USDC', dueDate: '2026-12-31', receivingWallet: WALLET_A,
    }, { usdcIssuer: USDC_ISSUER }), /amount/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('validation: leading-zero amounts are accepted and canonicalized', () => {
  const dir = tmpDir('sf200-val-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    const inv = createInvoice(store, {
      customer: 'Zeros', amount: '0000012.500', asset: 'USDC', dueDate: '2026-12-31', receivingWallet: WALLET_A,
    }, { usdcIssuer: USDC_ISSUER });
    assert.equal(inv.amount, '12.5');
    const inv2 = createInvoice(store, {
      customer: 'Plus', amount: '+0.0000001', asset: 'XLM', dueDate: '2026-12-31', receivingWallet: WALLET_A,
    }, { usdcIssuer: USDC_ISSUER });
    assert.equal(inv2.amount, '0.0000001');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('validation: huge 7-decimal amounts are accepted exactly', () => {
  const dir = tmpDir('sf200-val-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    const inv = createInvoice(store, {
      customer: 'Huge', amount: '999999999999999.9999999', asset: 'USDC',
      dueDate: '2026-12-31', receivingWallet: WALLET_A,
    }, { usdcIssuer: USDC_ISSUER });
    assert.equal(inv.amount, '999999999999999.9999999');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('validation: century leap rules - 2100-02-29 rejected, 2400-02-29 accepted', () => {
  assert.equal(isValidDueDate('2100-02-28'), true);
  assert.equal(isValidDueDate('2100-02-29'), false);
  assert.equal(isValidDueDate('2400-02-29'), true);
});

test('validation: 5-digit years and year 0004 are handled by the strict regex', () => {
  assert.equal(isValidDueDate('12026-01-01'), false);
  assert.equal(isValidDueDate('0004-03-01'), true);
  assert.equal(isValidDueDate('0004-02-30'), false);
});

test('validation: mixed-case asset "UsDc" is accepted as USDC', () => {
  const dir = tmpDir('sf200-val-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    const inv = createInvoice(store, {
      customer: 'CaseCo', amount: '1', asset: 'UsDc', dueDate: '2026-12-31', receivingWallet: WALLET_A,
    }, { usdcIssuer: USDC_ISSUER });
    assert.deepEqual(inv.asset, USDC);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('validation: a secret-key string is not a valid receiving wallet', () => {
  const dir = tmpDir('sf200-val-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    const sk = sdk.Keypair.random().secret();
    assert.throws(() => createInvoice(store, {
      customer: 'Sneaky', amount: '1', asset: 'USDC', dueDate: '2026-12-31', receivingWallet: sk,
    }, { usdcIssuer: USDC_ISSUER }), /public key/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('validation: lowercase "g..." wallet is rejected', () => {
  const dir = tmpDir('sf200-val-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    assert.throws(() => createInvoice(store, {
      customer: 'Lower', amount: '1', asset: 'USDC', dueDate: '2026-12-31',
      receivingWallet: WALLET_A.toLowerCase(),
    }, { usdcIssuer: USDC_ISSUER }), /public key/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('validation: the error message joins every missing field with "; "', () => {
  const dir = tmpDir('sf200-val-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    assert.throws(() => createInvoice(store, {}, { usdcIssuer: USDC_ISSUER }), (err) => {
      assert.equal(err.statusCode, 400);
      assert.ok(err.message.includes('; '));
      for (const part of ['customer is required', 'amount is required', 'asset', 'dueDate', 'receivingWallet']) {
        assert.ok(err.message.includes(part), part);
      }
      return true;
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('validation: a failed create leaves the store completely untouched', () => {
  const dir = tmpDir('sf200-val-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    assert.throws(() => createInvoice(store, {
      customer: 'X', amount: '1', asset: 'USDC', dueDate: '2026-13-01', receivingWallet: WALLET_B,
    }, { usdcIssuer: USDC_ISSUER }), /dueDate/);
    assert.equal(store.listInvoices().length, 0);
    assert.deepEqual(store.listWallets(), []);
    assert.equal(store.listPayments().length, 0);
    // Nothing was added, so nothing was ever written to disk either.
    assert.equal(fs.existsSync(path.join(dir, 'store.json')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('validation: 50 sequential creations give unique memos and deduped wallets', () => {  const dir = tmpDir('sf200-val-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    const memos = new Set();
    for (let i = 0; i < 50; i++) {
      const inv = createInvoice(store, {
        customer: `Batch ${i}`, amount: '1', asset: i % 2 ? 'XLM' : 'USDC',
        dueDate: '2026-12-31', receivingWallet: i % 2 ? WALLET_A : WALLET_B,
      }, { usdcIssuer: USDC_ISSUER });
      memos.add(inv.memoCode);
      assert.equal(inv.status, 'UNPAID');
      assert.equal(inv.receivedAmount, '0.0');
      assert.ok(inv.createdAt.endsWith('Z'));
    }
    assert.equal(memos.size, 50);
    assert.deepEqual(store.listWallets().sort(), [WALLET_A, WALLET_B].sort());
    assert.equal(store.listInvoices().length, 50);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('validation: XLM invoice with a 7-decimal amount round-trips exactly through disk', () => {
  const dir = tmpDir('sf200-val-');
  try {
    const file = path.join(dir, 'store.json');
    const store = new Store(file);
    const inv = createInvoice(store, {
      customer: 'Precise XLM', amount: '0.1234567', asset: 'XLM',
      dueDate: '2027-02-28', receivingWallet: WALLET_A,
    }, { usdcIssuer: USDC_ISSUER });
    assert.deepEqual(inv.asset, XLM);
    assert.equal(inv.amount, '0.1234567');
    const reloaded = new Store(file);
    const got = reloaded.getInvoiceByMemo(inv.memoCode);
    assert.equal(got.amount, '0.1234567');
    assert.equal(got.dueDate, '2027-02-28');
    assert.deepEqual(got.asset, XLM);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ===========================================================================
// D. store (8)

test('store: unknown top-level keys in the file are preserved on reload', () => {
  const dir = tmpDir('sf200-store-');
  try {
    const file = path.join(dir, 'store.json');
    const store = new Store(file);
    store.addWallet(WALLET_A);
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    raw.customMeta = { hello: 'world' };
    fs.writeFileSync(file, JSON.stringify(raw));
    const reloaded = new Store(file);
    assert.deepEqual(reloaded.data.customMeta, { hello: 'world' });
    assert.deepEqual(reloaded.listWallets(), [WALLET_A]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('store: addPayment keeps a defensive copy of the payment object', () => {
  const dir = tmpDir('sf200-store-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    const p = makePayment({ txId: 'copy-1' });
    store.addPayment(p);
    p.amount = '999';
    p.memo = 'tampered';
    assert.equal(store.listPayments()[0].amount, '100.0');
    assert.equal(store.listPayments()[0].memo, 'SF-ABC234');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('store: untracked wallets have null cursors; setCursor stringifies numbers', () => {
  const dir = tmpDir('sf200-store-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    assert.equal(store.getCursor(WALLET_A), null);
    store.setCursor(WALLET_A, 777);
    assert.equal(store.getCursor(WALLET_A), '777');
    assert.equal(store.getCursor(WALLET_B), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('store: save creates nested parent directories', () => {
  const dir = tmpDir('sf200-store-');
  try {
    const file = path.join(dir, 'deep', 'nested', 'store.json');
    const store = new Store(file);
    store.addWallet(WALLET_A);
    assert.ok(fs.existsSync(file));
    const reloaded = new Store(file);
    assert.deepEqual(reloaded.listWallets(), [WALLET_A]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('store: removeWallet preserves the cursors of other wallets', () => {
  const dir = tmpDir('sf200-store-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    store.addWallet(WALLET_A);
    store.addWallet(WALLET_B);
    store.setCursor(WALLET_A, '11');
    store.setCursor(WALLET_B, '22');
    store.removeWallet(WALLET_A);
    assert.equal(store.getCursor(WALLET_B), '22');
    assert.equal(store.data.cursors[WALLET_A], undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('store: 100 payments persist in insertion order', () => {
  const dir = tmpDir('sf200-store-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    for (let i = 0; i < 100; i++) {
      store.addPayment(makePayment({ txId: `ord-${i}` }));
    }
    store.save();
    const reloaded = new Store(path.join(dir, 'store.json'));
    assert.equal(reloaded.listPayments().length, 100);
    assert.deepEqual(reloaded.listPayments().map((p) => p.txId), Array.from({ length: 100 }, (_, i) => `ord-${i}`));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('store: markUnmatched -> clearUnmatched -> re-mark cycle works', () => {
  const dir = tmpDir('sf200-store-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    store.markUnmatched('cyc-1');
    store.clearUnmatched('cyc-1');
    assert.deepEqual(store.listUnmatchedTxIds(), []);
    store.markUnmatched('cyc-1');
    store.markUnmatched('cyc-2');
    assert.deepEqual(store.listUnmatchedTxIds(), ['cyc-1', 'cyc-2']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('store: newId is RFC 4122 v4 and unique over 1000 calls', () => {
  const ids = new Set();
  for (let i = 0; i < 1000; i++) {
    const id = newId();
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    ids.add(id);
  }
  assert.equal(ids.size, 1000);
});

test('store: reloading preserves the unmatched list exactly', () => {
  const dir = tmpDir('sf200-store-');
  try {
    const file = path.join(dir, 'store.json');
    const store = new Store(file);
    store.markUnmatched('un-a');
    store.markUnmatched('un-b');
    store.markUnmatched('un-c');
    store.save();
    const reloaded = new Store(file);
    assert.deepEqual(reloaded.listUnmatchedTxIds(), ['un-a', 'un-b', 'un-c']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ===========================================================================
// E. seed (5)

test('seed: a seed file with all-empty arrays seeds zero state and saves', () => {
  const dir = tmpDir('sf200-seed-');
  try {
    const seedPath = path.join(dir, 'empty-seed.json');
    fs.writeFileSync(seedPath, JSON.stringify({ invoices: [], payments: [], unmatched: [], wallets: [] }));
    const store = new Store(path.join(dir, 'store.json'));
    const r = seedIfEmpty(store, seedPath);
    assert.equal(r.seeded, true);
    assert.equal(r.invoices, 0);
    assert.equal(store.listInvoices().length, 0);
    const reloaded = new Store(store.filePath);
    assert.deepEqual(reloaded.listWallets(), []);
    assert.deepEqual(reloaded.data.cursors, {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('seed: a store holding ONLY unmatched txIds is not overwritten', () => {
  const dir = tmpDir('sf200-seed-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    store.markUnmatched('only-unmatched');
    const before = JSON.stringify(store.data);
    const r = seedIfEmpty(store, path.join(ROOT, 'seed', 'demo-store.json'));
    assert.equal(r.seeded, false);
    assert.equal(JSON.stringify(store.data), before);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('seed: skip results carry an explicit reason', () => {
  const dir = tmpDir('sf200-seed-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    store.addWallet(WALLET_A);
    assert.equal(seedIfEmpty(store, path.join(ROOT, 'seed', 'demo-store.json')).reason, 'store not empty');
    const empty = new Store(path.join(dir, 'other.json'));
    assert.equal(seedIfEmpty(empty, path.join(dir, 'missing.json')).reason, 'seed file missing');
    assert.equal(seedIfEmpty(empty, null).reason, 'seed file missing');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('seed: cursors are set to "now" only for the seeded wallets', () => {
  const dir = tmpDir('sf200-seed-');
  try {
    const seedPath = path.join(dir, 'one-wallet.json');
    fs.writeFileSync(seedPath, JSON.stringify({ invoices: [], payments: [], unmatched: [], wallets: [WALLET_A] }));
    const store = new Store(path.join(dir, 'store.json'));
    seedIfEmpty(store, seedPath);
    assert.deepEqual(store.data.cursors, { [WALLET_A]: 'now' });
    assert.equal(store.getCursor(WALLET_B), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('seed: extra keys in the seed file are not copied into the store', () => {
  const dir = tmpDir('sf200-seed-');
  try {
    const seedPath = path.join(dir, 'extra.json');
    fs.writeFileSync(seedPath, JSON.stringify({
      _note: 'private note', invoices: [], payments: [], unmatched: [], wallets: [], secretLike: 'SNOPE',
    }));
    const store = new Store(path.join(dir, 'store.json'));
    seedIfEmpty(store, seedPath);
    assert.equal(store.data._note, undefined);
    assert.equal(store.data.secretLike, undefined);
    assert.ok(!fs.readFileSync(store.filePath, 'utf8').includes('SNOPE'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ===========================================================================
// F. horizon failures + pagination + idempotency (18)

test('horizon: no cursor param without a cursor; Accept header is HAL JSON', async () => {
  let seenUrl = null;
  let seenOpts = null;
  await withFetchMock(async (url, opts) => {
    seenUrl = String(url);
    seenOpts = opts;
    return jsonRes({ _embedded: { records: [] } });
  }, async () => {
    await fetchWalletPayments('https://horizon.example', WALLET_A, null);
  });
  assert.ok(!seenUrl.includes('cursor='), seenUrl);
  assert.equal(seenOpts.headers.Accept, 'application/hal+json');
});

test('horizon: non-OK error body is truncated to 200 chars in the message', async () => {
  const long = 'x'.repeat(500);
  await withFetchMock(async () => textRes(long, { ok: false, status: 500 }), async () => {
    await assert.rejects(() => fetchWalletPayments('https://h.example', WALLET_A, null), (err) => {
      assert.match(err.message, /Horizon 500/);
      assert.ok(!err.message.includes('x'.repeat(210)), 'body must be truncated');
      assert.ok(err.message.length < 290, `message too long: ${err.message.length}`);
      return true;
    });
  });
});

test('horizon: an OK response with invalid JSON rejects', async () => {
  await withFetchMock(async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token'); } }), async () => {
    await assert.rejects(() => fetchWalletPayments('https://h.example', WALLET_A, null), /Unexpected token/);
  });
});

test('horizon scan: network failure on one wallet does not stop the others', async () => {
  const dir = tmpDir('sf200-hor-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    const inv = createInvoice(store, {
      customer: 'NetFail', amount: '10', asset: 'USDC', dueDate: '2026-12-31', receivingWallet: WALLET_B,
    }, { usdcIssuer: USDC_ISSUER });
    store.addWallet(WALLET_A); // extra watched wallet that will "fail"
    let aCalls = 0;
    let bCalls = 0;
    const summary = await withFetchMock(async (url) => {
      const u = String(url);
      if (u.includes(WALLET_A)) { aCalls++; throw new TypeError('network down'); }
      bCalls++;
      return jsonRes({ _embedded: { records: [{
        type: 'payment', from: 'GPAYER', to: WALLET_B, amount: '10.0000000',
        asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: USDC_ISSUER,
        transaction_hash: 'tx-net-b', paging_token: '5',
        transaction: { memo: inv.memoCode },
      }] } });
    }, async () => scanWallets(store, { horizonUrl: 'https://h.example', logger: null }));
    assert.equal(aCalls, 1);
    assert.equal(bCalls, 1);
    assert.equal(summary.errors.length, 1);
    assert.equal(summary.errors[0].wallet, WALLET_A);
    assert.match(summary.errors[0].message, /network down/);
    assert.equal(summary.applied, 1);
    assert.equal(store.getInvoiceByMemo(inv.memoCode).status, 'PAID');
    assert.equal(store.getCursor(WALLET_A), null);
    assert.equal(store.getCursor(WALLET_B), '5');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('horizon scan: a 429 rate limit leaves cursor and state unchanged', async () => {
  const dir = tmpDir('sf200-hor-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    const inv = createInvoice(store, {
      customer: 'Rate', amount: '10', asset: 'USDC', dueDate: '2026-12-31', receivingWallet: WALLET_A,
    }, { usdcIssuer: USDC_ISSUER });
    const before = JSON.stringify(store.data);
    const summary = await withFetchMock(
      async () => textRes('rate limited', { ok: false, status: 429 }),
      async () => scanWallets(store, { horizonUrl: 'https://h.example', logger: null }),
    );
    assert.equal(summary.errors.length, 1);
    assert.match(summary.errors[0].message, /Horizon 429/);
    assert.equal(summary.applied, 0);
    assert.equal(store.getCursor(WALLET_A), null);
    assert.equal(store.getInvoiceByMemo(inv.memoCode).status, 'UNPAID');
    assert.equal(JSON.stringify(store.data), before);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('horizon scan: a full 50-record page applies in one scan and advances the cursor', async () => {
  const dir = tmpDir('sf200-hor-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    const inv = createInvoice(store, {
      customer: 'BigPage', amount: '100', asset: 'USDC', dueDate: '2026-12-31', receivingWallet: WALLET_A,
    }, { usdcIssuer: USDC_ISSUER });
    const records = Array.from({ length: 50 }, (_, i) => ({
      type: 'payment', from: 'GPAYER', to: WALLET_A, amount: '2.0000000',
      asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: USDC_ISSUER,
      transaction_hash: `tx-page-${i}`, paging_token: String(i + 1),
      transaction: { memo: inv.memoCode },
    }));
    const summary = await withFetchMock(
      async () => jsonRes({ _embedded: { records } }),
      async () => scanWallets(store, { horizonUrl: 'https://h.example', logger: null }),
    );
    assert.equal(summary.checked, 50);
    assert.equal(summary.applied, 50);
    assert.equal(store.getCursor(WALLET_A), '50');
    assert.equal(store.getInvoiceByMemo(inv.memoCode).status, 'PAID');
    assert.equal(store.getInvoiceByMemo(inv.memoCode).payments.length, 50);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('horizon scan: the next scan passes the cursor and picks up the next page', async () => {
  const dir = tmpDir('sf200-hor-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    const inv = createInvoice(store, {
      customer: 'Paged', amount: '4', asset: 'USDC', dueDate: '2026-12-31', receivingWallet: WALLET_A,
    }, { usdcIssuer: USDC_ISSUER });
    const rec = (i, amount) => ({
      type: 'payment', from: 'GPAYER', to: WALLET_A, amount,
      asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: USDC_ISSUER,
      transaction_hash: `tx-pg2-${i}`, paging_token: String(i),
      transaction: { memo: inv.memoCode },
    });
    const page1 = [rec(1, '2.0000000')];
    const page2 = [rec(2, '2.0000000')];
    const seenCursors = [];
    await withFetchMock(async (url) => {
      const u = new URL(String(url));
      seenCursors.push(u.searchParams.get('cursor'));
      return jsonRes({ _embedded: { records: seenCursors[seenCursors.length - 1] ? page2 : page1 } });
    }, async () => {
      const s1 = await scanWallets(store, { horizonUrl: 'https://h.example', logger: null });
      assert.equal(s1.applied, 1);
      assert.equal(store.getCursor(WALLET_A), '1');
      const s2 = await scanWallets(store, { horizonUrl: 'https://h.example', logger: null });
      assert.equal(s2.applied, 1);
      assert.equal(store.getCursor(WALLET_A), '2');
    });
    assert.deepEqual(seenCursors, [null, '1']);
    assert.equal(store.getInvoiceByMemo(inv.memoCode).status, 'PAID');
    assert.equal(store.listPayments().length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('horizon scan: a page mixing fresh and already-known records counts duplicates, still advances', async () => {
  const dir = tmpDir('sf200-hor-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    const inv = createInvoice(store, {
      customer: 'Mixed', amount: '2', asset: 'USDC', dueDate: '2026-12-31', receivingWallet: WALLET_A,
    }, { usdcIssuer: USDC_ISSUER });
    const mk = (i) => ({
      type: 'payment', from: 'GPAYER', to: WALLET_A, amount: '1.0000000',
      asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: USDC_ISSUER,
      transaction_hash: `tx-mix-${i}`, paging_token: String(i),
      transaction: { memo: inv.memoCode },
    });
    // Pre-ingest records 1..48 so only 49,50 are fresh on the scan.
    for (let i = 1; i <= 48; i++) {
      store.addPayment(normalizeHorizonPayment(mk(i)));
    }
    const records = Array.from({ length: 50 }, (_, i) => mk(i + 1));
    const summary = await withFetchMock(
      async () => jsonRes({ _embedded: { records } }),
      async () => scanWallets(store, { horizonUrl: 'https://h.example', logger: null }),
    );
    assert.equal(summary.applied, 2);
    assert.equal(summary.duplicates, 48);
    assert.equal(store.getCursor(WALLET_A), '50');
    assert.equal(store.getInvoiceByMemo(inv.memoCode).status, 'PAID');
    assert.equal(store.listPayments().length, 50);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('horizon scan: an empty records page leaves the cursor alone', async () => {
  const dir = tmpDir('sf200-hor-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    store.addWallet(WALLET_A);
    store.setCursor(WALLET_A, '42');
    const summary = await withFetchMock(
      async () => jsonRes({ _embedded: { records: [] } }),
      async () => scanWallets(store, { horizonUrl: 'https://h.example', logger: null }),
    );
    assert.equal(summary.checked, 0);
    assert.equal(summary.errors.length, 0);
    assert.equal(store.getCursor(WALLET_A), '42');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('horizon scan: a page of only non-payment records still advances the cursor', async () => {
  const dir = tmpDir('sf200-hor-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    store.addWallet(WALLET_A);
    const summary = await withFetchMock(
      async () => jsonRes({ _embedded: { records: [{ type: 'create_account', paging_token: '9' }] } }),
      async () => scanWallets(store, { horizonUrl: 'https://h.example', logger: null }),
    );
    assert.equal(summary.checked, 0);
    assert.equal(summary.applied, 0);
    assert.equal(store.getCursor(WALLET_A), '9');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('horizon scan: cursor rewind + re-scan changes nothing (all duplicates)', async () => {
  const dir = tmpDir('sf200-hor-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    const inv = createInvoice(store, {
      customer: 'Rewind', amount: '2', asset: 'USDC', dueDate: '2026-12-31', receivingWallet: WALLET_A,
    }, { usdcIssuer: USDC_ISSUER });
    const records = [1, 2].map((i) => ({
      type: 'payment', from: 'GPAYER', to: WALLET_A, amount: '1.0000000',
      asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: USDC_ISSUER,
      transaction_hash: `tx-rw-${i}`, paging_token: String(i),
      transaction: { memo: inv.memoCode },
    }));
    const scanOnce = () => withFetchMock(
      async () => jsonRes({ _embedded: { records } }),
      () => scanWallets(store, { horizonUrl: 'https://h.example', logger: null }),
    );
    const s1 = await scanOnce();
    assert.equal(s1.applied, 2);
    store.setCursor(WALLET_A, '0'); // simulate a cursor rewind
    const s2 = await scanOnce();
    assert.equal(s2.applied, 0);
    assert.equal(s2.duplicates, 2);
    const after = JSON.parse(JSON.stringify(store.data));
    assert.equal(after.invoices[0].receivedAmount, '2.0');
    assert.equal(after.payments.length, 2);
    assert.equal(after.cursors[WALLET_A], '2');
    assert.equal(store.getInvoiceByMemo(inv.memoCode).status, 'PAID');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('horizon scan: the same page served 3 times applies exactly once', async () => {
  const dir = tmpDir('sf200-hor-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    const inv = createInvoice(store, {
      customer: 'Thrice', amount: '1', asset: 'USDC', dueDate: '2026-12-31', receivingWallet: WALLET_A,
    }, { usdcIssuer: USDC_ISSUER });
    const records = [{
      type: 'payment', from: 'GPAYER', to: WALLET_A, amount: '1.0000000',
      asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: USDC_ISSUER,
      transaction_hash: 'tx-3x', paging_token: '1',
      transaction: { memo: inv.memoCode },
    }];
    const scanOnce = () => withFetchMock(
      async () => jsonRes({ _embedded: { records } }),
      () => scanWallets(store, { horizonUrl: 'https://h.example', logger: null }),
    );
    await scanOnce();
    const s2 = await scanOnce();
    const s3 = await scanOnce();
    assert.equal(s2.applied + s3.applied, 0);
    assert.equal(store.listPayments().length, 1);
    assert.equal(store.getInvoiceByMemo(inv.memoCode).payments.length, 1);
    assert.equal(store.getInvoiceByMemo(inv.memoCode).receivedAmount, '1.0');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('horizon scan: path_payment_strict_receive with the right memo applies', async () => {
  const dir = tmpDir('sf200-hor-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    const inv = createInvoice(store, {
      customer: 'PathPay', amount: '7', asset: 'XLM', dueDate: '2026-12-31', receivingWallet: WALLET_A,
    }, { usdcIssuer: USDC_ISSUER });
    const summary = await withFetchMock(
      async () => jsonRes({ _embedded: { records: [{
        type: 'path_payment_strict_receive', from: 'GPAYER', to: WALLET_A, amount: '7.0000000',
        asset_type: 'native', transaction_hash: 'tx-path-1', paging_token: '3',
        transaction: { memo: inv.memoCode },
      }] } }),
      async () => scanWallets(store, { horizonUrl: 'https://h.example', logger: null }),
    );
    assert.equal(summary.applied, 1);
    assert.equal(store.getInvoiceByMemo(inv.memoCode).status, 'PAID');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('horizon scan: object-form memo {value} applies through the scan path', async () => {
  const dir = tmpDir('sf200-hor-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    const inv = createInvoice(store, {
      customer: 'ObjMemo', amount: '3', asset: 'XLM', dueDate: '2026-12-31', receivingWallet: WALLET_A,
    }, { usdcIssuer: USDC_ISSUER });
    const summary = await withFetchMock(
      async () => jsonRes({ _embedded: { records: [{
        type: 'payment', from: 'GPAYER', to: WALLET_A, amount: '3.0000000',
        asset_type: 'native', transaction_hash: 'tx-objmemo', paging_token: '2',
        transaction: { memo: { value: inv.memoCode } },
      }] } }),
      async () => scanWallets(store, { horizonUrl: 'https://h.example', logger: null }),
    );
    assert.equal(summary.applied, 1);
    assert.equal(store.getInvoiceByMemo(inv.memoCode).status, 'PAID');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('horizon: credit_alphanum12 asset records normalize with their 12-char code', () => {
  const p = normalizeHorizonPayment({
    type: 'payment', from: 'GFROM', to: WALLET_A, amount: '5.0000000',
    asset_type: 'credit_alphanum12', asset_code: 'TESTASSET12', asset_issuer: USDC_ISSUER,
    transaction_hash: 'h12', paging_token: '12', transaction: { memo: 'SF-ABC234' },
  });
  assert.deepEqual(p.asset, { code: 'TESTASSET12', issuer: USDC_ISSUER });
  const inv = makeInvoice({ asset: { code: 'TESTASSET12', issuer: USDC_ISSUER } });
  const out = reconcile([inv], [p]);
  assert.equal(out.invoices[0].status, 'PARTIAL');
});

test('horizon: transaction with memo_type "none" yields an empty memo', () => {
  const p = normalizeHorizonPayment({
    type: 'payment', from: 'GFROM', to: WALLET_A, amount: '1.0000000',
    asset_type: 'native', transaction_hash: 'hnone', paging_token: '1',
    transaction: { memo_type: 'none' },
  });
  assert.equal(p.memo, '');
});

test('horizon scan: an XLM payment to a USDC invoice lands in unmatched', async () => {
  const dir = tmpDir('sf200-hor-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    const inv = createInvoice(store, {
      customer: 'AssetGap', amount: '5', asset: 'USDC', dueDate: '2026-12-31', receivingWallet: WALLET_A,
    }, { usdcIssuer: USDC_ISSUER });
    const summary = await withFetchMock(
      async () => jsonRes({ _embedded: { records: [{
        type: 'payment', from: 'GPAYER', to: WALLET_A, amount: '5.0000000',
        asset_type: 'native', transaction_hash: 'tx-asset-gap', paging_token: '4',
        transaction: { memo: inv.memoCode },
      }] } }),
      async () => scanWallets(store, { horizonUrl: 'https://h.example', logger: null }),
    );
    assert.equal(summary.unmatched, 1);
    assert.equal(store.getInvoiceByMemo(inv.memoCode).status, 'UNPAID');
    assert.deepEqual(store.listUnmatchedTxIds(), ['tx-asset-gap']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('horizon scan: a wallet whose page fails JSON decode is recorded as an error, scan continues', async () => {
  const dir = tmpDir('sf200-hor-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    store.addWallet(WALLET_A);
    store.addWallet(WALLET_B);
    let bServed = false;
    const summary = await withFetchMock(async (url) => {
      if (String(url).includes(WALLET_A)) {
        return { ok: true, status: 200, json: async () => { throw new Error('bad json body'); } };
      }
      bServed = true;
      return jsonRes({ _embedded: { records: [] } });
    }, async () => scanWallets(store, { horizonUrl: 'https://h.example', logger: null }));
    assert.equal(bServed, true);
    assert.equal(summary.errors.length, 1);
    assert.match(summary.errors[0].message, /bad json body/);
    assert.equal(summary.errors[0].wallet, WALLET_A);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ===========================================================================
// G. reports (16)

test('report: totals sum equals invoice count over 20 randomized rounds', () => {
  for (let round = 0; round < 20; round++) {
    const invoices = [];
    const payments = [];
    for (let i = 0; i < 6; i++) {
      const memo = memoOf(round * 61 + i + 500);
      const amount = money.fromStroops(BigInt(3 + i + round) * 10000000n);
      const inv = makeInvoice({ id: `r-${round}-${i}`, memoCode: memo, amount, asset: i % 2 ? XLM : USDC });
      invoices.push(inv);
      const mode = (round + i) % 4;
      if (mode === 1) payments.push(makePayment({ txId: `rp-${round}-${i}`, memo, asset: inv.asset, amount: money.fromStroops(money.toStroops(amount) / 3n) }));
      else if (mode === 2) payments.push(makePayment({ txId: `rp-${round}-${i}`, memo, asset: inv.asset, amount }));
      else if (mode === 3) payments.push(makePayment({ txId: `rp-${round}-${i}`, memo, asset: inv.asset, amount: money.fromStroops(money.toStroops(amount) + 2n) }));
    }
    payments.push(makePayment({ txId: `ru-${round}`, memo: 'SF-NOPE00' }));
    const out = reconcile(invoices, payments);
    const report = buildReport(out.invoices, out.unmatched);
    const sum = Object.values(report.summary.totals).reduce((a, b) => a + b, 0);
    assert.equal(sum, 6, `round ${round}`);
    assert.equal(report.summary.invoiceCount, 6);
    assert.equal(report.summary.unmatchedPaymentCount, 1);
  }
});

test('report: every hostile CSV row still parses to exactly 13 columns', () => {
  const customers = ['=cmd(a)', '+1', '-2', '@x', 'comma, here', 'quote " inside', 'semi;colon', 'pipe|bar'];
  const invoices = customers.map((customer, i) => makeInvoice({ memoCode: `SF-H${i}`, customer, payments: [] }));
  const rows = parseCsv(buildCsv(invoices));
  assert.equal(rows.length, customers.length + 1);
  assert.equal(rows[0].length, 13);
  for (let i = 0; i < customers.length; i++) {
    const fields = rows[i + 1];
    assert.equal(fields.length, 13, `row ${i}: ${JSON.stringify(fields)}`);
    const formula = /^[=+\-@\t\r]/.test(customers[i]);
    assert.equal(fields[1], formula ? `'${customers[i]}` : customers[i], `row ${i}`);
  }
});

test('report: a carriage-return-prefixed customer is formula-neutralized and quoted', () => {
  const csv = buildCsv([makeInvoice({ memoCode: 'SF-CR99', customer: '\rSUM(1)' })]);
  const line = csv.trimEnd().split('\r\n')[1];
  const expected = '"' + "'" + '\r' + 'SUM(1)' + '"';
  assert.ok(line.includes(expected), JSON.stringify(line));
});

test('report: a quote-only customer is fully escaped', () => {
  const csv = buildCsv([makeInvoice({ memoCode: 'SF-QT99', customer: '"' })]);
  const line = csv.trimEnd().split('\r\n')[1];
  assert.ok(line.includes(',"""",'), JSON.stringify(line));
});

test('report: amount and status columns are never formula-prefixed', () => {
  const invoices = [
    makeInvoice({ memoCode: 'SF-N1', status: 'PAID', receivedAmount: '100.0', payments: [{}] }),
    makeInvoice({ memoCode: 'SF-N2', status: 'PARTIAL', receivedAmount: '40.0', payments: [{}, {}] }),
    makeInvoice({ memoCode: 'SF-N3', status: 'UNPAID', receivedAmount: '0.0', payments: [] }),
    makeInvoice({ memoCode: 'SF-N4', status: 'OVERPAID', receivedAmount: '9.0', payments: [{}] }),
  ];
  const rows = parseCsv(buildCsv(invoices)).slice(1);
  for (const fields of rows) {
    assert.match(fields[2], /^\d/); // amount
    assert.match(fields[3], /^(XLM|USDC)$/); // asset
    assert.match(fields[4], /^(UNPAID|PARTIAL|PAID|OVERPAID)$/); // status
    assert.match(fields[5], /^\d/); // received
    assert.match(fields[6], /^\d+$/); // payment count
    assert.match(fields[7], /^\d{4}-\d{2}-\d{2}$/); // due date
    assert.match(fields[8], /^G[A-Z2-7]{55}$/); // wallet
  }
});

test('report: hostile svg/onload memo in unmatched payments is escaped in HTML', () => {
  const html = buildHtml(buildReport([], [makePayment({
    txId: 'tx-svg', from: 'GFROM', amount: '1.0', asset: XLM, memo: '<svg/onload=alert(1)>',
  })]));
  assert.ok(!html.includes('<svg/onload'));
  assert.ok(html.includes('&lt;svg/onload=alert(1)&gt;'));
});

test('report: an unmatched payment with an empty memo shows the (none) placeholder', () => {
  const html = buildHtml(buildReport([], [makePayment({ txId: 'tx-nomemo', memo: '' })]));
  assert.ok(html.includes('<em>(none)</em>'));
});

test('report: short txId and short from render with ellipsis without crashing', () => {
  const html = buildHtml(buildReport([], [makePayment({ txId: 'tiny', from: 'G' })]));
  assert.ok(html.includes('tiny...'));
  assert.ok(html.includes('G...'));
});

test('report: double quotes in the customer become &quot; in HTML', () => {
  const html = buildHtml(buildReport([makeInvoice({ memoCode: 'SF-DQ99', customer: 'say "hi" now' })], []));
  assert.ok(html.includes('say &quot;hi&quot; now'));
  assert.ok(!html.includes('say "hi" now'));
});

test('report: HTML output is a complete document (DOCTYPE, lang, title)', () => {
  const html = buildHtml(buildReport([], []));
  assert.ok(html.startsWith('<!DOCTYPE html>'));
  assert.match(html, /<html lang="en">/);
  assert.match(html, /<title>SettleFlow Settlement Report<\/title>/);
});

test('report: unmatchedPayments are passed through intact', () => {
  const unmatched = [
    makePayment({ txId: 'u1', memo: 'SF-NOPE00' }),
    makePayment({ txId: 'u2', memo: 'other' }),
  ];
  const report = buildReport([], unmatched);
  assert.equal(report.unmatchedPayments.length, 2);
  assert.deepEqual(report.unmatchedPayments.map((p) => p.txId), ['u1', 'u2']);
  assert.equal(report.summary.unmatchedPaymentCount, 2);
});

test('report: generatedAt is a parseable UTC ISO timestamp', () => {
  for (let i = 0; i < 5; i++) {
    const { generatedAt } = buildReport([], []);
    assert.ok(!Number.isNaN(Date.parse(generatedAt)));
    assert.match(generatedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/);
  }
});

test('report: an empty customer yields an empty CSV field, row still 13 columns', () => {
  const rows = parseCsv(buildCsv([makeInvoice({ memoCode: 'SF-EMP99', customer: '' })]));
  assert.equal(rows.length, 2);
  assert.equal(rows[1].length, 13);
  assert.equal(rows[1][1], '');
});

test('report: badge CSS classes exist for all four statuses', () => {
  const html = buildHtml(buildReport([
    makeInvoice({ memoCode: 'SF-B1', status: 'PAID' }),
    makeInvoice({ memoCode: 'SF-B2', status: 'PARTIAL' }),
    makeInvoice({ memoCode: 'SF-B3', status: 'OVERPAID' }),
    makeInvoice({ memoCode: 'SF-B4', status: 'UNPAID' }),
  ], []));
  for (const cls of ['badge paid', 'badge partial', 'badge overpaid', 'badge unpaid']) {
    assert.ok(html.includes(`class="${cls}"`), cls);
  }
});

test('report: an embedded newline in a customer stays inside one quoted CSV cell', () => {
  const csv = buildCsv([makeInvoice({ memoCode: 'SF-NL99', customer: 'line1\nline2' })]);
  const rows = parseCsv(csv);
  assert.equal(rows.length, 2); // header + exactly ONE logical row
  assert.equal(rows[1].length, 13);
  assert.equal(rows[1][1], 'line1\nline2');
  assert.equal(rows[1][0], 'SF-NL99');
});

test('report: CSV includes invoice details, status, amounts and every payment tx hash', () => {
  const tx1 = 'a'.repeat(64);
  const tx2 = 'b'.repeat(64);
  const inv = makeInvoice({
    memoCode: 'SF-CSVH22',
    customer: 'CSV Export Co',
    amount: '10.0',
    asset: USDC,
    status: 'PARTIAL',
    receivedAmount: '4.0',
    dueDate: '2026-12-31',
    receivingWallet: WALLET_A,
    payments: [{ txId: tx1 }, { txId: tx2 }],
  });
  const rows = parseCsv(buildCsv([inv]));
  assert.equal(rows.length, 2);
  const fields = Object.fromEntries(rows[0].map((name, i) => [name, rows[1][i]]));
  assert.equal(fields.memo_code, 'SF-CSVH22');
  assert.equal(fields.customer, 'CSV Export Co');
  assert.equal(fields.amount, '10.0');
  assert.equal(fields.asset, 'USDC');
  assert.equal(fields.status, 'PARTIAL');
  assert.equal(fields.received_amount, '4.0');
  assert.equal(fields.payment_count, '2');
  assert.equal(fields.due_date, '2026-12-31');
  assert.equal(fields.receiving_wallet, WALLET_A);
  assert.equal(fields.payment_tx_hashes, `${tx1};${tx2}`);
  const hostile = buildCsv([makeInvoice({ payments: [{ txId: '=SUM(A1)' }] })]);
  assert.ok(hostile.includes("'=SUM(A1)"), hostile);
});

test('report: invoice payment entries redact memo and asset (txId/from/amount/time only)', () => {
  const inv = makeInvoice({
    payments: [makePayment({ txId: 'tx-redact', memo: 'SF-ABC234', ledgerCreatedAt: '2026-12-02T00:00:00Z' })],
  });
  const report = buildReport([inv], []);
  assert.deepEqual(Object.keys(report.invoices[0].payments[0]), ['txId', 'from', 'amount', 'ledgerCreatedAt']);
  assert.equal(report.invoices[0].payments[0].memo, undefined);
  assert.equal(report.invoices[0].payments[0].asset, undefined);
});

// ===========================================================================
// H. attestation hashes (12)

test('attest: invoiceHash ignores id/createdAt/status/receivedAmount/receivingWallet', () => {
  const base = makeInvoice();
  const h = attest.invoiceHash(base);
  assert.equal(attest.invoiceHash(makeInvoice({
    id: 'other-id', createdAt: '1999-01-01T00:00:00.000Z', status: 'PARTIAL',
    receivedAmount: '1.0', receivingWallet: WALLET_B,
  })), h);
  assert.notEqual(attest.invoiceHash(makeInvoice({ memoCode: 'SF-OTHER9' })), h);
  assert.notEqual(attest.invoiceHash(makeInvoice({ customer: 'Different' })), h);
  assert.notEqual(attest.invoiceHash(makeInvoice({ amount: '100.0000001' })), h);
  assert.notEqual(attest.invoiceHash(makeInvoice({ dueDate: '2026-12-30' })), h);
});

test('attest: invoiceHash is sensitive to payment array order', () => {
  const p1 = makePayment({ txId: 'o1', amount: '60' });
  const p2 = makePayment({ txId: 'o2', amount: '40' });
  const a = makeInvoice({ payments: [p1, p2] });
  const b = makeInvoice({ payments: [p2, p1] });
  assert.notEqual(attest.invoiceHash(a), attest.invoiceHash(b));
});

test('attest: reportHash derives from payments, ignoring the stored status field', () => {
  const payments = [makePayment({ txId: 'rh1', amount: '60' }), makePayment({ txId: 'rh2', amount: '40' })];
  const a = makeInvoice({ payments, status: 'PARTIAL', receivedAmount: '60.0' });
  const b = makeInvoice({ payments, status: 'PAID', receivedAmount: '100.0' });
  assert.equal(attest.reportHash(a), attest.reportHash(b));
  assert.equal(attest.canonicalReportRecord(a).status, 'Paid');
});

test('attest: reportHash differs across all four statuses', () => {
  const mk = (payments) => makeInvoice({ amount: '10', payments });
  const hashes = new Set([
    attest.reportHash(mk([])),
    attest.reportHash(mk([makePayment({ txId: 's1', amount: '5' })])),
    attest.reportHash(mk([makePayment({ txId: 's2', amount: '10' })])),
    attest.reportHash(mk([makePayment({ txId: 's3', amount: '10.0000001' })])),
  ]);
  assert.equal(hashes.size, 4);
});

test('attest: XLM vs USDC invoices hash differently for identical amounts', () => {
  const xlm = makeInvoice({ asset: XLM, payments: [makePayment({ txId: 'xa', amount: '5', asset: XLM })] });
  const usdc = makeInvoice({ asset: USDC, payments: [makePayment({ txId: 'ua', amount: '5' })] });
  assert.notEqual(attest.invoiceHash(xlm), attest.invoiceHash(usdc));
});

test('attest: no-payments vs one-payment invoiceHash differ; empty vs empty equal', () => {
  const empty = makeInvoice({ payments: [] });
  assert.equal(attest.invoiceHash(empty), attest.invoiceHash(makeInvoice({ payments: [] })));
  assert.notEqual(attest.invoiceHash(empty), attest.invoiceHash(makeInvoice({
    payments: [makePayment({ txId: 'pp', amount: '0.0000001' })],
  })));
});

test('attest: canonicalJson handles empty containers and nested empties', () => {
  assert.equal(attest.canonicalJson({}), '{}');
  assert.equal(attest.canonicalJson([]), '[]');
  assert.equal(attest.canonicalJson({ a: {}, b: [] }), '{"a":{},"b":[]}');
  assert.equal(attest.canonicalJson({ a: [{}, null] }), '{"a":[{},null]}');
});

test('attest: canonicalJson encodes numbers, negatives and unicode deterministically', () => {
  assert.equal(attest.canonicalJson({ n: -1.5, z: 0, big: 1e21 }), '{"big":1e+21,"n":-1.5,"z":0}');
  assert.equal(attest.canonicalJson({ k: '溌' }), '{"k":"溌"}');
  assert.equal(attest.canonicalJson({ x: 'a\\b"c' }), '{"x":"a\\\\b\\"c"}');
});

test('attest: dueDateToUnix century rules - 2100-02-28 valid, 2400-02-29 valid', () => {
  assert.equal(attest.dueDateToUnix('2100-02-28'), attest.dueDateToUnix('2100-02-27') + 86400n);
  assert.ok(attest.dueDateToUnix('2400-02-29') > 0n);
  assert.throws(() => attest.dueDateToUnix('2100-02-29'), /bad dueDate/);
});

test('attest: dueDateToUnix day arithmetic is exactly 86400 seconds', () => {
  const a = attest.dueDateToUnix('2026-03-01');
  const b = attest.dueDateToUnix('2026-02-28');
  const c = attest.dueDateToUnix('2026-12-31');
  const d = attest.dueDateToUnix('2026-01-01');
  assert.equal(a - b, 86400n);
  assert.equal(c - d, 364n * 86400n);
});

test('attest: dueDateToUnix known vector 2000-01-01 = 946684800', () => {
  assert.equal(attest.dueDateToUnix('2000-01-01'), 946684800n);
  assert.equal(attest.dueDateToUnix('1970-01-02'), 86400n);
});

test('attest: README-documented commitment hashes recompute exactly', () => {
  const seed = JSON.parse(fs.readFileSync(path.join(ROOT, 'seed', 'demo-store.json'), 'utf8'));
  const inv = seed.invoices.find((i) => i.memoCode === 'SF-KTBXNV');
  assert.equal(attest.invoiceHash(inv), '84c632745781162189ffa3e7c33798cad5a8e5902566126d81c17f6a970d5efe');
  assert.equal(attest.reportHash(inv), 'c5d761a276daedf6df363d2678007f77a74e20e3dad49d823062abed54f87851');
});

// ===========================================================================
// I. config (5)

const CONFIG_ENV_KEYS = [
  'HORIZON_URL', 'SOROBAN_RPC_URL', 'USDC_ISSUER', 'PORT', 'WATCH_WALLETS',
  'DATA_DIR', 'STORE_FILE', 'DEMO_SEED', 'SEED_FILE', 'SETTLEMENT_CONTRACT_ID', 'NODE_ENV',
  'CROSSCHAIN_IRIS_URL', 'CCTP_FORWARDER_CONTRACT_ID', 'CROSSCHAIN_RELAYER_SECRET',
  'INTENT_SECRET', 'MERCHANT_TOKENS', 'SOROBAN_OPERATOR_SECRET', 'DATABASE_URL',
];

function withFreshConfig(setup, check) {
  const saved = {};
  for (const k of CONFIG_ENV_KEYS) saved[k] = process.env[k];
  const origCwd = process.cwd();
  const configPath = require.resolve('../server/config');
  const savedCache = require.cache[configPath];
  const dir = tmpDir('sf200-config-');
  try {
    for (const k of CONFIG_ENV_KEYS) delete process.env[k];
    setup(dir);
    process.chdir(dir);
    delete require.cache[configPath];
    const cfg = require('../server/config');
    return check(cfg);
  } finally {
    process.chdir(origCwd);
    for (const k of CONFIG_ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    if (savedCache) require.cache[configPath] = savedCache;
    else delete require.cache[configPath];
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('config: duplicate keys in .env - the last one wins', () => {
  withFreshConfig((dir) => {
    fs.writeFileSync(path.join(dir, '.env'), 'PORT=1111\nPORT=2222\n');
  }, (cfg) => {
    assert.equal(cfg.PORT, '2222');
  });
});

test('config: an empty .env value falls back to the default', () => {
  withFreshConfig((dir) => {
    fs.writeFileSync(path.join(dir, '.env'), 'PORT=\nHORIZON_URL=https://from-file.test\n');
  }, (cfg) => {
    assert.equal(cfg.PORT, '3000');
    assert.equal(cfg.HORIZON_URL, 'https://from-file.test');
  });
});

test('config: keys outside DEFAULTS are ignored', () => {
  withFreshConfig((dir) => {
    fs.writeFileSync(path.join(dir, '.env'), 'UNKNOWN_KEY=whatever\nPORT=4321\n');
  }, (cfg) => {
    assert.equal(cfg.PORT, '4321');
    assert.equal(cfg.UNKNOWN_KEY, undefined);
    for (const key of Object.keys(cfg)) {
      if (key !== 'isTest') assert.ok(CONFIG_ENV_KEYS.includes(key) || key === 'SEED_FILE', `unexpected key ${key}`);
    }
  });
});

test('config: a UTF-8 BOM at the start of .env does not break parsing', () => {
  withFreshConfig((dir) => {
    fs.writeFileSync(path.join(dir, '.env'), '\uFEFFPORT=4321\n');
  }, (cfg) => {
    assert.equal(cfg.PORT, '4321');
  });
});

test('config: every exported value is a string (except the isTest boolean)', () => {
  withFreshConfig(() => {}, (cfg) => {
    for (const [key, value] of Object.entries(cfg)) {
      if (key === 'isTest') assert.equal(typeof value, 'boolean');
      else assert.equal(typeof value, 'string', key);
    }
  });
});

// ===========================================================================
// J. stellar tx helpers (10)

test('stellar: text memo of 28 bytes builds, 29 bytes is rejected', () => {
  const kp = sdk.Keypair.random();
  const { xdr } = stellar.buildPaymentTx({
    secret: kp.secret(), destination: WALLET_B, asset: XLM,
    amount: '1', memo: 'x'.repeat(28), sequence: '1',
  });
  assert.ok(typeof xdr === 'string' && xdr.length > 0);
  assert.throws(() => stellar.buildPaymentTx({
    secret: kp.secret(), destination: WALLET_B, asset: XLM,
    amount: '1', memo: 'x'.repeat(29), sequence: '1',
  }), /max 28 bytes/);
});

test('stellar: an invalid destination is rejected by the builder', () => {
  const kp = sdk.Keypair.random();
  assert.throws(() => stellar.buildPaymentTx({
    secret: kp.secret(), destination: 'NOTAKEY', asset: XLM, amount: '1', memo: 'SF-ABC234', sequence: '1',
  }), /destination is invalid/);
});

test('stellar: an invalid secret key is rejected before any network use', () => {
  assert.throws(() => stellar.buildPaymentTx({
    secret: 'NOTASECRET', destination: WALLET_B, asset: XLM, amount: '1', memo: 'SF-ABC234', sequence: '1',
  }), /invalid encoded string length/);
});

test('stellar: tx amounts reject "+" prefixes and trailing dots (unlike the money layer)', () => {
  const kp = sdk.Keypair.random();
  for (const bad of ['+12.5', '12.', '12.50000000']) {
    assert.throws(() => stellar.buildPaymentTx({
      secret: kp.secret(), destination: WALLET_B, asset: XLM, amount: bad, memo: 'm', sequence: '1',
    }), /bad amount for tx/, bad);
  }
});

test('stellar: the minimal stroop amount 0.0000001 builds and decodes back', () => {
  const kp = sdk.Keypair.random();
  const { xdr } = stellar.buildPaymentTx({
    secret: kp.secret(), destination: WALLET_B, asset: XLM,
    amount: '0.0000001', memo: 'SF-ABC234', sequence: '3',
  });
  const op = sdk.TransactionBuilder.fromXDR(xdr, sdk.Networks.TESTNET).operations[0];
  assert.equal(op.amount, '0.0000001');
});

test('stellar: a trustline tx with limit "0" builds (the removal form)', () => {
  const kp = sdk.Keypair.random();
  const { xdr } = stellar.buildTrustlineTx({
    secret: kp.secret(), asset: USDC, limit: '0', sequence: '9',
  });
  const op = sdk.TransactionBuilder.fromXDR(xdr, sdk.Networks.TESTNET).operations[0];
  assert.equal(op.type, 'changeTrust');
  assert.equal(op.limit, '0.0000000');
});

test('stellar: a 12-character asset code builds with its issuer', () => {
  const kp = sdk.Keypair.random();
  const { xdr } = stellar.buildTrustlineTx({
    secret: kp.secret(), asset: { code: 'TESTASSET12', issuer: USDC_ISSUER }, limit: '5', sequence: '2',
  });
  const op = sdk.TransactionBuilder.fromXDR(xdr, sdk.Networks.TESTNET).operations[0];
  assert.equal(op.line.getCode(), 'TESTASSET12');
  assert.equal(op.line.getIssuer(), USDC_ISSUER);
});

test('stellar: an insecure http:// RPC URL is rejected unless allowHttp is set', () => {
  assert.throws(() => soroban.rpcServer('http://localhost:8080'), /insecure Soroban RPC/);
});

test('stellar: waitForTx propagates non-404 Horizon errors instead of timing out', async () => {
  await withFetchMock(async () => textRes('boom', { ok: false, status: 500 }), async () => {
    await assert.rejects(
      () => stellar.waitForTx('https://h.example', 'tx-err', { timeoutMs: 500, intervalMs: 1 }),
      /Horizon GET .* -> 500/,
    );
  });
});

test('stellar: submitTx with an OK status but invalid JSON throws SyntaxError', async () => {
  await withFetchMock(async () => ({ ok: true, status: 200, text: async () => '{not-json' }), async () => {
    await assert.rejects(() => stellar.submitTx('https://h.example', 'XDR'), SyntaxError);
  });
});

// ===========================================================================
// K. wallet provisioning (4)

test('wallets: parseEnvFile returns empty values and last-wins on duplicates', () => {
  const dir = tmpDir('sf200-wallets-');
  try {
    const file = path.join(dir, '.env');
    fs.writeFileSync(file, 'EMPTY=\nDUP=first\nDUP=second\n');
    const parsed = wallets.parseEnvFile(file);
    assert.equal(parsed.EMPTY, '');
    assert.equal(parsed.DUP, 'second');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('wallets: generated role keys are valid ed25519 public keys', () => {
  const dir = tmpDir('sf200-wallets-');
  try {
    const { roles } = wallets.ensureWallets(path.join(dir, '.env'));
    for (const role of wallets.ROLES) {
      assert.ok(sdk.StrKey.isValidEd25519PublicKey(roles[role].publicKey), role);
      assert.match(roles[role].publicKey, /^G[A-Z2-7]{55}$/);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('wallets: the auto-generated block marker is written exactly once', () => {
  const dir = tmpDir('sf200-wallets-');
  try {
    const file = path.join(dir, '.env');
    wallets.ensureWallets(file);
    wallets.ensureWallets(file);
    const content = fs.readFileSync(file, 'utf8');
    assert.equal((content.match(/# --- SettleFlow Step 2 wallets \(auto-generated\) ---/g) || []).length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('wallets: ROLES is the stable four-role proof set', () => {
  assert.deepEqual(wallets.ROLES, ['MERCHANT1', 'MERCHANT2', 'PAYER1', 'PAYER2']);
  assert.equal(new Set(wallets.ROLES).size, 4);
});

// ===========================================================================
// L. soroban helpers (4)

test('soroban: pollTransaction times out on persistent NOT_FOUND status', async () => {
  await assert.rejects(
    () => soroban.pollTransaction({ getTransaction: async () => ({ status: 'NOT_FOUND' }) }, 'h-notfound', { timeoutMs: -1 }),
    /timeout waiting for tx h-notfound/,
  );
});

test('soroban: invoke without a keypair throws before touching the network', async () => {
  const fakeClient = {
    noop: async () => ({ signAndSend: async () => ({ hash: 'never' }), result: null }),
  };
  await assert.rejects(() => soroban.invoke(fakeClient, 'noop', {}, {}), /publicKey/);
});

test('soroban: nodeSigner rejects an undefined keypair explicitly', () => {
  assert.throws(() => soroban.nodeSigner(undefined), /publicKey/);
  assert.throws(() => soroban.nodeSigner(null), /publicKey/);
});

test('soroban: module surface exposes every Step 3 helper offline', () => {
  for (const fn of [
    'nodeSigner', 'rpcServer', 'clientFromWasm', 'clientFromContractId', 'sentHash',
    'uploadWasm', 'deployContract', 'invoke', 'read', 'pollTransaction',
  ]) {
    assert.equal(typeof soroban[fn], 'function', fn);
  }
});

// ===========================================================================
// M. committed artifacts (12)

test('artifacts: proof case tx hashes are unique across all 7 cases', () => {
  const proof = JSON.parse(fs.readFileSync(path.join(ROOT, 'proofs', 'proof-cases.json'), 'utf8'));
  const all = proof.cases.flatMap((c) => c.txHashes);
  assert.equal(all.length, 10);
  assert.equal(new Set(all).size, all.length);
});

test('artifacts: proof-cases runAt is a valid date over https testnet Horizon', () => {
  const proof = JSON.parse(fs.readFileSync(path.join(ROOT, 'proofs', 'proof-cases.json'), 'utf8'));
  assert.ok(!Number.isNaN(Date.parse(proof.runAt)));
  assert.ok(proof.horizon.startsWith('https://'));
  assert.ok(proof.note.includes('XLM'));
  assert.ok(/offline unit tests/i.test(proof.note));
});

test('artifacts: every proof case documents title, expected and detail', () => {
  const proof = JSON.parse(fs.readFileSync(path.join(ROOT, 'proofs', 'proof-cases.json'), 'utf8'));
  for (const c of proof.cases) {
    assert.equal(typeof c.title, 'string');
    assert.ok(c.title.length > 5, `case ${c.id}`);
    assert.ok(c.expected.length > 0, `case ${c.id}`);
    assert.ok(c.detail.length > 0, `case ${c.id}`);
    assert.equal(c.ok, true, `case ${c.id}`);
  }
});

test('artifacts: every seed payment comes from one of the 4 recorded proof wallets', () => {
  const setup = JSON.parse(fs.readFileSync(path.join(ROOT, 'proofs', 'wallet-setup.json'), 'utf8'));
  const known = new Set(Object.values(setup.wallets));
  const seed = JSON.parse(fs.readFileSync(path.join(ROOT, 'seed', 'demo-store.json'), 'utf8'));
  for (const p of seed.payments) {
    assert.ok(known.has(p.from), `unknown payer ${p.from}`);
  }
});

test('artifacts: the SF-KTBXNV seed payment is exactly proof case 1 tx', () => {
  const seed = JSON.parse(fs.readFileSync(path.join(ROOT, 'seed', 'demo-store.json'), 'utf8'));
  const proof = JSON.parse(fs.readFileSync(path.join(ROOT, 'proofs', 'proof-cases.json'), 'utf8'));
  const inv = seed.invoices.find((i) => i.memoCode === 'SF-KTBXNV');
  assert.equal(inv.payments[0].txId, proof.cases[0].txHashes[0]);
});

test('artifacts: all 8 funding/trustline tx hashes in wallet-setup are distinct', () => {
  const setup = JSON.parse(fs.readFileSync(path.join(ROOT, 'proofs', 'wallet-setup.json'), 'utf8'));
  const hashes = [];
  for (const role of Object.keys(setup.wallets)) {
    hashes.push(setup.funding[role].hash, setup.trustlines[role].hash);
  }
  assert.equal(hashes.length, 8);
  assert.equal(new Set(hashes).size, 8);
  for (const h of hashes) assert.match(h, TX_RE);
});

test('artifacts: onchain-registry tx hashes are distinct and 64-hex', () => {
  const onchain = JSON.parse(fs.readFileSync(path.join(ROOT, 'proofs', 'onchain-registry.json'), 'utf8'));
  const hashes = [
    onchain.transactions.registerInvoice,
    ...onchain.transactions.recordPayment,
    onchain.transactions.recordInvoiceHash,
    onchain.transactions.recordReportHash,
  ];
  assert.equal(hashes.length, 4);
  assert.equal(new Set(hashes).size, 4);
  for (const h of hashes) assert.match(h, TX_RE);
});

test('artifacts: proofs/ contains the four committed public JSON records, all parseable', () => {
  const files = fs.readdirSync(path.join(ROOT, 'proofs'));
  for (const required of ['onchain-registry.json', 'proof-cases.json', 'soroban-deploy.json', 'wallet-setup.json']) {
    assert.ok(files.includes(required), `missing proofs/${required}`);
  }
  for (const f of files.filter((x) => x.endsWith('.json'))) {
    assert.doesNotThrow(() => JSON.parse(fs.readFileSync(path.join(ROOT, 'proofs', f), 'utf8')), f);
    assert.ok(!SECRET_RE.test(fs.readFileSync(path.join(ROOT, 'proofs', f), 'utf8')), `secret in proofs/${f}`);
  }
});

test('artifacts: contract Cargo.toml, Cargo.lock and built wasm are committed together', () => {
  const base = path.join(ROOT, 'contracts', 'settlement-registry');
  const toml = fs.readFileSync(path.join(base, 'Cargo.toml'), 'utf8');
  assert.match(toml, /^name = "settlement-registry"$/m);
  assert.match(toml, /soroban-sdk = "22\.0\.0"/);
  assert.match(toml, /crate-type = \["cdylib"\]/);
  assert.ok(fs.existsSync(path.join(base, 'Cargo.lock')));
  const wasm = fs.readFileSync(path.join(base, 'settlement_registry.wasm'));
  assert.ok(wasm.length > 1000);
});

test('artifacts: every 64-hex hash mentioned in README exists in a proof file', () => {
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  const hashes = new Set(readme.match(/\b[0-9a-f]{64}\b/g) || []);
  assert.ok(hashes.size >= 5, `expected key proof hashes, got ${hashes.size}`);
  // Every committed public proof record counts (XLM cases, wallet setup,
  // Soroban deploy/registry, Circle faucet attempt, SDEX quote/acquire, USDC cases).
  const proofText = fs.readdirSync(path.join(ROOT, 'proofs'))
    .filter((f) => f.endsWith('.json'))
    .map((f) => fs.readFileSync(path.join(ROOT, 'proofs', f), 'utf8'))
    .join('\n');
  for (const h of hashes) {
    assert.ok(proofText.includes(h), `README hash ${h} missing from proofs/`);
  }
});

test('artifacts: package.json has no test framework dependency (node:test only)', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.ok(!pkg.devDependencies || Object.keys(pkg.devDependencies).length === 0);
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), ['@stellar/stellar-sdk', 'pg', 'viem']);
});

test('artifacts: .gitignore excludes .env and the runtime data store', () => {
  const gi = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
  assert.ok(/^\.env$/m.test(gi), '.env must be ignored');
  assert.ok(/data\/store\.json|data\b/.test(gi), 'runtime data must be ignored');
});

test('artifacts: render.yaml points only at testnet endpoints', () => {
  const yaml = fs.readFileSync(path.join(ROOT, 'render.yaml'), 'utf8');
  assert.ok(!yaml.includes('https://horizon.stellar.org'), 'mainnet Horizon endpoint found');
  assert.ok(!yaml.includes('https://soroban.stellar.org'), 'mainnet Soroban endpoint found');
  assert.ok(yaml.includes('https://horizon-testnet.stellar.org'));
  assert.ok(yaml.includes('https://soroban-testnet.stellar.org'));
});

// ===========================================================================
// N+O+P: live HTTP server - API bad input, security, load
// ===========================================================================

let server = null;
let serverStore = null;
let serverTmp = null;
let baseUrl = '';
let port = 0;

async function httpReq(pathname, opts = {}) {
  const { method = 'GET', body, headers = {} } = opts;
  const mergedHeaders = { Authorization: `Bearer ${TEST_MERCHANT_TOKEN}`, ...headers };
  const res = await fetch(baseUrl + pathname, { method, body, headers: mergedHeaders });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  return { status: res.status, headers: res.headers, text, json };
}

// Raw HTTP request with manual chunk writes (no Content-Length -> chunked).
function rawPost(pathname, chunkBuffers) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: 'localhost', port, path: pathname, method: 'POST', headers: { Authorization: `Bearer ${TEST_MERCHANT_TOKEN}` } }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    for (const c of chunkBuffers) req.write(c);
    req.end();
  });
}

const goodInvoice = (patch = {}) => ({
  customer: 'Hard200 Co', amount: '10.00', asset: 'USDC',
  dueDate: '2026-12-31', receivingWallet: WALLET_A, ...patch,
});

before(async () => {
  serverTmp = tmpDir('sf200-api-');
  process.env.PORT = '0';
  process.env.DATA_DIR = serverTmp;
  process.env.DEMO_SEED = '0';
  process.env.NODE_ENV = 'test';
  process.env.MERCHANT_TOKENS = 'test-token-a=default,test-token-b=tenant-b';
  process.env.WATCH_WALLETS = ',';
  const mod = require('../server/index');
  server = mod.server;
  serverStore = mod.store;
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  port = server.address().port;
  baseUrl = `http://localhost:${port}`;
});

after(async () => {
  if (server) {
    await new Promise((resolve) => {
      server.close(resolve);
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    });
  }
  if (serverTmp) fs.rmSync(serverTmp, { recursive: true, force: true });
});

// --- N. API bad input (24) ---

test('api: wrong methods (PATCH/PUT/DELETE/GET-where-POST/HEAD) return 404', async () => {
  assert.equal((await httpReq('/api/invoices', { method: 'PATCH', body: '{}' })).status, 404);
  assert.equal((await httpReq('/api/wallets', { method: 'PUT', body: '{}' })).status, 404);
  assert.equal((await httpReq('/api/scan', { method: 'DELETE' })).status, 404);
  assert.equal((await httpReq('/api/scan')).status, 404);
  assert.equal((await httpReq('/api/report.json', { method: 'POST', body: '{}' })).status, 404);
  assert.equal((await httpReq('/api/report.csv', { method: 'POST', body: '{}' })).status, 404);
  const head = await httpReq('/api/health', { method: 'HEAD' });
  assert.equal(head.status, 404);
  assert.equal((await httpReq('/api/health')).status, 200);
});

test('api: a valid JSON body is accepted regardless of Content-Type', async () => {
  const r = await httpReq('/api/invoices', {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify(goodInvoice()),
  });
  assert.equal(r.status, 201);
  assert.match(r.json.invoice.memoCode, /^SF-[A-Z2-9]{6}$/);
});

test('api: query strings on list/report endpoints are ignored', async () => {
  for (const p of ['/api/invoices?limit=1&x=y', '/api/invoices?memo=SF-NOPE', '/api/report.json?fresh=1', '/api/wallets?all=false']) {
    const r = await httpReq(p);
    assert.equal(r.status, 200, p);
  }
  const list = await httpReq('/api/invoices?limit=1');
  assert.ok(list.json.invoices.length >= 1, 'query must not filter the list');
});

test('api: static pages ignore query strings', async () => {
  for (const p of ['/pricing?x=1', '/?utm=test', '/report.html?v=2']) {
    const r = await httpReq(p);
    assert.equal(r.status, 200, p);
    assert.ok(r.text.length > 100, p);
  }
});

test('api: /pay accepts query strings and lowercase memos', async () => {
  const created = await httpReq('/api/invoices', { method: 'POST', body: JSON.stringify(goodInvoice()) });
  const memo = created.json.invoice.memoCode;
  for (const p of [`/pay/${memo}?utm=campaign`, `/pay/${memo.toLowerCase()}`]) {
    const r = await httpReq(p);
    assert.equal(r.status, 200, p);
    assert.match(r.headers.get('content-type'), /text\/html/);
  }
});

test('api: /pay rejects malformed memo shapes (digit, 7 chars, wrong prefix, trailing slash)', async () => {
  for (const p of ['/pay/SF-0ABCDE', '/pay/SF-ABC2345', '/pay/XF-ABC234', '/pay/SF-ABC234/']) {
    const r = await httpReq(p);
    assert.equal(r.status, 404, p);
  }
});

test('api: static routes are case-sensitive and slash-exact', async () => {
  assert.equal((await httpReq('/INDEX.HTML')).status, 404);
  assert.equal((await httpReq('/App.js')).status, 404);
  assert.equal((await httpReq('/app.js/')).status, 404);
  assert.equal((await httpReq('/style.css/')).status, 404);
  assert.equal((await httpReq('/index.html')).status, 200);
});

test('api: trailing slashes on collection endpoints are 404, not the collection', async () => {
  for (const p of ['/api/invoices/', '/api/wallets/', '/api/health/', '/api/unmatched/', '/api/report.json/']) {
    const r = await httpReq(p);
    assert.equal(r.status, 404, p);
  }
});

test('api: unicode customer round-trips through invoice, JSON report, CSV and HTML', async () => {
  const customer = 'Müller & Söhne 北京 "quotes"';
  const created = await httpReq('/api/invoices', {
    method: 'POST',
    body: JSON.stringify(goodInvoice({ customer })),
  });
  assert.equal(created.status, 201);
  assert.equal(created.json.invoice.customer, customer);
  const memo = created.json.invoice.memoCode;

  const byMemo = await httpReq(`/api/invoices/${encodeURIComponent(memo)}`);
  assert.equal(byMemo.json.invoice.customer, customer);

  const report = await httpReq('/api/report.json');
  const reported = report.json.invoices.find((i) => i.memoCode === memo);
  assert.equal(reported.customer, customer);

  const csv = await httpReq('/api/report.csv');
  assert.ok(csv.text.includes('"Müller & Söhne 北京 ""quotes"""'));

  const html = await httpReq('/report.html');
  assert.ok(html.text.includes('Müller &amp; Söhne 北京 &quot;quotes&quot;'));
});

test('api: amount as JSON number is accepted; 1e-7 as number is rejected', async () => {
  const okNum = await httpReq('/api/invoices', { method: 'POST', body: JSON.stringify(goodInvoice({ amount: 12.5 })) });
  assert.equal(okNum.status, 201);
  assert.equal(okNum.json.invoice.amount, '12.5');

  const sci = await httpReq('/api/invoices', { method: 'POST', body: JSON.stringify(goodInvoice({ amount: 1e-7 })) });
  assert.equal(sci.status, 400);
  assert.match(sci.json.error, /amount/);
});

test('api: non-string customer and secret-key wallet are rejected', async () => {
  const badCustomer = await httpReq('/api/invoices', {
    method: 'POST', body: JSON.stringify({ ...goodInvoice(), customer: 42 }),
  });
  assert.equal(badCustomer.status, 400);
  assert.match(badCustomer.json.error, /customer/);

  const sk = sdk.Keypair.random().secret();
  const badWallet = await httpReq('/api/invoices', {
    method: 'POST', body: JSON.stringify(goodInvoice({ receivingWallet: sk })),
  });
  assert.equal(badWallet.status, 400);
  assert.match(badWallet.json.error, /public key/);
});

test('api: mixed-case asset value is accepted', async () => {
  const r = await httpReq('/api/invoices', { method: 'POST', body: JSON.stringify(goodInvoice({ asset: 'UsDc' })) });
  assert.equal(r.status, 201);
  assert.deepEqual(r.json.invoice.asset, USDC);
});

test('api: unknown extra body fields are ignored, not stored', async () => {
  const r = await httpReq('/api/invoices', {
    method: 'POST',
    body: JSON.stringify({ ...goodInvoice(), id: 'hacked-id', status: 'PAID', payments: [{ txId: 'fake' }], isAdmin: true }),
  });
  assert.equal(r.status, 201);
  const inv = r.json.invoice;
  assert.notEqual(inv.id, 'hacked-id');
  assert.equal(inv.status, 'UNPAID');
  assert.deepEqual(inv.payments, []);
});

test('api: POST /api/scan ignores any body; GET-only routes 404 on POST', async () => {
  const scan = await withServerFetchMock(
    async () => jsonRes({ _embedded: { records: [] } }),
    () => httpReq('/api/scan', { method: 'POST', body: 'garbage not json' }),
  );
  assert.equal(scan.status, 200);
  assert.equal(scan.json.summary.errors.length, 0);
  assert.equal(scan.json.summary.checked, 0);
  assert.equal((await httpReq('/api/unmatched', { method: 'POST', body: '{}' })).status, 404);
  assert.equal((await httpReq('/api/health', { method: 'POST' })).status, 404);
});

test('api: null-byte and encoded-slash memo paths return JSON 404 without crashing', async () => {
  for (const p of ['/api/invoices/%00', '/api/invoices/SF%2FABC', '/api/pay/%00', '/api/pay/SF%2E%2E']) {
    const r = await httpReq(p);
    assert.equal(r.status, 404, p);
    assert.deepEqual(r.json, { error: 'invoice not found' });
  }
  assert.equal((await httpReq('/api/health')).status, 200);
});

test('api: a body just under the 1MB limit is accepted', async () => {
  const body = JSON.stringify(goodInvoice({ customer: 'x'.repeat(999_000) }));
  assert.ok(body.length < 1_000_000 && body.length > 900_000);
  const r = await httpReq('/api/invoices', { method: 'POST', body, headers: { 'Content-Type': 'application/json' } });
  assert.equal(r.status, 201);
  assert.equal(r.json.invoice.customer.length, 999_000);
});

test('api: a body just over the 1MB limit is rejected with 413', async () => {
  const body = JSON.stringify(goodInvoice({ customer: 'x'.repeat(1_000_100) }));
  const r = await httpReq('/api/invoices', { method: 'POST', body, headers: { 'Content-Type': 'application/json' } });
  assert.equal(r.status, 413);
  assert.match(r.json.error, /body too large/);
});

test('api: a chunked body over the limit (no Content-Length) is still 413', async () => {
  const chunk = 'x'.repeat(500_001);
  const r = await rawPost('/api/invoices', [Buffer.from('{"customer":"'), Buffer.from(chunk), Buffer.from(chunk), Buffer.from('"}')]);
  assert.equal(r.status, 413);
  assert.ok(r.body.includes('body too large'));
});

test('api: a unicode JSON body split across chunks parses intact', async () => {
  // 'Ü' is 2 bytes (C3 9C); split the body in the middle of the character.
  const body = JSON.stringify(goodInvoice({ customer: 'Ünicode Cö' }));
  const buf = Buffer.from(body);
  const at = buf.indexOf(Buffer.from('Ü'));
  assert.ok(at > 0);
  const split = at + 1;
  const r = await rawPost('/api/invoices', [buf.subarray(0, split), buf.subarray(split)]);
  assert.equal(r.status, 201, r.body);
  assert.equal(JSON.parse(r.body).invoice.customer, 'Ünicode Cö');
});

test('api: merchant view includes payments, buyer pay view does not', async () => {
  const created = await httpReq('/api/invoices', { method: 'POST', body: JSON.stringify(goodInvoice()) });
  const memo = created.json.invoice.memoCode;
  const merchant = await httpReq(`/api/invoices/${memo}`);
  assert.ok(Array.isArray(merchant.json.invoice.payments));
  assert.equal(merchant.json.invoice.id, created.json.invoice.id);
  const buyer = await httpReq(`/api/pay/${memo}`);
  assert.equal(buyer.json.payments, undefined);
  assert.equal(buyer.json.id, undefined);
  assert.equal(buyer.json.createdAt, undefined);
  assert.equal(buyer.json.memoCode, memo);
});

test('api: buyer pay view for an XLM invoice reports the configured issuer', async () => {
  const created = await httpReq('/api/invoices', { method: 'POST', body: JSON.stringify(goodInvoice({ asset: 'XLM' })) });
  const memo = created.json.invoice.memoCode;
  const token = created.json.privateToken;
  // without the private token the view is minimal (memo + status only)
  const minimal = await httpReq(`/api/pay/${memo}`);
  assert.equal(minimal.status, 200);
  assert.equal(minimal.json.private, true);
  assert.equal(minimal.json.asset, undefined);
  // with the token the full buyer view reports the configured issuer
  const r = await httpReq(`/api/pay/${memo}?token=${token}`);
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.asset, XLM);
  assert.equal(r.json.usdcIssuer, USDC_ISSUER);
});

test('api: /api/invoices shape is { invoices: [...] } with full records', async () => {
  const r = await httpReq('/api/invoices');
  assert.equal(r.status, 200);
  assert.ok(Array.isArray(r.json.invoices));
  const inv = r.json.invoices[0];
  for (const key of ['id', 'memoCode', 'customer', 'amount', 'asset', 'dueDate', 'receivingWallet', 'payments', 'status', 'receivedAmount']) {
    assert.ok(key in inv, key);
  }
});

test('api: end-to-end scan via the HTTP API with a mocked Horizon page', async () => {
  const created = await httpReq('/api/invoices', {
    method: 'POST',
    body: JSON.stringify(goodInvoice({ customer: 'Scan E2E', amount: '25' })),
  });
  const memo = created.json.invoice.memoCode;
  const page = {
    _embedded: { records: [{
      type: 'payment', from: 'GPAYER', to: WALLET_A, amount: '25.0000000',
      asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: USDC_ISSUER,
      transaction_hash: 'tx-e2e-scan', paging_token: '99',
      transaction: { memo },
    }] },
  };
  await withServerFetchMock((url) => {
    return String(url).includes(WALLET_A) ? jsonRes(page) : jsonRes({ _embedded: { records: [] } });
  }, async () => {
    const s1 = await httpReq('/api/scan', { method: 'POST' });
    assert.equal(s1.status, 200);
    assert.equal(s1.json.summary.applied, 1);
    const s2 = await httpReq('/api/scan', { method: 'POST' });
    assert.equal(s2.json.summary.applied, 0);
  });
  const after = await httpReq(`/api/invoices/${memo}`);
  assert.equal(after.json.invoice.status, 'PAID');
  assert.equal(after.json.invoice.receivedAmount, '25.0');
  assert.equal(after.json.invoice.payments.length, 1);
});

test('api: /api/unmatched lists injected unmatched payments with full fields', async () => {
  serverStore.addPayment(makePayment({
    txId: 'tx-api-unmatched', to: WALLET_C, memo: 'SF-NOMATCH', asset: XLM, amount: '2.0',
  }));
  serverStore.markUnmatched('tx-api-unmatched');
  const r = await httpReq('/api/unmatched');
  assert.equal(r.status, 200);
  const found = r.json.unmatched.find((p) => p.txId === 'tx-api-unmatched');
  assert.ok(found, 'injected unmatched payment missing');
  assert.equal(found.memo, 'SF-NOMATCH');
  assert.deepEqual(found.asset, XLM);
});

// --- O. security (17) ---

test('security: .env and the runtime data store are not served', async () => {
  for (const p of ['/.env', '/.env.example', '/data/store.json', '/data/', '/.gitignore']) {
    const r = await httpReq(p);
    assert.equal(r.status, 404, p);
  }
});

test('security: seed and proof artifacts are not served', async () => {
  for (const p of ['/seed/demo-store.json', '/proofs/wallet-setup.json', '/proofs/proof-cases.json', '/proofs/onchain-registry.json']) {
    const r = await httpReq(p);
    assert.equal(r.status, 404, p);
  }
});

test('security: server source, package and render files are not served', async () => {
  for (const p of ['/server/index.js', '/server/engine.js', '/package.json', '/package-lock.json', '/render.yaml']) {
    const r = await httpReq(p);
    assert.equal(r.status, 404, p);
  }
});

test('security: contract and test sources are not served', async () => {
  for (const p of [
    '/contracts/settlement-registry/settlement_registry.wasm',
    '/contracts/settlement-registry/src/lib.rs',
    '/test/hard200.test.js',
    '/test/hard.test.js',
  ]) {
    const r = await httpReq(p);
    assert.equal(r.status, 404, p);
  }
});

test('security: dot-segment traversal paths do not escape the route whitelist', async () => {
  for (const p of ['/../server/index.js', '/%2e%2e/%2e%2e/etc/passwd', '/app.js/../../server/index.js', '/pay/../../.env', '/reports/../../../package.json']) {
    const r = await httpReq(p);
    assert.equal(r.status, 404, p);
    assert.ok(!r.text.includes('readFileSync'), `server source leaked via ${p}`);
    assert.ok(!r.text.includes('SECRET'), `env content leaked via ${p}`);
  }
});

test('security: XSS customer is stored raw but escaped in HTML and quoted in CSV', async () => {
  const evil = '"><svg/onload=alert(1)>';
  const created = await httpReq('/api/invoices', { method: 'POST', body: JSON.stringify(goodInvoice({ customer: evil })) });
  assert.equal(created.status, 201);
  const memo = created.json.invoice.memoCode;

  const html = await httpReq('/report.html');
  assert.ok(!html.text.includes(evil), 'raw XSS payload reached HTML');
  assert.ok(html.text.includes('&quot;&gt;&lt;svg/onload=alert(1)&gt;'));

  const csv = await httpReq('/api/report.csv');
  const row = parseCsv(csv.text).find((fields) => fields[0] === memo);
  assert.ok(row, 'CSV row for the hostile invoice missing');
  assert.equal(row.length, 13);
  assert.equal(row[1], evil, 'customer must round-trip exactly through CSV quoting');

  const report = await httpReq('/api/report.json');
  assert.equal(report.json.invoices.find((i) => i.memoCode === memo).customer, evil);
});

test('security: script-tag customer never injects executable HTML', async () => {
  const evil = '</textarea><script>alert(1)</script>';
  const created = await httpReq('/api/invoices', { method: 'POST', body: JSON.stringify(goodInvoice({ customer: evil })) });
  assert.equal(created.status, 201);
  const html = await httpReq('/report.html');
  assert.ok(!html.text.includes('<script>alert(1)</script>'));
  assert.ok(html.text.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
});

test('security: hostile unmatched payment memo is escaped in the HTML report', async () => {
  serverStore.addPayment(makePayment({
    txId: 'tx-xss-memo', to: WALLET_C, memo: '<img src=x onerror=alert(2)>', asset: XLM, amount: '1.0',
  }));
  serverStore.markUnmatched('tx-xss-memo');
  const html = await httpReq('/report.html');
  assert.ok(!html.text.includes('<img src=x onerror'));
  assert.ok(html.text.includes('&lt;img src=x onerror=alert(2)&gt;'));
  const api = await httpReq('/api/unmatched');
  assert.equal(api.json.unmatched.find((p) => p.txId === 'tx-xss-memo').memo, '<img src=x onerror=alert(2)>');
});

test('security: "__proto__" in the JSON body never pollutes Object.prototype', async () => {
  const body = '{"customer":"Proto Co","amount":"1","asset":"USDC","dueDate":"2026-12-31","receivingWallet":"' + WALLET_A + '","__proto__":{"polluted":"yes"}}';
  const r = await httpReq('/api/invoices', { method: 'POST', body, headers: { 'Content-Type': 'application/json' } });
  assert.equal(r.status, 201);
  assert.equal(({}).polluted, undefined);
  assert.equal(Object.prototype.polluted, undefined);
});

test('security: "constructor" in the JSON body never pollutes prototypes', async () => {
  const body = '{"customer":"Ctor Co","amount":"1","asset":"XLM","dueDate":"2026-12-31","receivingWallet":"' + WALLET_A + '","constructor":{"prototype":{"polluted":true}}}';
  const r = await httpReq('/api/invoices', { method: 'POST', body, headers: { 'Content-Type': 'application/json' } });
  assert.equal(r.status, 201);
  assert.equal(({}).polluted, undefined);
});

test('security: spreadsheet formula payloads are neutralized in report.csv', async () => {
  const payloads = ['=HYPERLINK("http://evil.example","click")', '+SUM(A1:A9)*2', '-2+3+cmd', '@SUM(1)'];
  const memos = [];
  for (const customer of payloads) {
    const r = await httpReq('/api/invoices', { method: 'POST', body: JSON.stringify(goodInvoice({ customer })) });
    assert.equal(r.status, 201);
    memos.push(r.json.invoice.memoCode);
  }
  const csv = await httpReq('/api/report.csv');
  const rows = parseCsv(csv.text);
  for (const memo of memos) {
    const fields = rows.find((r) => r[0] === memo);
    assert.ok(fields, memo);
    assert.ok(fields[1].startsWith("'"), `customer not neutralized: ${fields[1]}`);
    assert.equal(fields.length, 13);
  }
});

test('security: hostile wallet strings are rejected server-side (no DOM sink)', async () => {
  for (const wallet of ['<script>alert(3)</script>', '"><img src=x>', 'GAKDEMUODSWEDDC65BH3EGAEAU6X6V6CGYS36VWOIY6FIQFEB4U5X<script>']) {
    const r = await httpReq('/api/wallets', { method: 'POST', body: JSON.stringify({ wallet }) });
    assert.equal(r.status, 400, wallet);
    assert.match(r.json.error, /public key/);
  }
});

test('security: no API response body ever contains a Stellar secret key pattern', async () => {
  for (const p of ['/api/health', '/api/invoices', '/api/unmatched', '/api/wallets', '/api/report.json', '/report.html', '/api/pay/' + (serverStore.listInvoices()[0] || { memoCode: 'SF-ABC234' }).memoCode]) {
    const r = await httpReq(p);
    assert.equal(r.status, 200, p);
    assert.ok(!SECRET_RE.test(r.text), `secret-key pattern leaked from ${p}`);
  }
});

test('security: XSS payloads in the buyer pay path cannot reach the page', async () => {
  // The pay page renders everything via textContent; verify the served HTML
  // contains no inline event handlers and no eval/innerHTML usage.
  const html = await httpReq('/pay/SF-ABC234');
  assert.equal(html.status, 200);
  assert.ok(!/(onerror|onload|onclick|onmouseover)\s*=/.test(html.text), 'inline event handler found');
  assert.ok(!html.text.includes('innerHTML'));
  assert.ok(!html.text.includes('eval('));
  assert.ok(!html.text.includes('document.write'));
});

test('security: JSON content-type on all API JSON responses (no HTML sniffing)', async () => {
  for (const p of ['/api/health', '/api/invoices', '/api/unmatched', '/api/wallets', '/api/report.json', '/api/nope']) {
    const r = await httpReq(p);
    assert.match(r.headers.get('content-type'), /application\/json; charset=utf-8/, p);
  }
});

test('security: the pay view never discloses other invoices or payers', async () => {
  const a = await httpReq('/api/invoices', { method: 'POST', body: JSON.stringify(goodInvoice({ customer: 'Alpha Secret' })) });
  const b = await httpReq('/api/invoices', { method: 'POST', body: JSON.stringify(goodInvoice({ customer: 'Beta Secret', receivingWallet: WALLET_B })) });
  const token = b.json.privateToken;
  const payView = await httpReq(`/api/pay/${b.json.invoice.memoCode}?token=${token}`);
  const text = JSON.stringify(payView.json);
  assert.ok(!text.includes('Alpha Secret'), 'another customer leaked into a buyer view');
  assert.ok(!text.includes(token), 'the private token itself leaked in the buyer view');
  assert.equal(payView.json.customer, 'Beta Secret');
  assert.equal(payView.json.payments, undefined);
  assert.equal(payView.json.id, undefined);
  // and without the token even the own customer stays hidden
  const minimal = await httpReq(`/api/pay/${b.json.invoice.memoCode}`);
  assert.equal(minimal.json.private, true);
  assert.equal(minimal.json.customer, undefined);
});

// --- P. load (8) ---

test('load: 300 sequential invoice creates - all 201, unique memos, exact counts', async () => {
  const before = (await httpReq('/api/invoices')).json.invoices.length;
  const memos = new Set();
  for (let i = 0; i < 300; i++) {
    const r = await httpReq('/api/invoices', {
      method: 'POST',
      body: JSON.stringify(goodInvoice({
        customer: `Seq ${i}`,
        amount: `1.${String(i % 100).padStart(2, '0')}`,
        asset: i % 2 ? 'XLM' : 'USDC',
        dueDate: `2026-12-${String((i % 28) + 1).padStart(2, '0')}`,
        receivingWallet: [WALLET_A, WALLET_B, WALLET_C][i % 3],
      })),
    });
    assert.equal(r.status, 201, `create ${i}`);
    memos.add(r.json.invoice.memoCode);
  }
  assert.equal(memos.size, 300);
  const after = (await httpReq('/api/invoices')).json.invoices;
  assert.equal(after.length, before + 300);
  const allMemos = after.map((i) => i.memoCode);
  assert.equal(new Set(allMemos).size, allMemos.length);
  const report = await httpReq('/api/report.json');
  assert.equal(report.json.summary.invoiceCount, before + 300);
  const persisted = JSON.parse(fs.readFileSync(path.join(serverTmp, 'store.json'), 'utf8'));
  assert.equal(persisted.invoices.length, before + 300);
});

test('load: 150 concurrent report.json recomputes all succeed and agree', async () => {
  const results = await Promise.all(Array.from({ length: 150 }, () => httpReq('/api/report.json')));
  const counts = new Set();
  for (const r of results) {
    assert.equal(r.status, 200);
    counts.add(r.json.summary.invoiceCount);
  }
  assert.equal(counts.size, 1, 'concurrent reports disagreed on invoice count');
  const expected = (await httpReq('/api/invoices')).json.invoices.length;
  assert.equal([...counts][0], expected);
});

test('load: 100 concurrent wallet POSTs of the same key stay deduped', async () => {
  const results = await Promise.all(Array.from({ length: 100 }, () => httpReq('/api/wallets', {
    method: 'POST', body: JSON.stringify({ wallet: WALLET_C }),
  })));
  for (const r of results) assert.equal(r.status, 201);
  const list = await httpReq('/api/wallets');
  assert.equal(list.json.wallets.filter((w) => w === WALLET_C).length, 1);
});

test('load: 40 concurrent unicode + hostile-char customers persist exactly once each', async () => {
  const names = Array.from({ length: 40 }, (_, i) => `Contrôlé Ünïcode ${i} <&>"'`);
  const results = await Promise.all(names.map((customer) => httpReq('/api/invoices', {
    method: 'POST', body: JSON.stringify(goodInvoice({ customer })),
  })));
  const memos = new Set();
  for (const [i, r] of results.entries()) {
    assert.equal(r.status, 201, `create ${i}`);
    assert.equal(r.json.invoice.customer, names[i]);
    memos.add(r.json.invoice.memoCode);
  }
  assert.equal(memos.size, 40);
  const list = (await httpReq('/api/invoices')).json.invoices;
  const byMemo = Object.fromEntries(list.map((i) => [i.memoCode, i]));
  for (const memo of memos) {
    assert.ok(byMemo[memo], memo);
    assert.ok(byMemo[memo].customer.includes('Ünïcode'));
  }
  const report = await httpReq('/api/report.json');
  assert.ok(report.json.invoices.every((i) => !i.customer.includes('<&>"\'') || i.customer.includes('Contrôlé')));
});

test('load: repeated scans of the same full page never drift state (50 rounds)', async () => {
  const dir = tmpDir('sf200-load-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    const inv = createInvoice(store, {
      customer: 'Drift', amount: '2', asset: 'USDC', dueDate: '2026-12-31', receivingWallet: WALLET_A,
    }, { usdcIssuer: USDC_ISSUER });
    const records = [
      { type: 'payment', from: 'GPAYER', to: WALLET_A, amount: '1.0000000', asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: USDC_ISSUER, transaction_hash: 'tx-drift-1', paging_token: '1', transaction: { memo: inv.memoCode } },
      { type: 'payment', from: 'GPAYER', to: WALLET_A, amount: '1.0000000', asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: USDC_ISSUER, transaction_hash: 'tx-drift-2', paging_token: '2', transaction: { memo: inv.memoCode } },
      { type: 'create_account', paging_token: '3' },
    ];
    let appliedTotal = 0;
    for (let i = 0; i < 50; i++) {
      const s = await withFetchMock(
        async () => jsonRes({ _embedded: { records } }),
        () => scanWallets(store, { horizonUrl: 'https://h.example', logger: null }),
      );
      appliedTotal += s.applied;
      assert.equal(s.errors.length, 0);
    }
    assert.equal(appliedTotal, 2);
    assert.equal(store.listPayments().length, 2);
    assert.equal(store.getCursor(WALLET_A), '3');
    assert.equal(store.getInvoiceByMemo(inv.memoCode).status, 'PAID');
    assert.equal(store.getInvoiceByMemo(inv.memoCode).receivedAmount, '2.0');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('load: 20 concurrent creates alongside 5 concurrent no-op scans', async () => {
  const jobs = [];
  await withServerFetchMock(
    async () => jsonRes({ _embedded: { records: [] } }),
    async () => {
      for (let i = 0; i < 20; i++) {
        jobs.push(httpReq('/api/invoices', {
          method: 'POST',
          body: JSON.stringify(goodInvoice({ customer: `Race ${i}` })),
        }));
      }
      for (let i = 0; i < 5; i++) jobs.push(httpReq('/api/scan', { method: 'POST' }));
      const results = await Promise.all(jobs);
      const creates = results.filter((_, idx) => idx < 20);
      const scans = results.filter((_, idx) => idx >= 20);
      for (const r of creates) assert.equal(r.status, 201);
      for (const s of scans) {
        assert.equal(s.status, 200);
        assert.equal(s.json.summary.errors.length, 0);
      }
    },
  );
});

test('load: report determinism - 25 builds over 50 invoices are byte-identical (minus timestamp)', () => {
  const invoices = [];
  for (let i = 0; i < 50; i++) {
    invoices.push(makeInvoice({ id: `d${i}`, memoCode: memoOf(i + 7000), amount: String(1 + (i % 9)) }));
  }
  const out = reconcile(invoices, invoices.slice(0, 25).map((inv, i) => makePayment({
    txId: `det-${i}`, memo: inv.memoCode, amount: inv.amount,
  })));
  const strip = (r) => JSON.stringify({ ...r, generatedAt: undefined });
  const first = strip(buildReport(out.invoices, out.unmatched));
  for (let i = 0; i < 24; i++) {
    assert.equal(strip(buildReport(out.invoices, out.unmatched)), first);
  }
  assert.equal(JSON.parse(first).summary.totals.PAID, 25);
});

test('load: CSV for all live invoices parses with one 13-column row per invoice', async () => {
  const report = await httpReq('/api/report.json');
  const csv = await httpReq('/api/report.csv');
  const rows = parseCsv(csv.text);
  assert.equal(rows.length, report.json.summary.invoiceCount + 1);
  assert.equal(rows[0].length, 13);
  for (let i = 1; i < rows.length; i++) {
    assert.equal(rows[i].length, 13, `row ${i}`);
    assert.match(rows[i][0], /^SF-[A-Z2-9]{6}$/);
  }
});

test('load: concurrent mixed reads across endpoints all succeed (200 requests)', async () => {
  const created = (await httpReq('/api/invoices')).json.invoices[0];
  const endpoints = [
    '/api/health', '/api/invoices', `/api/invoices/${created.memoCode}`,
    `/api/pay/${created.memoCode}`, '/api/unmatched', '/api/wallets',
    '/api/report.json', '/api/report.csv', '/report.html', '/',
  ];
  const results = await Promise.all(Array.from({ length: 200 }, (_, i) => httpReq(endpoints[i % endpoints.length])));
  for (const [i, r] of results.entries()) {
    assert.equal(r.status, 200, `request ${i} ${endpoints[i % endpoints.length]}`);
  }
});
