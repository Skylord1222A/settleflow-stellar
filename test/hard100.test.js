'use strict';
const TEST_MERCHANT_TOKEN = 'test-token-a';
// 100 additional hard tests covering every SettleFlow part:
// money, engine, invoices, store, seed, horizon, reports, config, attestation,
// Stellar tx helpers, wallets, Soroban helpers, committed proofs/contract/seed,
// package/render/public/mobile/docs, and extra HTTP API edge cases.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const sdk = require('@stellar/stellar-sdk');

const money = require('../server/money');
const {
  reconcile, reconcileAll, applyReconciliation, computeStatus, paymentMatchesInvoice,
  assetsEqual, normalizeAsset, generateMemoCode, emptyReceived, STATUSES,
} = require('../server/engine');
const { Store } = require('../server/store');
const { createInvoice, isValidDueDate } = require('../server/invoices');
const { seedIfEmpty } = require('../server/seed');
const {
  normalizeHorizonPayment, fetchWalletPayments, scanWallets,
} = require('../server/horizon');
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
const DEST = 'GBTEHTVE3AVMIGEMFL5QAKGFBURXTIJTG6XLHWMKO3CJ7FX3WXGIPR2E';
const TX_RE = /^[0-9a-f]{64}$/;
const SECRET_RE = /\bS[A-Z2-7]{55}\b/;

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
  return {
    ok,
    status,
    json: async () => obj,
    text: async () => JSON.stringify(obj),
  };
}

function textRes(text, { ok = true, status = 200 } = {}) {
  return {
    ok,
    status,
    json: async () => JSON.parse(text),
    text: async () => text,
  };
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

// ===========================================================================
// 1. money (6)

test('money: toStroops parses decimal strings, numbers, plus sign and whitespace', () => {
  assert.equal(money.toStroops('0'), 0n);
  assert.equal(money.toStroops('12.5'), 125000000n);
  assert.equal(money.toStroops('+12.5'), 125000000n);
  assert.equal(money.toStroops('  00012.5000000  '), 125000000n);
  assert.equal(money.toStroops(1.25), 12500000n);
  assert.equal(money.toStroops('1.'), 10000000n);
});

test('money: toStroops rejects malformed, negative, too-precise and wrong types', () => {
  for (const bad of ['', '-1', '1.12345678', 'abc', '1e3', '.5', '1,000']) {
    assert.throws(() => money.toStroops(bad), `expected throw for ${JSON.stringify(bad)}`);
  }
  for (const bad of [null, undefined, true, {}, []]) {
    assert.throws(() => money.toStroops(bad));
  }
  assert.throws(() => money.toStroops(NaN));
  assert.throws(() => money.toStroops(Infinity));
});

test('money: fromStroops formats zero, whole, fractional and trims trailing zeros', () => {
  assert.equal(money.fromStroops(0n), '0.0');
  assert.equal(money.fromStroops(10000000n), '1.0');
  assert.equal(money.fromStroops(125000000n), '12.5');
  assert.equal(money.fromStroops(1n), '0.0000001');
  assert.equal(money.fromStroops(10000001n), '1.0000001');
  assert.equal(money.fromStroops(123456789n), '12.3456789');
});

test('money: fromStroops rejects non-BigInt and formats negative values', () => {
  for (const bad of [1, '1', null, undefined, {}]) {
    assert.throws(() => money.fromStroops(bad), /BigInt/);
  }
  assert.equal(money.fromStroops(-125000000n), '-12.5');
  assert.equal(money.fromStroops(-1n), '-0.0000001');
});

test('money: compareAmounts handles equality, ordering and trailing zeros', () => {
  assert.equal(money.compareAmounts('0.1', '0.1000000'), 0);
  assert.equal(money.compareAmounts('1.0000000', '1'), 0);
  assert.equal(money.compareAmounts('0.2', '0.3'), -1);
  assert.equal(money.compareAmounts('2.0000001', '2.0'), 1);
  assert.throws(() => money.compareAmounts('abc', '1'));
  assert.throws(() => money.compareAmounts('1', '1.12345678'));
});

test('money: stroop round-trip and SCALE constants are exact across magnitudes', () => {
  assert.equal(money.SCALE, 7n);
  assert.equal(money.SCALE_POW, 10000000n);
  for (const s of ['0.0000001', '0.1', '1.0', '999999.9999999', '123456789012345.1234567']) {
    assert.equal(money.fromStroops(money.toStroops(s)), s === '1.0' ? '1.0' : s);
  }
  assert.equal(money.fromStroops(money.toStroops('123456789012345.1234567')), '123456789012345.1234567');
});

// ===========================================================================
// 2. engine (10)

test('engine: computeStatus covers UNPAID/PARTIAL/PAID/OVERPAID boundaries', () => {
  assert.equal(computeStatus('100', 0n), 'UNPAID');
  assert.equal(computeStatus('100', 1n), 'PARTIAL');
  assert.equal(computeStatus('100', money.toStroops('99.9999999')), 'PARTIAL');
  assert.equal(computeStatus('100', money.toStroops('100')), 'PAID');
  assert.equal(computeStatus('100', money.toStroops('100') + 1n), 'OVERPAID');
});

test('engine: assetsEqual requires matching code and non-empty exact issuer', () => {
  assert.equal(assetsEqual(XLM, XLM), true);
  assert.equal(assetsEqual(USDC, { code: 'USDC', issuer: USDC_ISSUER }), true);
  assert.equal(assetsEqual(USDC, { code: 'USDC', issuer: WALLET_B }), false);
  assert.equal(assetsEqual(USDC, XLM), false);
  assert.equal(assetsEqual(XLM, USDC), false);
  assert.equal(assetsEqual({ code: 'USDC' }, { code: 'USDC' }), false);
  assert.equal(assetsEqual(USDC, { code: 'USDC', issuer: '' }), false);
  assert.equal(assetsEqual(null, { code: 'USDC', issuer: USDC_ISSUER }), false);
  assert.equal(assetsEqual(undefined, undefined), false);
});

test('engine: normalizeAsset handles case/whitespace and rejects invalid assets/issuers', () => {
  assert.deepEqual(normalizeAsset(' xlm ', USDC_ISSUER), XLM);
  assert.deepEqual(normalizeAsset('usdc', ` ${USDC_ISSUER} `), USDC);
  assert.throws(() => normalizeAsset('EURT', USDC_ISSUER), /unsupported asset/);
  assert.throws(() => normalizeAsset(42, USDC_ISSUER), /asset must be a string/);
  assert.throws(() => normalizeAsset('USDC', 'not-a-key'), /issuer/);
  assert.throws(() => normalizeAsset('USDC', ''), /issuer/);
});

test('engine: paymentMatchesInvoice requires memo + wallet + asset all match', () => {
  const inv = makeInvoice();
  assert.equal(paymentMatchesInvoice(makePayment(), inv), true);
  assert.equal(paymentMatchesInvoice(makePayment({ memo: 'SF-OTHER' }), inv), false);
  assert.equal(paymentMatchesInvoice(makePayment({ memo: '' }), inv), false);
  assert.equal(paymentMatchesInvoice(makePayment({ to: WALLET_B }), inv), false);
  assert.equal(paymentMatchesInvoice(makePayment({ asset: XLM }), inv), false);
  assert.equal(paymentMatchesInvoice(makePayment({ asset: { code: 'USDC', issuer: WALLET_B } }), inv), false);
});

test('engine: generateMemoCode format, unambiguous alphabet, uniqueness and exhaustion', () => {
  const codes = new Set();
  for (let i = 0; i < 100; i++) {
    const c = generateMemoCode([...codes]);
    assert.match(c, /^SF-[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/);
    assert.ok(!/[01ILO]/.test(c.slice(3)));
    assert.ok(!codes.has(c));
    codes.add(c);
  }
  const original = crypto.randomBytes;
  crypto.randomBytes = () => Buffer.alloc(6); // always yields SF-AAAAAA
  try {
    assert.throws(() => generateMemoCode(['SF-AAAAAA']), /unique memo code/);
  } finally {
    crypto.randomBytes = original;
  }
});

test('engine: reconcile is pure, empty-safe, and exposes constants/emptyReceived', () => {
  const inv = makeInvoice();
  const pay = makePayment();
  const invBefore = JSON.stringify(inv);
  const payBefore = JSON.stringify(pay);
  const out = reconcile([inv], [pay]);
  assert.equal(JSON.stringify(inv), invBefore);
  assert.equal(JSON.stringify(pay), payBefore);
  assert.notEqual(out.invoices[0], inv);
  assert.equal(emptyReceived(inv), '0.0');
  assert.deepEqual(STATUSES, ['UNPAID', 'PARTIAL', 'PAID', 'OVERPAID']);
  const empty = reconcile([], []);
  assert.deepEqual(empty, { invoices: [], applied: [], unmatched: [], duplicates: [] });
});

test('engine: reconcile handles exact, partial accumulation, overpaid and multiple invoices', () => {
  const invA = makeInvoice({ memoCode: 'SF-AAA222', amount: '100' });
  const invB = makeInvoice({ id: 'inv-2', memoCode: 'SF-BBB333', amount: '2', asset: XLM, receivingWallet: WALLET_B });
  const invC = makeInvoice({ id: 'inv-3', memoCode: 'SF-CCC444', amount: '50' });
  let out = reconcile([invA, invB, invC], [
    makePayment({ txId: 'a1', memo: 'SF-AAA222', amount: '40', from: 'P1' }),
    makePayment({ txId: 'a2', memo: 'SF-AAA222', amount: '35.5', from: 'P2' }),
    makePayment({ txId: 'b1', memo: 'SF-BBB333', to: WALLET_B, asset: XLM, amount: '2.0000001' }),
    makePayment({ txId: 'c1', memo: 'SF-CCC444', amount: '50' }),
  ]);
  const byMemo = Object.fromEntries(out.invoices.map((i) => [i.memoCode, i]));
  assert.equal(byMemo['SF-AAA222'].status, 'PARTIAL');
  assert.equal(byMemo['SF-AAA222'].receivedAmount, '75.5');
  assert.equal(byMemo['SF-AAA222'].payments.length, 2);
  assert.equal(byMemo['SF-BBB333'].status, 'OVERPAID');
  assert.equal(byMemo['SF-CCC444'].status, 'PAID');
  out = reconcile(out.invoices, [makePayment({ txId: 'a3', memo: 'SF-AAA222', amount: '24.5' })]);
  assert.equal(out.invoices[0].status, 'PAID');
  assert.equal(out.invoices[0].receivedAmount, '100.0');
});

test('engine: reconcile sends wrong memo, wallet and asset to unmatched', () => {
  const inv = makeInvoice();
  const out = reconcile([inv], [
    makePayment({ txId: 'wm', memo: 'SF-WRONG2' }),
    makePayment({ txId: 'ww', to: WALLET_B }),
    makePayment({ txId: 'wa', asset: XLM }),
    makePayment({ txId: 'wf', asset: { code: 'USDC', issuer: WALLET_B } }),
  ]);
  assert.equal(out.invoices[0].status, 'UNPAID');
  assert.equal(out.invoices[0].payments.length, 0);
  assert.deepEqual(out.unmatched.map((p) => p.txId), ['wm', 'ww', 'wa', 'wf']);
});

test('engine: duplicates counted once for matched and unmatched within and across batches', () => {
  const inv = makeInvoice();
  const matched = makePayment({ txId: 'tx-m', amount: '50' });
  const unmatched = makePayment({ txId: 'tx-u', memo: 'SF-NOPE22' });
  const first = reconcile([inv], [matched, { ...matched }, unmatched, { ...unmatched }]);
  assert.equal(first.invoices[0].receivedAmount, '50.0');
  assert.equal(first.applied.length, 1);
  assert.equal(first.unmatched.length, 1);
  assert.equal(first.duplicates.length, 2);
  const second = reconcile(first.invoices, [matched]);
  assert.equal(second.invoices[0].receivedAmount, '50.0');
  assert.equal(second.duplicates.length, 1);
  assert.equal(second.applied.length, 0);
});

test('engine: reconcileAll recomputes and applyReconciliation persists all outcomes', () => {
  const inv = makeInvoice({ payments: [{ txId: 'stale', from: 'X', amount: '99', asset: USDC, memo: 'SF-ABC234' }], receivedAmount: '99.0', status: 'PARTIAL' });
  const pays = [
    makePayment({ txId: 'tx-1', amount: '60' }),
    makePayment({ txId: 'tx-2', amount: '40' }),
    makePayment({ txId: 'tx-u', memo: 'SF-NOPE22' }),
  ];
  const full = reconcileAll([inv], pays);
  assert.equal(full.invoices[0].status, 'PAID');
  assert.equal(full.invoices[0].receivedAmount, '100.0');
  assert.deepEqual(full.invoices[0].payments.map((p) => p.txId), ['tx-1', 'tx-2']);

  const dir = tmpDir('sf-engine-apply-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    store.data.invoices = [makeInvoice()];
    applyReconciliation(store, reconcile(store.listInvoices(), [makePayment({ txId: 'ap-1', amount: '100' }), makePayment({ txId: 'ap-u', memo: 'SF-NOPE22' })]));
    const reloaded = new Store(store.filePath);
    assert.equal(reloaded.listInvoices()[0].status, 'PAID');
    assert.equal(reloaded.listPayments().length, 2);
    assert.deepEqual(reloaded.listUnmatchedTxIds(), ['ap-u']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ===========================================================================
// 3. invoices (7)

test('invoices: isValidDueDate accepts real calendar dates including leap/century rules', () => {
  for (const d of ['2026-01-01', '2026-12-31', '2024-02-29', '2000-02-29', '2026-04-30']) {
    assert.equal(isValidDueDate(d), true, d);
  }
});

test('invoices: isValidDueDate rejects malformed and impossible dates', () => {
  for (const d of ['2026-02-29', '2026-02-30', '1900-02-29', '2026-04-31', '2026-13-01', '2026-00-10', '2026-01-00', '2026-1-1', '12/31/2026', '', '2026-12-31T00:00:00Z']) {
    assert.equal(isValidDueDate(d), false, d);
  }
});

test('invoices: createInvoice normalizes valid USDC input and auto-watches wallet', () => {
  const dir = tmpDir('sf-inv-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    const inv = createInvoice(store, {
      customer: '  Acme Corp  ', amount: '+150.2500000', asset: ' usdc ',
      dueDate: ' 2026-12-31 ', receivingWallet: ` ${WALLET_A} `,
    }, { usdcIssuer: USDC_ISSUER });
    assert.equal(inv.customer, 'Acme Corp');
    assert.equal(inv.amount, '150.25');
    assert.deepEqual(inv.asset, USDC);
    assert.equal(inv.dueDate, '2026-12-31');
    assert.equal(inv.receivingWallet, WALLET_A);
    assert.equal(inv.status, 'UNPAID');
    assert.equal(inv.receivedAmount, '0.0');
    assert.match(inv.id, /^[0-9a-f-]{36}$/);
    assert.deepEqual(store.listWallets(), [WALLET_A]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('invoices: createInvoice supports XLM and idempotent auto-watch', () => {
  const dir = tmpDir('sf-inv-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    const base = { customer: 'Lumen Co', amount: '5', asset: 'xlm', dueDate: '2026-06-30', receivingWallet: WALLET_A };
    const a = createInvoice(store, base, { usdcIssuer: USDC_ISSUER });
    const b = createInvoice(store, { ...base, amount: '6' }, { usdcIssuer: USDC_ISSUER });
    assert.deepEqual(a.asset, XLM);
    assert.notEqual(a.memoCode, b.memoCode);
    assert.equal(store.listWallets().length, 1);
    assert.equal(store.listInvoices().length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('invoices: createInvoice reports all missing-field errors in details', () => {
  const dir = tmpDir('sf-inv-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    assert.throws(() => createInvoice(store, {}, { usdcIssuer: USDC_ISSUER }), (err) => {
      assert.equal(err.statusCode, 400);
      assert.ok(Array.isArray(err.details));
      assert.ok(err.details.some((m) => /customer/.test(m)));
      assert.ok(err.details.some((m) => /amount/.test(m)));
      assert.ok(err.details.some((m) => /asset/.test(m)));
      assert.ok(err.details.some((m) => /dueDate/.test(m)));
      assert.ok(err.details.some((m) => /receivingWallet/.test(m)));
      return true;
    });
    assert.equal(store.listInvoices().length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('invoices: createInvoice rejects bad amounts, wallets, assets and issuer', () => {
  const dir = tmpDir('sf-inv-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    const good = { customer: 'Co', amount: '1', asset: 'USDC', dueDate: '2026-12-31', receivingWallet: WALLET_A };
    for (const amount of ['0', '-1', '1.12345678', 'abc', null, undefined]) {
      assert.throws(() => createInvoice(store, { ...good, amount }, { usdcIssuer: USDC_ISSUER }), /amount/);
    }
    assert.throws(() => createInvoice(store, { ...good, receivingWallet: 'NOPE' }, { usdcIssuer: USDC_ISSUER }), /public key/);
    assert.throws(() => createInvoice(store, { ...good, asset: 'EURT' }, { usdcIssuer: USDC_ISSUER }), /unsupported asset/);
    assert.throws(() => createInvoice(store, good, { usdcIssuer: 'bad' }), /issuer/);
    assert.throws(() => createInvoice(store, { ...good, dueDate: '2026-02-30' }, { usdcIssuer: USDC_ISSUER }), /dueDate/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('invoices: createInvoice rejects non-object bodies with status 400', () => {
  const dir = tmpDir('sf-inv-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    for (const bad of [null, undefined, [], 'x', 42]) {
      assert.throws(() => createInvoice(store, bad, { usdcIssuer: USDC_ISSUER }), (err) => err.statusCode === 400 && /JSON object/.test(err.message));
    }
    assert.equal(store.listInvoices().length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ===========================================================================
// 4. store (7)

test('store: missing file initializes empty defaults; partial file merges defaults', () => {
  const dir = tmpDir('sf-store-');
  try {
    const file = path.join(dir, 'store.json');
    const empty = new Store(file);
    assert.deepEqual(empty.listInvoices(), []);
    assert.deepEqual(empty.listPayments(), []);
    assert.deepEqual(empty.listWallets(), []);
    assert.deepEqual(empty.listUnmatchedTxIds(), []);
    fs.writeFileSync(file, JSON.stringify({ invoices: [{ memoCode: 'SF-ABC234' }] }));
    const loaded = new Store(file);
    assert.equal(loaded.listInvoices().length, 1);
    assert.deepEqual(loaded.listPayments(), []);
    assert.deepEqual(loaded.listWallets(), []);
    assert.deepEqual(loaded.data.cursors, {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('store: addInvoice persists to disk and reloads identically', () => {
  const dir = tmpDir('sf-store-');
  try {
    const file = path.join(dir, 'store.json');
    const store = new Store(file);
    const inv = makeInvoice();
    assert.equal(store.addInvoice(inv), inv);
    const reloaded = new Store(file);
    assert.deepEqual(reloaded.listInvoices(), [inv]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('store: addPayment inserts once and rejects duplicate txId', () => {
  const dir = tmpDir('sf-store-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    const p = makePayment({ txId: 'tx-same' });
    assert.equal(store.addPayment(p), true);
    assert.equal(store.addPayment({ ...p, amount: '999' }), false);
    assert.equal(store.listPayments().length, 1);
    assert.equal(store.listPayments()[0].amount, '100.0');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('store: wallets add/remove/list and cursors persist', () => {
  const dir = tmpDir('sf-store-');
  try {
    const file = path.join(dir, 'store.json');
    const store = new Store(file);
    store.addWallet(WALLET_A);
    store.addWallet(WALLET_A);
    store.addWallet(WALLET_B);
    assert.deepEqual(store.listWallets(), [WALLET_A, WALLET_B]);
    assert.equal(store.getCursor(WALLET_A), null);
    store.setCursor(WALLET_A, 12345);
    assert.equal(store.getCursor(WALLET_A), '12345');
    const reloaded = new Store(file);
    assert.equal(reloaded.getCursor(WALLET_A), '12345');
    reloaded.removeWallet(WALLET_A);
    assert.deepEqual(reloaded.listWallets(), [WALLET_B]);
    assert.equal(reloaded.getCursor(WALLET_A), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('store: getInvoiceByMemo is trimmed/case-insensitive and null for bad input', () => {
  const dir = tmpDir('sf-store-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    store.addInvoice(makeInvoice({ memoCode: 'SF-ABC234' }));
    assert.equal(store.getInvoiceByMemo('SF-ABC234').memoCode, 'SF-ABC234');
    assert.equal(store.getInvoiceByMemo('  sf-abc234  ').memoCode, 'SF-ABC234');
    assert.equal(store.getInvoiceByMemo('SF-NOPE22'), null);
    assert.equal(store.getInvoiceByMemo(''), null);
    assert.equal(store.getInvoiceByMemo(null), null);
    assert.equal(store.getInvoiceByMemo(123), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('store: unmatched txIds mark/list/clear are idempotent', () => {
  const dir = tmpDir('sf-store-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    store.markUnmatched('tx-u1');
    store.markUnmatched('tx-u1');
    store.markUnmatched('tx-u2');
    assert.deepEqual(store.listUnmatchedTxIds(), ['tx-u1', 'tx-u2']);
    store.clearUnmatched('tx-u1');
    assert.deepEqual(store.listUnmatchedTxIds(), ['tx-u2']);
    store.clearUnmatched('missing');
    assert.deepEqual(store.listUnmatchedTxIds(), ['tx-u2']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('store: save is atomic (no tmp leftover) and corrupt JSON throws on load', () => {
  const dir = tmpDir('sf-store-');
  try {
    const file = path.join(dir, 'store.json');
    const store = new Store(file);
    store.addWallet(WALLET_A);
    assert.equal(fs.existsSync(`${file}.tmp`), false);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).wallets[0], WALLET_A);
    fs.writeFileSync(file, '{not-json');
    assert.throws(() => new Store(file), SyntaxError);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ===========================================================================
// 5. seed (3)

const SEED_PATH = path.join(ROOT, 'seed', 'demo-store.json');

test('seed: seeds an empty store once and sets cursors to now', () => {
  const dir = tmpDir('sf-seed-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    const result = seedIfEmpty(store, SEED_PATH);
    assert.deepEqual(result, { seeded: true, invoices: 10 });
    assert.equal(store.listInvoices().length, 10);
    assert.equal(store.listPayments().length, 10);
    assert.equal(store.listUnmatchedTxIds().length, 2);
    assert.equal(store.listWallets().length, 2);
    for (const w of store.listWallets()) assert.equal(store.getCursor(w), 'now');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('seed: does not overwrite a store that has only wallets, payments or cursors', () => {
  for (const mutate of [
    (s) => s.addWallet(WALLET_A),
    (s) => s.addPayment(makePayment({ txId: 'only-payment' })),
    (s) => s.setCursor(WALLET_A, '123'),
  ]) {
    const dir = tmpDir('sf-seed-');
    try {
      const store = new Store(path.join(dir, 'store.json'));
      mutate(store);
      const before = JSON.stringify(store.data);
      const result = seedIfEmpty(store, SEED_PATH);
      assert.equal(result.seeded, false);
      assert.equal(JSON.stringify(store.data), before);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('seed: missing path is graceful and malformed seed JSON throws', () => {
  const dir = tmpDir('sf-seed-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    assert.equal(seedIfEmpty(store, null).seeded, false);
    assert.equal(seedIfEmpty(store, path.join(dir, 'nope.json')).seeded, false);
    const bad = path.join(dir, 'bad.json');
    fs.writeFileSync(bad, '{bad');
    assert.throws(() => seedIfEmpty(store, bad), SyntaxError);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ===========================================================================
// 6. horizon (7)

test('horizon: normalizes native XLM payment with string memo', () => {
  const p = normalizeHorizonPayment({
    type: 'payment', from: 'GFROM', to: WALLET_A, amount: '10.0000000',
    asset_type: 'native', transaction_hash: 'h1', created_at: '2026-12-05T12:00:00Z',
    paging_token: '101', transaction: { memo: 'SF-ABC234' },
  });
  assert.deepEqual(p, {
    txId: 'h1', from: 'GFROM', to: WALLET_A, amount: '10.0000000', asset: XLM,
    memo: 'SF-ABC234', ledgerCreatedAt: '2026-12-05T12:00:00Z', pagingToken: '101',
  });
});

test('horizon: normalizes credit asset and object-form memo value', () => {
  const p = normalizeHorizonPaymentSafe({
    type: 'payment', from: 'GFROM', to: WALLET_A, amount: '25.5000000',
    asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: USDC_ISSUER,
    transaction_hash: 'h2', paging_token: '102',
    transaction: { memo: { value: 'SF-XYZ789' } },
  });
  assert.deepEqual(p.asset, USDC);
  assert.equal(p.memo, 'SF-XYZ789');
  assert.equal(p.ledgerCreatedAt, null);
});

function normalizeHorizonPaymentSafe(record) {
  return normalizeHorizonPayment(record);
}

test('horizon: accepts both path payment record types and uses destination amount', () => {
  for (const type of ['path_payment_strict_send', 'path_payment_strict_receive']) {
    const p = normalizeHorizonPayment({
      type, from: 'GFROM', to: WALLET_B, amount: '7.0000000',
      asset_type: 'native', transaction_hash: `h-${type}`, paging_token: '7',
      transaction: { memo: 'SF-BBB333' },
    });
    assert.equal(p.amount, '7.0000000');
    assert.equal(p.to, WALLET_B);
    assert.deepEqual(p.asset, XLM);
  }
});

test('horizon: ignores non-payment operations and throws on missing record', () => {
  assert.equal(normalizeHorizonPayment({ type: 'create_account' }), null);
  assert.equal(normalizeHorizonPayment({ type: 'account_merge' }), null);
  assert.equal(normalizeHorizonPayment({ type: 'change_trust' }), null);
  assert.throws(() => normalizeHorizonPayment(null), /missing payment record/);
  assert.throws(() => normalizeHorizonPayment(undefined), /missing payment record/);
});

test('horizon: missing transaction yields empty memo and null ledger time', () => {
  const p = normalizeHorizonPayment({
    type: 'payment', from: 'GFROM', to: WALLET_A, amount: '1.0',
    asset_type: 'native', transaction_hash: 'h3', paging_token: '103',
  });
  assert.equal(p.memo, '');
  assert.equal(p.ledgerCreatedAt, null);
  assert.equal(p.txId, 'h3');
});

test('horizon: fetchWalletPayments builds URL params and surfaces non-OK errors', async () => {
  let seenUrl = null;
  await withFetchMock(async (url) => {
    seenUrl = String(url);
    return jsonRes({ _embedded: { records: [] } });
  }, async () => {
    await fetchWalletPayments('https://horizon.example/', WALLET_A, 'cur-1');
  });
  assert.match(seenUrl, /^https:\/\/horizon\.example\/accounts\/GAKDEMUODSWEDDC65BH3EGAEAU6X6V6CGYS36VWOIY6FIQFEB4U5XCQK\/payments\?/);
  assert.match(seenUrl, /order=asc/);
  assert.match(seenUrl, /limit=50/);
  assert.match(seenUrl, /join=transactions/);
  assert.match(seenUrl, /cursor=cur-1/);

  await withFetchMock(async () => textRes('downstream failure', { ok: false, status: 503 }), async () => {
    await assert.rejects(
      () => fetchWalletPayments('https://horizon.example', WALLET_A, null),
      /Horizon 503.*downstream failure/,
    );
  });
});

test('horizon: scanWallets continues after wallet error and uses payment token fallback', async () => {
  const dir = tmpDir('sf-hor-');
  const original = global.fetch;
  try {
    const store = new Store(path.join(dir, 'store.json'));
    const inv = createInvoice(store, {
      customer: 'Scan Co', amount: '10', asset: 'USDC', dueDate: '2026-12-31', receivingWallet: WALLET_A,
    }, { usdcIssuer: USDC_ISSUER });
    store.addWallet(WALLET_B);
    let calls = 0;
    global.fetch = async (url) => {
      calls++;
      const u = String(url);
      if (u.includes(WALLET_A)) {
        return jsonRes({ _embedded: { records: [
          {
            type: 'payment', from: 'GFROM', to: WALLET_A, amount: '10.0000000',
            asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: USDC_ISSUER,
            transaction_hash: 'tx-scan-1', paging_token: '77',
            transaction: { memo: inv.memoCode },
          },
          { type: 'create_account' }, // no paging_token -> fallback to payment token
        ] } });
      }
      throw new Error('horizon down');
    };
    const summary = await scanWallets(store, { horizonUrl: 'https://h.example', logger: null });
    assert.equal(calls, 2);
    assert.equal(summary.checked, 1);
    assert.equal(summary.applied, 1);
    assert.equal(summary.unmatched, 0);
    assert.equal(summary.errors.length, 1);
    assert.equal(summary.errors[0].wallet, WALLET_B);
    assert.equal(store.getCursor(WALLET_A), '77');
    assert.equal(store.getInvoiceByMemo(inv.memoCode).status, 'PAID');
  } finally {
    global.fetch = original;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ===========================================================================
// 7. report (6)

test('report: buildReport handles defaults, unknown statuses and missing payments arrays', () => {
  const report = buildReport([
    makeInvoice({ memoCode: 'SF-A', status: 'PAID' }),
    makeInvoice({ memoCode: 'SF-B', status: 'WEIRD', payments: undefined }),
  ]);
  assert.equal(report.summary.invoiceCount, 2);
  assert.deepEqual(report.summary.totals, { UNPAID: 0, PARTIAL: 0, PAID: 1, OVERPAID: 0 });
  assert.equal(report.summary.unmatchedPaymentCount, 0);
  assert.equal(report.invoices[1].paymentCount, 0);
  assert.deepEqual(report.invoices[1].payments, []);
  assert.equal(buildReport(null, null).summary.invoiceCount, 0);
});

test('report: buildReport emits valid timestamp, notes and invoice/payment shape', () => {
  const inv = makeInvoice({
    payments: [{ txId: 'tx-1', from: 'GPAYER', amount: '100.0', asset: USDC, memo: 'SF-ABC234', ledgerCreatedAt: '2026-12-02T00:00:00Z' }],
    receivedAmount: '100.0', status: 'PAID',
  });
  const unmatched = [makePayment({ txId: 'tx-u', memo: 'SF-NOPE22' })];
  const report = buildReport([inv], unmatched);
  assert.ok(!Number.isNaN(Date.parse(report.generatedAt)));
  assert.match(report.generatedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.ok(report.notes.some((n) => /TESTNET/i.test(n)));
  assert.ok(report.notes.some((n) => /Not AI|not AI/i.test(n)));
  assert.deepEqual(report.invoices[0], {
    memoCode: 'SF-ABC234', customer: 'Acme Corp', amount: '100.0', asset: 'USDC',
    receivingWallet: WALLET_A, dueDate: '2026-12-31', status: 'PAID', receivedAmount: '100.0',
    feeTolerance: '0.0', shortfallAmount: '0.0', toleranceApplied: false, contractStatus: 'PAID',
    paymentCount: 1,
    payments: [{ txId: 'tx-1', from: 'GPAYER', amount: '100.0', ledgerCreatedAt: '2026-12-02T00:00:00Z' }],
  });
  assert.equal(report.unmatchedPayments.length, 1);
});

test('report: buildCsv emits header/CRLF rows and handles empty arrays', () => {
  const invA = makeInvoice({ memoCode: 'SF-AAA222', status: 'PAID', receivedAmount: '100.0', payments: [{ txId: 't' }] });
  const invB = makeInvoice({ memoCode: 'SF-BBB333', status: 'UNPAID', customer: 'Beta', payments: [] });
  const csv = buildCsv([invA, invB]);
  assert.ok(csv.startsWith('memo_code,customer,amount,asset,status,received_amount,payment_count,due_date,receiving_wallet,payment_tx_hashes,resolution_label,original_memo,resolution_note\r\n'));
  assert.ok(csv.endsWith('\r\n'));
  const lines = csv.trimEnd().split('\r\n');
  assert.equal(lines.length, 3);
  assert.match(lines[1], /^SF-AAA222,Acme Corp,100\.0,USDC,PAID,100\.0,1,2026-12-31,/);
  assert.match(lines[2], /^SF-BBB333,Beta,100\.0,USDC,UNPAID,0\.0,0,2026-12-31,/);
  assert.equal(buildCsv([]), 'memo_code,customer,amount,asset,status,received_amount,payment_count,due_date,receiving_wallet,payment_tx_hashes,resolution_label,original_memo,resolution_note\r\n');
});

test('report: CSV escaping handles commas, quotes, newlines and formula prefixes', () => {
  const customers = ['Acme, Inc', 'Say "Hi"', 'Line1\nLine2', '=SUM(A1)', '+1+2', '-cmd', '@cmd', '\tcmd'];
  const invoices = customers.map((customer, i) => makeInvoice({ memoCode: `SF-C${i}`, customer, payments: [] }));
  const lines = buildCsv(invoices).trimEnd().split('\r\n');
  assert.equal(lines.length, 1 + customers.length);
  assert.ok(lines[1].includes('"Acme, Inc"'));
  assert.ok(lines[2].includes('"Say ""Hi"""'));
  assert.ok(lines[3].includes('"Line1\nLine2"'));
  for (let j = 0; j < 5; j++) {
    const line = lines[4 + j];
    assert.match(line, /(?:^|,)'[=+\-@\t]/, `formula neutralized row ${j}: ${line}`);
  }
});

test('report: buildHtml escapes all untrusted fields and shows unmatched only when present', () => {
  const inv = makeInvoice({
    memoCode: 'SF-EVIL23', customer: '<img src=x onerror=alert(1)>', status: 'PARTIAL',
    receivedAmount: '1.0',
    payments: [{ txId: 'tx-1', from: 'GPAYER', amount: '1.0', ledgerCreatedAt: null }],
  });
  const unmatched = [makePayment({ txId: '<tx>', from: '<from>', amount: '2.0', asset: { code: 'USDC' }, memo: '<memo>' })];
  const html = buildHtml(buildReport([inv], unmatched));
  assert.ok(!html.includes('<img src=x'));
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(html.includes('&lt;tx&gt;'));
  assert.ok(html.includes('&lt;memo&gt;'));
  assert.match(html, /Unmatched payments/);
  const emptyHtml = buildHtml(buildReport([], []));
  assert.ok(!emptyHtml.includes('Unmatched payments'));
  assert.ok(emptyHtml.includes('No invoices yet.'));
});

test('report: buildHtml has mobile viewport/responsive CSS, badges and summary counts', () => {
  const html = buildHtml(buildReport([
    makeInvoice({ memoCode: 'SF-A', status: 'PAID', payments: [] }),
    makeInvoice({ memoCode: 'SF-B', status: 'UNPAID', payments: [] }),
  ], [makePayment({ txId: 'tx-u' })]));
  assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
  assert.match(html, /@media \(max-width: 720px\)/);
  assert.match(html, /overflow-x: auto/);
  assert.match(html, /class="badge paid"/);
  assert.match(html, /class="badge unpaid"/);
  assert.match(html, /2 invoices/);
  assert.match(html, /1 paid, 0 partial/);
  assert.match(html, /1 unmatched payments/);
  assert.match(html, /Honest limits/);
  assert.match(html, /4 completed trials/i);
  assert.match(html, /role-only/i);
  assert.match(html, /zero paying users/i);
  assert.match(html, /zero revenue/i);
  assert.match(html, /Pricing hypotheses \(\$5–9\/\$19\/\$49\) are unvalidated/);
});

// ===========================================================================
// 8. config (4)

const CONFIG_ENV_KEYS = [
  'HORIZON_URL', 'SOROBAN_RPC_URL', 'USDC_ISSUER', 'PORT', 'WATCH_WALLETS',
  'DATA_DIR', 'STORE_FILE', 'DEMO_SEED', 'SEED_FILE', 'SETTLEMENT_CONTRACT_ID', 'NODE_ENV',
  'SOROBAN_OPERATOR_SECRET', 'INTENT_SECRET', 'MERCHANT_TOKENS', 'DATABASE_URL',
];

function withFreshConfig(setup, check) {
  const saved = {};
  for (const k of CONFIG_ENV_KEYS) saved[k] = process.env[k];
  const origCwd = process.cwd();
  const configPath = require.resolve('../server/config');
  const savedCache = require.cache[configPath];
  const dir = tmpDir('sf-config-');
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

test('config: defaults apply when no env or .env exists', () => {
  withFreshConfig(() => {}, (cfg) => {
    assert.equal(cfg.HORIZON_URL, 'https://horizon-testnet.stellar.org');
    assert.equal(cfg.SOROBAN_RPC_URL, 'https://soroban-testnet.stellar.org');
    assert.equal(cfg.USDC_ISSUER, USDC_ISSUER);
    assert.equal(cfg.PORT, '3000');
    assert.equal(cfg.DATA_DIR, 'data');
    assert.equal(cfg.STORE_FILE, 'store.json');
    assert.equal(cfg.DEMO_SEED, '');
    assert.equal(cfg.SETTLEMENT_CONTRACT_ID, '');
    assert.equal(cfg.isTest, false);
  });
});

test('config: reads .env comments, quotes, whitespace and values containing =', () => {
  withFreshConfig((dir) => {
    fs.writeFileSync(path.join(dir, '.env'), [
      '# comment',
      '',
      'HORIZON_URL="https://example.test/h"',
      "SOROBAN_RPC_URL='https://rpc.test/path?a=b'",
      'PORT = 4567 ',
      'USDC_ISSUER=GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
      'no-equals-line',
    ].join('\r\n'));
  }, (cfg) => {
    assert.equal(cfg.HORIZON_URL, 'https://example.test/h');
    assert.equal(cfg.SOROBAN_RPC_URL, 'https://rpc.test/path?a=b');
    assert.equal(cfg.PORT, '4567');
    assert.equal(cfg.USDC_ISSUER, USDC_ISSUER);
  });
});

test('config: process.env overrides .env values', () => {
  withFreshConfig((dir) => {
    fs.writeFileSync(path.join(dir, '.env'), 'PORT=1111\nHORIZON_URL=https://from-file.test\n');
    process.env.PORT = '2222';
    process.env.HORIZON_URL = 'https://from-env.test';
  }, (cfg) => {
    assert.equal(cfg.PORT, '2222');
    assert.equal(cfg.HORIZON_URL, 'https://from-env.test');
  });
});

test('config: isTest is true only for NODE_ENV=test', () => {
  withFreshConfig(() => { process.env.NODE_ENV = 'test';
}, (cfg) => {
    assert.equal(cfg.isTest, true);
  });
  withFreshConfig(() => { process.env.NODE_ENV = 'production'; }, (cfg) => {
    assert.equal(cfg.isTest, false);
  });
});

// ===========================================================================
// 9. attestation (8)

test('attest: sha256Hex matches known vectors', () => {
  assert.equal(attest.sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(attest.sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(attest.sha256Hex(Buffer.from('abc')), attest.sha256Hex('abc'));
});

test('attest: canonicalJson sorts keys recursively and preserves arrays/primitives', () => {
  assert.equal(attest.canonicalJson({ b: 1, a: 2 }), '{"a":2,"b":1}');
  assert.equal(attest.canonicalJson({ z: { b: 1, a: 2 }, a: [3, { y: 1, x: 2 }] }), '{"a":[3,{"x":2,"y":1}],"z":{"a":2,"b":1}}');
  assert.equal(attest.canonicalJson(null), 'null');
  assert.equal(attest.canonicalJson(true), 'true');
  assert.equal(attest.canonicalJson(42), '42');
  assert.equal(attest.canonicalJson('a"b\\c\n'), '"a\\"b\\\\c\\n"');
  assert.equal(attest.canonicalJson({ 'ключ': 'значение' }), '{"ключ":"значение"}');
});

test('attest: canonicalInvoiceRecord maps XLM and USDC records to Rust struct fields', () => {
  const inv = makeInvoice({
    amount: '5.0', asset: XLM, dueDate: '2026-12-31',
    payments: [{ txId: 'tx-1', from: 'GPAYER', amount: '5.0', asset: XLM, memo: 'SF-ABC234' }],
  });
  const xlmRec = attest.canonicalInvoiceRecord(inv);
  assert.deepEqual(xlmRec, {
    memo_code: 'SF-ABC234', customer: 'Acme Corp', amount_stroops: '50000000',
    asset: 'NativeXlm', due_date: attest.dueDateToUnix('2026-12-31').toString(),
    payments: [{ tx_id: 'tx-1', from: 'GPAYER', amount_stroops: '50000000', asset: 'NativeXlm' }],
  });
  const usdcRec = attest.canonicalInvoiceRecord(makeInvoice({ asset: USDC, payments: [{ txId: 'tx-2', from: 'P', amount: '12.5', asset: USDC }] }));
  assert.equal(usdcRec.asset, 'Usdc');
  assert.equal(usdcRec.payments[0].asset, 'Usdc');
  assert.equal(usdcRec.payments[0].amount_stroops, '125000000');
});

test('attest: canonicalReportRecord derives Unpaid/Partial/Paid/Overpaid', () => {
  const base = { memoCode: 'SF-ABC234', amount: '100', payments: [] };
  assert.equal(attest.canonicalReportRecord(base).status, 'Unpaid');
  assert.equal(attest.canonicalReportRecord({ ...base, payments: [{ amount: '1' }] }).status, 'Partial');
  assert.equal(attest.canonicalReportRecord({ ...base, payments: [{ amount: '60' }, { amount: '40' }] }).status, 'Paid');
  const over = attest.canonicalReportRecord({ ...base, payments: [{ amount: '100.0000001' }] });
  assert.equal(over.status, 'Overpaid');
  assert.equal(over.amount_stroops, '1000000000');
  assert.equal(over.received_stroops, '1000000001');
  assert.equal(over.payment_count, '1');
});

test('attest: dueDateToUnix returns UTC midnight unix seconds incl leap and 0099', () => {
  assert.equal(attest.dueDateToUnix('1970-01-01'), 0n);
  assert.equal(attest.dueDateToUnix('2026-12-31'), 1798675200n);
  assert.equal(attest.dueDateToUnix('2024-02-29'), 1709164800n);
  assert.equal(attest.dueDateToUnix('2000-02-29'), 951782400n);
  const d0099 = new Date(0);
  d0099.setUTCFullYear(99, 0, 1);
  assert.equal(attest.dueDateToUnix('0099-01-01'), BigInt(d0099.getTime() / 1000));
});

test('attest: dueDateToUnix rejects malformed and impossible dates', () => {
  for (const d of ['not-a-date', '', '2026-1-1', '2026-02-30', '2026-02-29', '2026-04-31', '2026-13-01', '1900-02-29', null, 20261231]) {
    assert.throws(() => attest.dueDateToUnix(d), /bad dueDate/, String(d));
  }
});

test('attest: invoiceHash/reportHash match the on-chain proof commitments for SF-KTBXNV', () => {
  const seed = JSON.parse(fs.readFileSync(SEED_PATH, 'utf8'));
  const inv = seed.invoices.find((i) => i.memoCode === 'SF-KTBXNV');
  const onchain = JSON.parse(fs.readFileSync(path.join(ROOT, 'proofs', 'onchain-registry.json'), 'utf8'));
  assert.equal(attest.invoiceHash(inv), onchain.commitments.invoiceHash);
  assert.equal(attest.reportHash(inv), onchain.commitments.reportHash);
  assert.equal(attest.invoiceHash(inv), attest.invoiceHash(structuredClone(inv)));
  assert.match(attest.invoiceHash(inv), TX_RE);
  assert.match(attest.reportHash(inv), TX_RE);
});

test('attest: wasmHash matches committed wasm and deploy proof', () => {
  const wasm = fs.readFileSync(path.join(ROOT, 'contracts', 'settlement-registry', 'settlement_registry.wasm'));
  const deploy = JSON.parse(fs.readFileSync(path.join(ROOT, 'proofs', 'soroban-deploy.json'), 'utf8'));
  assert.equal(attest.wasmHash(wasm), deploy.wasmSha256);
  assert.equal(attest.sha256Hex(wasm), deploy.wasmSha256);
  assert.match(deploy.wasmSha256, TX_RE);
});

// ===========================================================================
// 10. stellar helpers (8)

test('stellar: assetToSdk handles native, issued and invalid assets', () => {
  assert.equal(stellar.assetToSdk(XLM).isNative(), true);
  const usdc = stellar.assetToSdk(USDC);
  assert.equal(usdc.getCode(), 'USDC');
  assert.equal(usdc.getIssuer(), USDC_ISSUER);
  assert.throws(() => stellar.assetToSdk(null), /asset object required/);
  assert.throws(() => stellar.assetToSdk({ code: 'USDC' }), /issuer/);
});

test('stellar: buildPaymentTx XLM decodes with op, memo, sequence and hex hash', () => {
  const kp = sdk.Keypair.random();
  const { xdr, hash } = stellar.buildPaymentTx({
    secret: kp.secret(), destination: DEST, asset: XLM, amount: '5.0000000',
    memo: 'SF-ABC234', sequence: '1234',
  });
  assert.match(hash, TX_RE);
  const tx = sdk.TransactionBuilder.fromXDR(xdr, sdk.Networks.TESTNET);
  assert.equal(tx.source, kp.publicKey());
  assert.equal(tx.sequence, '1235');
  assert.equal(tx.operations.length, 1);
  assert.equal(tx.operations[0].type, 'payment');
  assert.equal(tx.operations[0].destination, DEST);
  assert.equal(tx.operations[0].asset.isNative(), true);
  assert.equal(tx.operations[0].amount, '5.0000000');
  assert.equal(tx.memo.type, 'text');
  const memoVal = tx.memo.value instanceof Uint8Array ? Buffer.from(tx.memo.value).toString('utf8') : String(tx.memo.value);
  assert.equal(memoVal.trim(), 'SF-ABC234');
  assert.equal(stellar.txHashHex({ hash: () => new Uint8Array([0xab, 0xcd]) }), 'abcd');
});

test('stellar: buildPaymentTx USDC uses exact issuer and rejects invalid amounts', () => {
  const kp = sdk.Keypair.random();
  const { xdr } = stellar.buildPaymentTx({
    secret: kp.secret(), destination: DEST, asset: USDC, amount: '12.5',
    memo: 'SF-USDC23', sequence: '7',
  });
  const op = sdk.TransactionBuilder.fromXDR(xdr, sdk.Networks.TESTNET).operations[0];
  assert.equal(op.asset.isNative(), false);
  assert.equal(op.asset.getCode(), 'USDC');
  assert.equal(op.asset.getIssuer(), USDC_ISSUER);
  for (const bad of ['0', '0.0', '1.12345678', '-1', 'abc', '']) {
    assert.throws(() => stellar.buildPaymentTx({
      secret: kp.secret(), destination: DEST, asset: USDC, amount: bad, memo: 'SF-USDC23', sequence: '7',
    }), /amount/, bad);
  }
});

test('stellar: buildTrustlineTx builds changeTrust and rejects bad limits', () => {
  const kp = sdk.Keypair.random();
  const { xdr, hash } = stellar.buildTrustlineTx({
    secret: kp.secret(), asset: USDC, limit: '10000', sequence: '42',
  });
  assert.match(hash, TX_RE);
  const tx = sdk.TransactionBuilder.fromXDR(xdr, sdk.Networks.TESTNET);
  assert.equal(tx.operations.length, 1);
  assert.equal(tx.operations[0].type, 'changeTrust');
  assert.equal(tx.operations[0].line.getCode(), 'USDC');
  assert.equal(tx.operations[0].line.getIssuer(), USDC_ISSUER);
  assert.equal(tx.operations[0].limit, '10000.0000000');
  assert.throws(() => stellar.buildTrustlineTx({
    secret: kp.secret(), asset: USDC, limit: 'bad', sequence: '42',
  }), /bad amount for tx/);
});

test('stellar: friendbotFund and getAccount handle success/failure/non-JSON', async () => {
  const kp = sdk.Keypair.random();
  let seen = null;
  await withFetchMock(async (url) => {
    seen = String(url);
    return textRes(JSON.stringify({ hash: 'abc123' }));
  }, async () => {
    const r = await stellar.friendbotFund(kp.publicKey());
    assert.deepEqual(r, { ok: true, hash: 'abc123' });
  });
  assert.ok(seen.includes(encodeURIComponent(kp.publicKey())));
  await withFetchMock(async () => textRes('plain ok'), async () => {
    assert.deepEqual(await stellar.friendbotFund(kp.publicKey()), { ok: true, hash: null });
  });
  await withFetchMock(async () => textRes('nope', { ok: false, status: 400 }), async () => {
    const r = await stellar.friendbotFund(kp.publicKey());
    assert.equal(r.ok, false);
    assert.match(r.detail, /friendbot 400: nope/);
  });
  await withFetchMock(async () => jsonRes({ account_id: kp.publicKey() }), async () => {
    assert.equal((await stellar.getAccount('https://h', kp.publicKey())).account_id, kp.publicKey());
  });
  await withFetchMock(async () => textRes('missing', { ok: false, status: 404 }), async () => {
    assert.equal(await stellar.getAccount('https://h', kp.publicKey()), null);
  });
});

test('stellar: submitTx returns hash and parses Horizon result_codes errors', async () => {
  await withFetchMock(async (url, opts) => {
    assert.match(String(url), /\/transactions$/);
    assert.equal(opts.method, 'POST');
    assert.match(opts.body, /^tx=/);
    return jsonRes({ hash: 'deadbeef' });
  }, async () => {
    assert.deepEqual(await stellar.submitTx('https://h/', 'XDR'), { hash: 'deadbeef' });
  });
  await withFetchMock(async () => textRes(JSON.stringify({ extras: { result_codes: { transaction: 'tx_bad_seq' } } }), { ok: false, status: 400 }), async () => {
    await assert.rejects(() => stellar.submitTx('https://h', 'XDR'), /Horizon submit -> 400: result_codes=.*tx_bad_seq/);
  });
  await withFetchMock(async () => textRes('raw failure', { ok: false, status: 500 }), async () => {
    await assert.rejects(() => stellar.submitTx('https://h', 'XDR'), /Horizon submit -> 500: raw failure/);
  });
});

test('stellar: waitForTx returns success, throws unsuccessful and times out on 404', async () => {
  await withFetchMock(async () => jsonRes({ successful: true, hash: 'tx1' }), async () => {
    const tx = await stellar.waitForTx('https://h', 'tx1', { timeoutMs: 100, intervalMs: 1 });
    assert.equal(tx.hash, 'tx1');
  });
  await withFetchMock(async () => jsonRes({ successful: false, result_xdr: 'BAD' }), async () => {
    await assert.rejects(() => stellar.waitForTx('https://h', 'tx2', { timeoutMs: 100, intervalMs: 1 }), /NOT successful.*BAD/);
  });
  await withFetchMock(async () => textRes('not found', { ok: false, status: 404 }), async () => {
    await assert.rejects(() => stellar.waitForTx('https://h', 'tx3', { timeoutMs: -1, intervalMs: 1 }), /timeout waiting for tx tx3/);
  });
  const t0 = Date.now();
  await stellar.sleep(5);
  assert.ok(Date.now() - t0 >= 0);
});

test('stellar: tryCircleFaucet handles second-endpoint success and all-failure attempts', async () => {
  let calls = 0;
  await withFetchMock(async (url, opts) => {
    calls++;
    assert.equal(opts.method, 'POST');
    assert.match(String(opts.body), /"blockchain":"stellar"/);
    if (calls === 1) return textRes('nope', { ok: false, status: 404 });
    return textRes('faucet ok', { ok: true, status: 200 });
  }, async () => {
    const r = await stellar.tryCircleFaucet(WALLET_A, { timeoutMs: 100 });
    assert.equal(r.ok, true);
    assert.match(r.endpoint, /api\/testnet\/stellar/);
    assert.equal(r.detail, 'faucet ok');
  });
  await withFetchMock(async () => { throw Object.assign(new Error('network down'), { name: 'TypeError' }); }, async () => {
    const r = await stellar.tryCircleFaucet(WALLET_A, { timeoutMs: 100 });
    assert.equal(r.ok, false);
    assert.equal(r.attempts.length, 2);
    assert.ok(r.attempts.every((a) => /TypeError: network down/.test(a)));
  });
});

// ===========================================================================
// 11. wallets (5)

test('wallets: parseEnvFile handles missing files, comments, blanks, CRLF and = in values', () => {
  const dir = tmpDir('sf-wallets-');
  try {
    const file = path.join(dir, '.env');
    assert.deepEqual(wallets.parseEnvFile(file), {});
    fs.writeFileSync(file, '# comment\r\n\r\nA=1\r\n  B = two words \r\nC=https://x.test/?a=b\r\nNO_EQUALS\r\n');
    assert.deepEqual(wallets.parseEnvFile(file), { A: '1', B: 'two words', C: 'https://x.test/?a=b' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('wallets: ensureWallets creates all 4 roles and writes only .env secrets', () => {
  const dir = tmpDir('sf-wallets-');
  try {
    const file = path.join(dir, '.env');
    const result = wallets.ensureWallets(file);
    assert.deepEqual(Object.keys(result.roles).sort(), [...wallets.ROLES].sort());
    assert.deepEqual(result.created, wallets.ROLES);
    const written = fs.readFileSync(file, 'utf8');
    for (const role of wallets.ROLES) {
      assert.match(written, new RegExp(`^${role}_SECRET=S[A-Z2-7]{55}$`, 'm'));
      assert.match(written, new RegExp(`^${role}_PUBLIC=G[A-Z2-7]{55}$`, 'm'));
      assert.equal(result.roles[role].keypair.publicKey(), result.roles[role].publicKey);
    }
    const printable = JSON.stringify(result.roles);
    for (const m of written.matchAll(/SECRET=(S[A-Z2-7]{55})/g)) {
      assert.ok(!printable.includes(m[1]));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('wallets: ensureWallets is idempotent and reuses existing keys without appending', () => {
  const dir = tmpDir('sf-wallets-');
  try {
    const file = path.join(dir, '.env');
    const first = wallets.ensureWallets(file);
    const content = fs.readFileSync(file, 'utf8');
    const second = wallets.ensureWallets(file);
    assert.deepEqual(second.created, []);
    assert.equal(fs.readFileSync(file, 'utf8'), content);
    for (const role of wallets.ROLES) {
      assert.equal(second.roles[role].publicKey, first.roles[role].publicKey);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('wallets: ensureWallets fills only missing roles and preserves existing content', () => {
  const dir = tmpDir('sf-wallets-');
  try {
    const file = path.join(dir, '.env');
    const existingKp = sdk.Keypair.random();
    fs.writeFileSync(file, `# existing\nCUSTOM=keep\nMERCHANT1_SECRET=${existingKp.secret()}\nMERCHANT1_PUBLIC=${existingKp.publicKey()}`);
    const result = wallets.ensureWallets(file);
    assert.deepEqual(result.created, ['MERCHANT2', 'PAYER1', 'PAYER2']);
    assert.equal(result.roles.MERCHANT1.publicKey, existingKp.publicKey());
    const written = fs.readFileSync(file, 'utf8');
    assert.ok(written.includes('CUSTOM=keep'));
    assert.ok(written.includes(`MERCHANT1_SECRET=${existingKp.secret()}`));
    assert.ok(written.includes('PAYER2_PUBLIC='));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('wallets: ensureWallets throws on invalid secret without modifying .env', () => {
  const dir = tmpDir('sf-wallets-');
  try {
    const file = path.join(dir, '.env');
    const original = 'MERCHANT1_SECRET=not-a-secret\n';
    fs.writeFileSync(file, original);
    assert.throws(() => wallets.ensureWallets(file), /not a valid Stellar secret key/);
    assert.equal(fs.readFileSync(file, 'utf8'), original);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ===========================================================================
// 12. soroban helpers (6)

test('soroban: sentHash reads all SDK v17 hash locations and throws when absent', () => {
  assert.equal(soroban.sentHash({ hash: 'a' }), 'a');
  assert.equal(soroban.sentHash({ sendTransactionResponse: { hash: 'b' } }), 'b');
  assert.equal(soroban.sentHash({ getTransactionResponse: { hash: 'c' } }), 'c');
  assert.equal(soroban.sentHash({ getTransactionResponse: { txHash: 'd' } }), 'd');
  assert.throws(() => soroban.sentHash({}), /could not read tx hash/);
  assert.throws(() => soroban.sentHash(null), /could not read tx hash/);
});

test('soroban: nodeSigner/rpcServer/clientFromContractId exports work offline', () => {
  const kp = sdk.Keypair.random();
  const signer = soroban.nodeSigner(kp);
  assert.equal(typeof signer, 'object');
  assert.equal(typeof signer.signTransaction, 'function');
  const server = soroban.rpcServer('https://soroban-testnet.stellar.org');
  assert.equal(String(server.serverURL), 'https://soroban-testnet.stellar.org/');
  assert.equal(typeof soroban.clientFromContractId, 'function');
});

test('soroban: clientFromWasm loads committed contract spec offline', async () => {
  const wasmPath = path.join(ROOT, 'contracts', 'settlement-registry', 'settlement_registry.wasm');
  const client = await soroban.clientFromWasm(wasmPath, {
    contractId: 'CADQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQP5KR',
    rpcUrl: 'https://soroban-testnet.stellar.org',
    networkPassphrase: sdk.Networks.TESTNET,
    allowHttp: false,
  });
  const names = client.spec.funcs().map((f) => String(f.name));
  for (const fn of [
    'register_invoice', 'record_payment', 'invoice_status', 'get_invoice',
    'record_invoice_hash', 'get_invoice_hash', 'record_report_hash', 'get_report_hash',
  ]) assert.ok(names.includes(fn), fn);
});

test('soroban: pollTransaction returns SUCCESS, throws FAILED and times out', async () => {
  assert.deepEqual(await soroban.pollTransaction({ getTransaction: async () => ({ status: 'SUCCESS', x: 1 }) }, 'h'), { status: 'SUCCESS', x: 1 });
  await assert.rejects(
    () => soroban.pollTransaction({ getTransaction: async () => ({ status: 'FAILED' }) }, 'h-bad'),
    /transaction h-bad FAILED/,
  );
  await assert.rejects(
    () => soroban.pollTransaction({ getTransaction: async () => ({ status: 'PROCESSING' }) }, 'h-timeout', { timeoutMs: -1 }),
    /timeout waiting for tx h-timeout/,
  );
});

test('soroban: invoke signs/sends via dynamic client and returns txHash/result', async () => {
  const kp = sdk.Keypair.random();
  let calledArgs = null;
  let calledOpts = null;
  const fakeClient = {
    record_payment: async (args) => {
      calledArgs = args;
      return {
        signAndSend: async (opts) => {
          calledOpts = opts;
          return { sendTransactionResponse: { hash: 'invoke-hash' } };
        },
        result: { ok: true },
      };
    },
  };
  const out = await soroban.invoke(fakeClient, 'record_payment', { memo_code: 'SF-ABC234' }, { keypair: kp });
  assert.deepEqual(out, { txHash: 'invoke-hash', result: { ok: true } });
  assert.deepEqual(calledArgs, { memo_code: 'SF-ABC234' });
  assert.equal(typeof calledOpts.signTransaction, 'object');
  assert.equal(typeof calledOpts.signTransaction.signTransaction, 'function');
});

test('soroban: read simulates via dynamic client and returns result', async () => {
  let simulated = false;
  const fakeClient = {
    get_invoice: async (args) => {
      assert.deepEqual(args, { memo_code: 'SF-ABC234' });
      return {
        simulate: async () => { simulated = true; },
        result: { value: { memo_code: 'SF-ABC234' } },
      };
    },
  };
  const result = await soroban.read(fakeClient, 'get_invoice', { memo_code: 'SF-ABC234' });
  assert.equal(simulated, true);
  assert.deepEqual(result, { value: { memo_code: 'SF-ABC234' } });
});

// ===========================================================================
// 13. committed artifacts: wasm, contract, proofs, seed (7)

test('artifacts: committed wasm has wasm magic bytes, non-trivial size and matching deploy hash', () => {
  const wasm = fs.readFileSync(path.join(ROOT, 'contracts', 'settlement-registry', 'settlement_registry.wasm'));
  assert.deepEqual([...wasm.subarray(0, 4)], [0x00, 0x61, 0x73, 0x6d]);
  assert.ok(wasm.length > 1000);
  assert.equal(attest.wasmHash(wasm), JSON.parse(fs.readFileSync(path.join(ROOT, 'proofs', 'soroban-deploy.json'), 'utf8')).wasmSha256);
});

test('artifacts: Rust contract source has all functions, errors, statuses and honest notes', () => {
  const src = fs.readFileSync(path.join(ROOT, 'contracts', 'settlement-registry', 'src', 'lib.rs'), 'utf8');
  for (const fn of [
    'register_invoice', 'record_payment', 'invoice_status', 'get_invoice',
    'record_invoice_hash', 'get_invoice_hash', 'record_report_hash', 'get_report_hash',
  ]) assert.ok(src.includes(`pub fn ${fn}`), fn);
  for (const err of ['InvoiceAlreadyExists = 1', 'InvoiceNotFound = 2', 'DuplicatePayment = 3', 'AssetMismatch = 4', 'InvalidAmount = 5']) {
    assert.ok(src.includes(err), err);
  }
  assert.ok(src.includes('fn status_of'));
  assert.ok(src.includes('Status::Unpaid') && src.includes('Status::Overpaid'));
  assert.ok(src.includes('no_std'));
  assert.ok(/testnet only/i.test(src));
  assert.ok(/not ai|not AI/i.test(src));
});

test('artifacts: proof-cases.json has 7/7 passed cases with valid tx hashes', () => {
  const proof = JSON.parse(fs.readFileSync(path.join(ROOT, 'proofs', 'proof-cases.json'), 'utf8'));
  assert.equal(proof.network, 'TESTNET');
  assert.equal(proof.horizon, 'https://horizon-testnet.stellar.org');
  assert.equal(proof.cases.length, 7);
  assert.equal(proof.passed, 7);
  assert.equal(proof.failed, 0);
  assert.deepEqual(proof.cases.map((c) => c.id), [1, 2, 3, 4, 5, 6, 7]);
  for (const c of proof.cases) {
    assert.equal(c.ok, true);
    assert.ok(c.txHashes.length >= 1);
    for (const h of c.txHashes) assert.match(h, TX_RE);
  }
  assert.match(proof.assetUsed, /XLM/);
  assert.match(proof.note, /USDC.*offline unit tests/i);
});

test('artifacts: soroban-deploy.json contract/tx/wasm fields are consistent', () => {
  const deploy = JSON.parse(fs.readFileSync(path.join(ROOT, 'proofs', 'soroban-deploy.json'), 'utf8'));
  assert.equal(deploy.network, 'TESTNET');
  assert.equal(deploy.rpc, 'https://soroban-testnet.stellar.org');
  assert.match(deploy.contractId, /^C[A-Z2-7]{55}$/);
  assert.match(deploy.deployer, /^G[A-Z2-7]{55}$/);
  assert.match(deploy.uploadTxHash, TX_RE);
  assert.match(deploy.deployTxHash, TX_RE);
  assert.ok(deploy.deployLedger > 0);
  assert.match(deploy.supersededInstance.contractId, /^C[A-Z2-7]{55}$/);
  assert.match(deploy.supersededInstance.deployTxHash, TX_RE);
  assert.notEqual(deploy.supersededInstance.contractId, deploy.contractId);
  assert.match(deploy.uploadNote, /uploaded new wasm|already installed|skipped/i);
});

test('artifacts: onchain-registry.json matches contract, 18/18 checks, seed hashes and proof tx', () => {
  const onchain = JSON.parse(fs.readFileSync(path.join(ROOT, 'proofs', 'onchain-registry.json'), 'utf8'));
  const deploy = JSON.parse(fs.readFileSync(path.join(ROOT, 'proofs', 'soroban-deploy.json'), 'utf8'));
  const seed = JSON.parse(fs.readFileSync(SEED_PATH, 'utf8'));
  const inv = seed.invoices.find((i) => i.memoCode === 'SF-KTBXNV');
  assert.equal(onchain.contractId, deploy.contractId);
  assert.equal(onchain.allMatch, true);
  assert.equal(onchain.checks.length, 18);
  assert.ok(onchain.checks.every((c) => c.ok === true));
  const checkNames = onchain.checks.map((c) => c.name);
  for (const name of ['duplicate_attestation_rejected', 'unauthorized_operator_rejected', 'payment_operation_count', 'payment_operation_id[0]', 'merchant']) {
    assert.ok(checkNames.includes(name), name);
  }
  assert.equal(onchain.invoice.merchant, deploy.deployer);
  assert.equal(onchain.invoice.paymentOperationIds.length, 1);
  assert.match(onchain.invoice.paymentOperationIds[0], TX_RE);
  assert.equal(onchain.invoice.memoCode, 'SF-KTBXNV');
  assert.equal(onchain.invoice.status, 'PAID');
  assert.deepEqual(onchain.invoice.paymentTxIds, inv.payments.map((p) => p.txId));
  assert.equal(onchain.commitments.invoiceHash, attest.invoiceHash(inv));
  assert.equal(onchain.commitments.reportHash, attest.reportHash(inv));
  assert.match(onchain.transactions.registerInvoice, TX_RE);
  assert.match(onchain.transactions.recordInvoiceHash, TX_RE);
  assert.match(onchain.transactions.recordReportHash, TX_RE);
  assert.ok(onchain.transactions.recordPayment.length === 1);
  assert.match(onchain.transactions.recordPayment[0], TX_RE);
});

test('artifacts: wallet-setup.json has 4 public wallets, funding/trustline txs and no secrets', () => {
  const raw = fs.readFileSync(path.join(ROOT, 'proofs', 'wallet-setup.json'), 'utf8');
  assert.ok(!SECRET_RE.test(raw));
  const setup = JSON.parse(raw);
  assert.equal(setup.network, 'TESTNET');
  assert.equal(setup.horizon, 'https://horizon-testnet.stellar.org');
  assert.equal(setup.usdcIssuer, USDC_ISSUER);
  assert.deepEqual(Object.keys(setup.wallets).sort(), ['MERCHANT1', 'MERCHANT2', 'PAYER1', 'PAYER2']);
  for (const role of Object.keys(setup.wallets)) {
    assert.match(setup.wallets[role], /^G[A-Z2-7]{55}$/);
    assert.equal(setup.funding[role].ok, true);
    assert.match(setup.funding[role].hash, TX_RE);
    assert.equal(setup.trustlines[role].ok, true);
    assert.match(setup.trustlines[role].hash, TX_RE);
  }
  assert.equal(setup.circleFaucet.obtained, false);
  assert.equal(setup.circleFaucet.detail.length, 4);
});

test('artifacts: demo seed reconciles consistently, unique memos/txIds and no secrets', () => {
  const raw = fs.readFileSync(SEED_PATH, 'utf8');
  assert.ok(!SECRET_RE.test(raw));
  const seed = JSON.parse(raw);
  assert.equal(seed.invoices.length, 9);
  assert.equal(seed.payments.length, 10);
  assert.equal(seed.unmatched.length, 2);
  assert.equal(new Set(seed.invoices.map((i) => i.memoCode)).size, 9);
  assert.equal(new Set(seed.payments.map((p) => p.txId)).size, 10);
  for (const w of seed.wallets) assert.match(w, /^G[A-Z2-7]{55}$/);
  for (const inv of seed.invoices) {
    const sum = inv.payments.reduce((s, p) => s + money.toStroops(p.amount), 0n);
    assert.equal(money.fromStroops(sum), inv.receivedAmount, inv.memoCode);
  }
  const recomputed = reconcileAll(seed.invoices, seed.payments);
  const byMemo = Object.fromEntries(recomputed.invoices.map((i) => [i.memoCode, i]));
  for (const inv of seed.invoices) {
    assert.equal(byMemo[inv.memoCode].status, inv.status, inv.memoCode);
    assert.equal(byMemo[inv.memoCode].receivedAmount, inv.receivedAmount, inv.memoCode);
  }
  assert.deepEqual(recomputed.unmatched.map((p) => p.txId).sort(), [...seed.unmatched].sort());
});

// ===========================================================================
// 14. package, Render, env example, public UI/mobile, docs/screenshots (8)

test('package: scripts, engines, main/type and stellar-sdk dependency match lockfile', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
  assert.equal(pkg.name, 'settleflow-stellar');
  assert.equal(pkg.main, 'server/index.js');
  assert.equal(pkg.type, 'commonjs');
  assert.equal(pkg.scripts.start, 'node server/index.js');
  assert.equal(pkg.scripts.test, 'node --test test/*.test.js');
  for (const s of ['setup', 'proof', 'build:contract', 'deploy', 'register']) assert.ok(pkg.scripts[s], s);
  assert.match(pkg.engines.node, />=22\.12/);
  assert.match(pkg.dependencies['@stellar/stellar-sdk'], /17\.5\.0/);
  assert.match(pkg.dependencies.viem, /2\.58\.15/);
  assert.equal(lock.name, pkg.name);
  assert.equal(lock.packages[''].dependencies['@stellar/stellar-sdk'], pkg.dependencies['@stellar/stellar-sdk']);
  assert.equal(lock.packages[''].dependencies.viem, pkg.dependencies.viem);
  assert.ok(lock.packages['node_modules/@stellar/stellar-sdk'].version.startsWith('17.5.'));
});

test('render: blueprint service settings, Node 24.11.0 env and contract match deploy proof', () => {
  const yaml = fs.readFileSync(path.join(ROOT, 'render.yaml'), 'utf8');
  const deploy = JSON.parse(fs.readFileSync(path.join(ROOT, 'proofs', 'soroban-deploy.json'), 'utf8'));
  assert.match(yaml, /type:\s*web/);
  assert.match(yaml, /name:\s*settleflow-stellar/);
  assert.match(yaml, /runtime:\s*node/);
  assert.match(yaml, /plan:\s*free/);
  assert.match(yaml, /region:\s*oregon/);
  assert.match(yaml, /branch:\s*master/);
  assert.match(yaml, /buildCommand:\s*npm ci --omit=dev/);
  assert.match(yaml, /startCommand:\s*npm start/);
  assert.match(yaml, /healthCheckPath:\s*\/api\/health/);
  assert.match(yaml, /autoDeploy:\s*true/);
  assert.match(yaml, /key:\s*NODE_VERSION\s*\n\s*value:\s*24\.11\.0/);
  assert.match(yaml, /key:\s*NODE_ENV\s*\n\s*value:\s*production/);
  assert.match(yaml, /key:\s*DEMO_SEED\s*\n\s*value:\s*"1"/);
  assert.match(yaml, /key:\s*MERCHANT_TOKENS\s*\n\s*sync:\s*false/);
  assert.ok(!/key:\s*MERCHANT_TOKENS\s*\n\s*value:/.test(yaml));
  assert.ok(yaml.includes(`key: USDC_ISSUER\n        value: ${USDC_ISSUER}`));
  assert.ok(yaml.includes(`value: ${deploy.contractId}`));
  assert.ok(!SECRET_RE.test(yaml));
  assert.match(yaml, /key:\s*CROSSCHAIN_RELAYER_SECRET\s*\n\s*sync:\s*false/);
  assert.ok(!/key:\s*\w*_SECRET\s*\n\s*value:/.test(yaml), 'secret env values must never be committed in render.yaml');
});

test('.env.example: testnet-only defaults, public issuer, commented secret placeholders and no secrets', () => {
  const raw = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8');
  assert.ok(!SECRET_RE.test(raw));
  assert.match(raw, /HORIZON_URL=https:\/\/horizon-testnet\.stellar\.org/);
  assert.match(raw, /SOROBAN_RPC_URL=https:\/\/soroban-testnet\.stellar\.org/);
  assert.match(raw, new RegExp(`USDC_ISSUER=${USDC_ISSUER}`));
  assert.match(raw, /^PORT=3000$/m);
  for (const role of wallets.ROLES) {
    assert.match(raw, new RegExp(`^# ${role}_SECRET=$`, 'm'));
    assert.match(raw, new RegExp(`^# ${role}_PUBLIC=$`, 'm'));
  }
  assert.match(raw, /^# SETTLEMENT_CONTRACT_ID=$/m);
});

test('public: dashboard HTML has viewport, forms, wrapped tables, links, honest limits and assets', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
  assert.match(html, /<link rel="stylesheet" href="\/style\.css">/);
  assert.match(html, /<script src="\/app\.js"><\/script>/);
  for (const id of ['create-form', 'wallet-form', 'scan-btn', 'invoice-table', 'unmatched-table', 'wallet-list', 'create-msg', 'scan-msg']) {
    assert.ok(html.includes(`id="${id}"`), id);
  }
  for (const name of ['customer', 'amount', 'asset', 'dueDate', 'receivingWallet', 'wallet']) {
    assert.ok(html.includes(`name="${name}"`), name);
  }
  assert.equal((html.match(/class="table-wrap"/g) || []).length, 2);
  assert.match(html, /Honest limits/);
  assert.match(html, /Testnet only/i);
  assert.match(html, /4 completed trials/i);
  assert.match(html, /role-only/i);
  assert.match(html, /zero paying users/i);
  assert.match(html, /zero revenue/i);
  assert.match(html, /Deterministic, not AI/i);
  assert.match(html, /Neon Postgres persistence/i);
  assert.match(html, /Reset demo/);
  assert.match(html, /seeded state/i);
  assert.match(html, /href="\/pricing"/);
  assert.match(html, /href="\/report\.html"/);
  assert.match(html, /href="\/api\/report\.csv"/);
});

test('public: pricing page labels hypothesis honestly, no inline 2-col grid, viewport present', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'pricing.html'), 'utf8');
  assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
  assert.ok(!/style="[^"]*grid-template-columns/.test(html));
  assert.match(html, /\$5–9\/month/);
  assert.match(html, /\$19\/month/);
  assert.match(html, /\$49\/month/);
  assert.match(html, /Starter[\s\S]*Ops[\s\S]*Scale/);
  assert.match(html, /unvalidated hypothesis/i);
  assert.match(html, /zero revenue/i);
  assert.match(html, /zero paying users/i);
  assert.match(html, /zero users/i);
  assert.match(html, /stated willingness-to-pay is not revenue/i);
  assert.match(html, /no checkout, payment or signup/i);
  assert.match(html, /planned, not offered/i);
  assert.match(html, /roadmap only, not built/i);
  assert.match(html, /not machine learning|not AI/i);
  assert.match(html, /Testnet only/i);
  assert.match(html, /href="\/"/);
  assert.match(html, /href="\/pricing"/);
});

test('public: pay page has viewport, valid inline script, limited API usage and honest limits', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'pay.html'), 'utf8');
  assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
  assert.match(html, /\/api\/pay\//);
  assert.match(html, /Include this exact memo text/);
  assert.match(html, /Testnet only/i);
  assert.match(html, /Deterministic, not AI/i);
  const m = /<script>([\s\S]*?)<\/script>/.exec(html);
  assert.ok(m);
  assert.doesNotThrow(() => new vm.Script(m[1], { filename: 'pay.html' }));
});

test('public: style.css mobile rules/badges and app.js syntax/API/escaping are intact', () => {
  const css = fs.readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8');
  const media = css.slice(css.indexOf('@media (max-width: 720px)'));
  assert.match(media, /grid-template-columns: 1fr/);
  assert.match(media, /label\.inline input \{[^}]*min-width: 0/);
  assert.match(css, /\.table-wrap \{[^}]*overflow-x: auto/);
  assert.match(css, /main\.pricing-three \{[^}]*grid-template-columns: repeat\(3/);
  assert.match(css, /@media \(max-width: 900px\) \{[^}]*main\.pricing-three \{[^}]*grid-template-columns: 1fr/);
  assert.match(css, /\.tier-for \{[^}]*color: var\(--muted\)/);
  for (const cls of ['badge.paid', 'badge.partial', 'badge.overpaid', 'badge.unpaid', 'badge.unmatched', 'memo-box', 'callout']) {
    assert.ok(css.includes(`.${cls}`), cls);
  }
  const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  assert.doesNotThrow(() => new vm.Script(app, { filename: 'app.js' }));
  for (const ep of ['/api/invoices', '/api/unmatched', '/api/wallets', '/api/scan']) assert.ok(app.includes(ep), ep);
  assert.match(app, /function escapeHtml/);
  assert.match(app, /&lt;/);
  assert.match(app, /&quot;/);
  assert.match(app, /&#39;/);
});

test('docs: README has live URL/Node 24/contract+tx proof/honest limits; moved legacy/test history lives in docs; screenshots exist', () => {
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  const proofsDoc = fs.readFileSync(path.join(ROOT, 'docs', 'proofs.md'), 'utf8');
  assert.ok(readme.includes('https://settleflow-stellar.onrender.com'));
  assert.match(readme, /Node 24\.11\.0/);
  assert.ok(readme.includes('CBKYCYPWWD73MBXB5ZD3UEUKTDV45JSB6SA5UTJUMPW546YWXL6E2HLT'));
  assert.ok(readme.includes('c9b38188fda7a2f4a6b8bb65fbe1194717e245d29c5ed0b2948961e5ea793cc1'));
  assert.ok(readme.includes('d65ba75e58fa4fbb786bc47c33c2dbad7d6b2d6f63c9c2a6e23d3778b9d0f795'));
  assert.ok(readme.includes('docs/proofs.md'));
  assert.ok(!readme.includes('CDZ3QBNDYO62IMO2H5KRNVRBUCKRE5RQUN4NWPUAL3AVI2L7QFDQQUEE'), 'legacy contract IDs moved to docs');
  assert.match(readme, /18\/18 MATCH/);
  assert.match(readme, /Legacy Soroban contract/i);
  assert.match(readme, /Honest limits/);
  assert.match(readme, /Testnet only/i);
  assert.match(readme, /4 completed trials/i);
  assert.match(readme, /zero paying users/i);
  assert.ok(proofsDoc.includes('CAPQW7G5QAXRBEKMZHEYDCCICWHOYI6IWZDXKUCZI3SDZ7CBGXSDTQH7'));
  assert.ok(proofsDoc.includes('CAONRI7T4OWNLTRFBG6YMIVI2MGR3SWC7YUIGZGYQIYRXOQFAYULJZBE'));
  assert.ok(proofsDoc.includes('CDZ3QBNDYO62IMO2H5KRNVRBUCKRE5RQUN4NWPUAL3AVI2L7QFDQQUEE'));
  assert.ok(proofsDoc.includes('e5bfa12972445fece4acac08ab96bcc6cfdaeb5fbd0b89e92c089b2de645e25c'));
  assert.match(proofsDoc, /442\/442/);
  assert.match(proofsDoc, /200 new hard tests/);
  assert.match(proofsDoc, /585\/585/);
  for (const name of ['01-dashboard.png', '02-buyer-payment-page.png', '03-pricing-hypothesis.png', '04-settlement-report.png']) {
    const buf = fs.readFileSync(path.join(ROOT, 'docs', 'screenshots', name));
    assert.ok(buf.length > 1000, name);
    assert.deepEqual([...buf.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], name);
  }
});

// ===========================================================================
// 15. extra HTTP API edge cases (8) — in-process server on an ephemeral port

let server = null;
let serverTmp = null;
let baseUrl = '';
let sampleMemo = '';

async function httpReq(pathname, opts = {}) {
  const { method = 'GET', body, headers = {} } = opts;
  const mergedHeaders = { Authorization: `Bearer ${TEST_MERCHANT_TOKEN}`, ...headers };
  const res = await fetch(baseUrl + pathname, { method, body, headers: mergedHeaders });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  return { status: res.status, headers: res.headers, text, json };
}

before(async () => {
  serverTmp = tmpDir('sf-hard100-api-');
  process.env.PORT = '0';
  process.env.DATA_DIR = serverTmp;
  process.env.DEMO_SEED = '0';
  process.env.NODE_ENV = 'test';
  process.env.MERCHANT_TOKENS = 'test-token-a=default,test-token-b=tenant-b';
  process.env.WATCH_WALLETS = ',';
  const mod = require('../server/index');
  server = mod.server;
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://localhost:${server.address().port}`;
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

test('api: health, static assets content-types, 404s and empty-wallet scan no-op', async () => {
  const health = await httpReq('/api/health');
  assert.equal(health.status, 200);
  assert.match(health.headers.get('content-type'), /application\/json/);
  assert.deepEqual(health.json, { ok: true, horizon: 'https://horizon-testnet.stellar.org', network: 'TESTNET' });
  const assets = [
    ['/', /text\/html/], ['/pricing', /text\/html/], ['/report.html', /text\/html/],
    ['/pay/SF-ABC234', /text\/html/], ['/app.js', /javascript/], ['/style.css', /text\/css/],
  ];
  for (const [p, re] of assets) {
    const r = await httpReq(p);
    assert.equal(r.status, 200, p);
    assert.match(r.headers.get('content-type'), re, p);
    assert.ok(r.text.length > 100, p);
  }
  const nope = await httpReq('/nope');
  assert.equal(nope.status, 404);
  assert.match(nope.headers.get('content-type'), /text\/plain/);
  const scan = await httpReq('/api/scan', { method: 'POST' });
  assert.equal(scan.status, 200);
  assert.deepEqual(scan.json.summary, { checked: 0, applied: 0, unmatched: 0, duplicates: 0, errors: [] });
});

test('api: create invoice then fetch by memo uppercase/lowercase/encoded/trailing slash', async () => {
  const created = await httpReq('/api/invoices', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      customer: 'API Co', amount: '10.5', asset: 'USDC',
      dueDate: '2026-12-31', receivingWallet: WALLET_A,
    }),
  });
  assert.equal(created.status, 201);
  sampleMemo = created.json.invoice.memoCode;
  assert.equal(created.json.payUrl, `/pay/${sampleMemo}`);
  assert.equal(created.json.invoice.amount, '10.5');
  for (const p of [
    `/api/invoices/${sampleMemo}`,
    `/api/invoices/${sampleMemo.toLowerCase()}`,
    `/api/invoices/${encodeURIComponent(sampleMemo)}`,
    `/api/invoices/${sampleMemo}/`,
  ]) {
    const r = await httpReq(p);
    assert.equal(r.status, 200, p);
    assert.equal(r.json.invoice.memoCode, sampleMemo, p);
  }
});

test('api: extra path segments after memo/pay are 404, not silently ignored', async () => {
  assert.equal((await httpReq(`/api/invoices/${sampleMemo}/extra`)).status, 404);
  assert.equal((await httpReq(`/api/pay/${sampleMemo}/extra`)).status, 404);
  assert.equal((await httpReq('/api/invoices/')).status, 404);
  assert.equal((await httpReq('/api/pay/')).status, 404);
});

test('api: malformed percent-encoded memo returns JSON 404 without crashing server', async () => {
  const r1 = await httpReq('/api/invoices/%E0%A4%A');
  assert.equal(r1.status, 404);
  assert.equal(r1.json.error, 'invoice not found');
  const r2 = await httpReq('/api/pay/%ZZ');
  assert.equal(r2.status, 404);
  assert.equal(r2.json.error, 'invoice not found');
  assert.equal((await httpReq('/api/health')).status, 200);
});

test('api: invalid JSON/empty/non-object bodies return 400; oversized body 413', async () => {
  const cases = [
    ['{', /invalid JSON/i],
    ['', /customer/],
    ['null', /JSON object/],
    ['[]', /JSON object/],
    ['"str"', /JSON object/],
  ];
  for (const [body, re] of cases) {
    const r = await httpReq('/api/invoices', { method: 'POST', body });
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.match(r.json.error, re);
  }
  const huge = await httpReq('/api/invoices', {
    method: 'POST',
    body: JSON.stringify({ customer: 'x'.repeat(1_000_100) }),
    headers: { 'Content-Type': 'application/json' },
  });
  assert.equal(huge.status, 413);
  assert.match(huge.json.error, /body too large/);
});

test('api: wallet POST validation, duplicate idempotency and GET list', async () => {
  assert.equal((await httpReq('/api/wallets', { method: 'POST', body: '{"wallet":"NOPE"}' })).status, 400);
  assert.equal((await httpReq('/api/wallets', { method: 'POST', body: 'null' })).status, 400);
  assert.equal((await httpReq('/api/wallets', { method: 'POST', body: '{}' })).status, 400);
  const added = await httpReq('/api/wallets', { method: 'POST', body: JSON.stringify({ wallet: WALLET_B }) });
  assert.equal(added.status, 201);
  assert.ok(added.json.wallets.includes(WALLET_A));
  assert.ok(added.json.wallets.includes(WALLET_B));
  const again = await httpReq('/api/wallets', { method: 'POST', body: JSON.stringify({ wallet: WALLET_B }) });
  assert.equal(again.status, 201);
  assert.equal(again.json.wallets.filter((w) => w === WALLET_B).length, 1);
  const list = await httpReq('/api/wallets');
  assert.equal(list.status, 200);
  assert.deepEqual(list.json.wallets, again.json.wallets);
});

test('api: buyer pay view is limited (no payments/id) and unknown memo is 404', async () => {
  // Private invoice link: without the token only memo + status are exposed.
  const minimal = await httpReq(`/api/pay/${sampleMemo}`);
  assert.equal(minimal.status, 200);
  assert.equal(minimal.json.private, true);
  assert.equal(minimal.json.memoCode, sampleMemo);
  assert.equal(minimal.json.status, 'UNPAID');
  assert.equal(minimal.json.amount, undefined);
  assert.equal(minimal.json.customer, undefined);
  assert.equal(minimal.json.receivingWallet, undefined);
  const token = (await httpReq(`/api/invoices/${sampleMemo}`)).json.invoice.privateToken;
  assert.match(token, /^[0-9a-f]{48}$/);
  // With the private token the buyer gets the full (still limited) view.
  const r = await httpReq(`/api/pay/${sampleMemo}?token=${token}`);
  assert.equal(r.status, 200);
  assert.equal(r.json.memoCode, sampleMemo);
  assert.equal(r.json.customer, 'API Co');
  assert.equal(r.json.amount, '10.5');
  assert.deepEqual(r.json.asset, USDC);
  assert.equal(r.json.status, 'UNPAID');
  assert.equal(r.json.receivedAmount, '0.0');
  assert.equal(r.json.usdcIssuer, USDC_ISSUER);
  assert.equal(r.json.payments, undefined);
  assert.equal(r.json.id, undefined);
  assert.equal(r.json.createdAt, undefined);
  assert.equal((await httpReq(`/api/pay/${sampleMemo.toLowerCase()}?token=${token}`)).status, 200);
  assert.equal((await httpReq('/api/pay/SF-NOPE22')).status, 404);
});

test('api: report JSON/CSV/HTML and unknown API route/method behavior', async () => {
  const report = await httpReq('/api/report.json');
  assert.equal(report.status, 200);
  assert.ok(report.json.summary.invoiceCount >= 1);
  assert.ok(report.json.invoices.some((i) => i.memoCode === sampleMemo));
  assert.ok(report.json.notes.length >= 2);

  const csv = await httpReq('/api/report.csv');
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get('content-type'), /text\/csv/);
  assert.match(csv.headers.get('content-disposition'), /attachment; filename="settleflow-report\.csv"/);
  assert.ok(csv.text.startsWith('memo_code,customer,amount,asset,status,received_amount,payment_count,due_date,receiving_wallet,payment_tx_hashes,resolution_label,original_memo,resolution_note\r\n'));
  assert.ok(csv.text.includes(sampleMemo));

  const html = await httpReq('/report.html');
  assert.equal(html.status, 200);
  assert.match(html.text, /name="viewport"/);
  assert.ok(html.text.includes(sampleMemo));

  const unknown = await httpReq('/api/nope');
  assert.equal(unknown.status, 404);
  assert.deepEqual(unknown.json, { error: 'not found' });
  assert.equal((await httpReq('/api/health', { method: 'POST' })).status, 404);
  assert.equal((await httpReq('/api/invoices', { method: 'DELETE' })).status, 404);
});
