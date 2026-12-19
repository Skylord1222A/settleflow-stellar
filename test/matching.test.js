'use strict';
// Matching engine tests. Pure, in-process, no network, no Stellar account.
// Scenarios required by the plan:
//   exact, partial x2 (different payers), under, over, duplicate tx,
//   wrong memo, multi-wallet.

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const {
  reconcile, reconcileAll, computeStatus, paymentMatchesInvoice,
  generateMemoCode, normalizeAsset, assetsEqual,
} = require('../server/engine');
const { toStroops, fromStroops, compareAmounts } = require('../server/money');
const { Store } = require('../server/store');
const { createInvoice } = require('../server/invoices');
const { normalizeHorizonPayment } = require('../server/horizon');
const { buildReport, buildCsv } = require('../server/report');

const USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const USDC = { code: 'USDC', issuer: USDC_ISSUER };
const XLM = { code: 'XLM' };

const WALLET_A = 'GAKDEMUODSWEDDC65BH3EGAEAU6X6V6CGYS36VWOIY6FIQFEB4U5XCQK';
const WALLET_B = 'GBGZID6BWPKMW2S46JSAJAL5IIF5TFOO5O7EGRLZ33C6U3GTER5RJRZH';
// Both are valid StrKey ed25519 public keys generated as test fixtures.

function invoice(overrides = {}) {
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

function payment(overrides = {}) {
  return {
    txId: 'tx-' + Math.random().toString(36).slice(2, 10),
    from: 'PAYER',
    to: WALLET_A,
    amount: '100.0',
    asset: USDC,
    memo: 'SF-ABC234',
    ledgerCreatedAt: '2026-12-02T00:00:00Z',
    pagingToken: '1',
    ...overrides,
  };
}

// --------------------------------------------------------------------------
// 1. Exact payment -> PAID

test('exact: single payment for the full amount -> PAID', () => {
  const inv = invoice();
  const pay = payment(); // 100.0 USDC, memo matches, wallet matches
  const out = reconcile([inv], [pay]);

  assert.equal(out.invoices[0].status, 'PAID');
  assert.equal(out.invoices[0].receivedAmount, '100.0');
  assert.equal(out.invoices[0].payments.length, 1);
  assert.equal(out.unmatched.length, 0);
  assert.equal(out.duplicates.length, 0);
});

// --------------------------------------------------------------------------
// 2. Partial x2 from different payers accumulate -> PARTIAL, then PAID

test('partial x2: two partial payments from different payers accumulate', () => {
  const inv = invoice();
  const p1 = payment({ txId: 'tx-p1', from: 'PAYER_ONE', amount: '40.0' });
  const p2 = payment({ txId: 'tx-p2', from: 'PAYER_TWO', amount: '35.5' });

  let out = reconcile([inv], [p1, p2]);
  assert.equal(out.invoices[0].status, 'PARTIAL');
  assert.equal(out.invoices[0].receivedAmount, '75.5');
  assert.equal(out.invoices[0].payments.length, 2);
  assert.deepEqual(out.invoices[0].payments.map((p) => p.from), ['PAYER_ONE', 'PAYER_TWO']);

  // Third partial payment completes the invoice exactly.
  const p3 = payment({ txId: 'tx-p3', from: 'PAYER_THREE', amount: '24.5' });
  out = reconcile(out.invoices, [p3]);
  assert.equal(out.invoices[0].status, 'PAID');
  assert.equal(out.invoices[0].receivedAmount, '100.0');
  assert.equal(out.invoices[0].payments.length, 3);
});

// --------------------------------------------------------------------------
// 3. Under-payment -> PARTIAL

test('under: single payment below the invoice amount -> PARTIAL', () => {
  const inv = invoice();
  const pay = payment({ amount: '99.9999999' }); // 7 decimals, just under
  const out = reconcile([inv], [pay]);

  assert.equal(out.invoices[0].status, 'PARTIAL');
  assert.equal(out.invoices[0].receivedAmount, '99.9999999');
});

// --------------------------------------------------------------------------
// 4. Over-payment -> OVERPAID

test('over: payment above the invoice amount -> OVERPAID', () => {
  const inv = invoice();
  const out = reconcile([inv], [payment({ amount: '100.0000001' })]);
  assert.equal(out.invoices[0].status, 'OVERPAID');

  // Also via accumulation: 60 + 60 = 120 > 100
  const out2 = reconcile([inv], [
    payment({ txId: 'tx-a', amount: '60.0' }),
    payment({ txId: 'tx-b', amount: '60.0' }),
  ]);
  assert.equal(out2.invoices[0].status, 'OVERPAID');
  assert.equal(out2.invoices[0].receivedAmount, '120.0');
});

// --------------------------------------------------------------------------
// 5. Duplicate transaction counted once

test('duplicate tx: the same transaction is counted exactly once', () => {
  const inv = invoice();
  const dup = payment({ txId: 'tx-dup', amount: '50.0' });

  // Same tx observed three times in one batch.
  const out1 = reconcile([inv], [dup, { ...dup }, { ...dup }]);
  assert.equal(out1.invoices[0].receivedAmount, '50.0');
  assert.equal(out1.invoices[0].payments.length, 1);
  assert.equal(out1.duplicates.length, 2);

  // Re-observed again in a later batch (watcher re-poll).
  const out2 = reconcile(out1.invoices, [dup]);
  assert.equal(out2.invoices[0].receivedAmount, '50.0');
  assert.equal(out2.invoices[0].payments.length, 1);
  assert.equal(out2.duplicates.length, 1);
  assert.equal(out2.invoices[0].status, 'PARTIAL');
});

// --------------------------------------------------------------------------
// 6. Wrong memo -> UNMATCHED, invoice stays UNPAID

test('wrong memo: payment does not match, goes to UNMATCHED', () => {
  const inv = invoice();
  const pay = payment({ memo: 'SF-WRONG1' }); // right wallet+asset, wrong memo
  const out = reconcile([inv], [pay]);

  assert.equal(out.invoices[0].status, 'UNPAID');
  assert.equal(out.invoices[0].payments.length, 0);
  assert.equal(out.unmatched.length, 1);
  assert.equal(out.unmatched[0].txId, pay.txId);

  // Empty memo (payer forgot it) is also unmatched.
  const out2 = reconcile([inv], [payment({ memo: '' })]);
  assert.equal(out2.unmatched.length, 1);
  assert.equal(out2.invoices[0].status, 'UNPAID');
});

// --------------------------------------------------------------------------
// 7. Multi-wallet: a payment to wallet B must not satisfy an invoice on wallet A

test('multi-wallet: payment to a different wallet never matches', () => {
  const invA = invoice({ memoCode: 'SF-AAA111', receivingWallet: WALLET_A });
  const invB = invoice({
    id: 'inv-2', memoCode: 'SF-BBB222', receivingWallet: WALLET_B, customer: 'Beta LLC',
  });

  // Correct memo for invA but sent to wallet B -> unmatched.
  const wrongWallet = payment({ to: WALLET_B, memo: 'SF-AAA111' });
  // Correct memo for invB sent to wallet B -> matches invB.
  const rightWallet = payment({ to: WALLET_B, memo: 'SF-BBB222' });

  const out = reconcile([invA, invB], [wrongWallet, rightWallet]);
  assert.equal(out.invoices.find((i) => i.memoCode === 'SF-AAA111').status, 'UNPAID');
  assert.equal(out.invoices.find((i) => i.memoCode === 'SF-BBB222').status, 'PAID');
  assert.equal(out.unmatched.length, 1);
  assert.equal(out.unmatched[0].to, WALLET_B);
});

// --------------------------------------------------------------------------
// Asset rules

test('asset: wrong asset or wrong USDC issuer does not match', () => {
  const inv = invoice();
  // XLM sent instead of USDC.
  const xlmPay = payment({ asset: XLM });
  assert.equal(reconcile([inv], [xlmPay]).unmatched.length, 1);

  // USDC from a different (fake) issuer.
  const fakeIssuer = payment({
    asset: { code: 'USDC', issuer: 'GCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCVWD' },
  });
  assert.equal(reconcile([inv], [fakeIssuer]).unmatched.length, 1);
  assert.equal(reconcile([inv], [fakeIssuer]).invoices[0].status, 'UNPAID');
});

// --------------------------------------------------------------------------
// Determinism / pure functions

test('determinism: reconcileAll from all payments equals incremental result', () => {
  const inv = invoice();
  const pays = [
    payment({ txId: 'tx-1', from: 'P1', amount: '30.0' }),
    payment({ txId: 'tx-2', from: 'P2', amount: '30.0' }),
    payment({ txId: 'tx-2', from: 'P2', amount: '30.0' }), // duplicate
    payment({ txId: 'tx-3', from: 'P3', amount: '40.0' }),
    payment({ txId: 'tx-4', from: 'P4', memo: 'SF-NOPE0' }), // unmatched
  ];

  // Incremental, in two batches.
  const step1 = reconcile([inv], pays.slice(0, 3));
  const step2 = reconcile(step1.invoices, pays.slice(3));

  // Full recompute from the same payment log (dedup first, as store does).
  const seen = new Set();
  const unique = pays.filter((p) => (seen.has(p.txId) ? false : (seen.add(p.txId), true)));
  const full = reconcileAll([inv], unique);

  assert.deepEqual(
    step2.invoices.map(({ payments, receivedAmount, status }) => ({ payments, receivedAmount, status })),
    full.invoices.map(({ payments, receivedAmount, status }) => ({ payments, receivedAmount, status })),
  );
  assert.equal(full.invoices[0].status, 'PAID');
  assert.equal(full.unmatched.length, 1);
});

test('computeStatus covers the full status ladder', () => {
  assert.equal(computeStatus('100.0', 0n), 'UNPAID');
  assert.equal(computeStatus('100.0', 1n), 'PARTIAL');
  assert.equal(computeStatus('100.0', toStroops('100.0')), 'PAID');
  assert.equal(computeStatus('100.0', toStroops('100.0') + 1n), 'OVERPAID');
});

test('money: stroops round-trip and comparison, no float drift', () => {
  assert.equal(toStroops('0.0000001'), 1n);
  assert.equal(toStroops('12.5'), 125000000n);
  assert.equal(fromStroops(125000000n), '12.5');
  assert.equal(fromStroops(0n), '0.0');
  assert.equal(compareAmounts('0.1', '0.1000000'), 0);
  assert.equal(compareAmounts('0.3', '0.2'), 1);
  assert.throws(() => toStroops('1.12345678'));
  assert.throws(() => toStroops('-5'));
  assert.throws(() => toStroops('abc'));
});

test('memo code generation: SF-XXXXXX format and uniqueness', () => {
  const codes = new Set();
  for (let i = 0; i < 200; i++) codes.add(generateMemoCode([...codes]));
  for (const c of codes) assert.match(c, /^SF-[A-Z2-9]{6}$/);
  // Unambiguous alphabet: no 0, 1, I, L, O.
  for (const c of codes) assert.ok(!/[01ILO]/.test(c.slice(3)));
});

test('normalizeAsset: only USDC (canonical issuer) and XLM are accepted', () => {
  assert.deepEqual(normalizeAsset('USDC', USDC_ISSUER), USDC);
  assert.deepEqual(normalizeAsset('xlm', USDC_ISSUER), XLM);
  assert.throws(() => normalizeAsset('EURT', USDC_ISSUER));
  assert.ok(assetsEqual(USDC, { code: 'USDC', issuer: USDC_ISSUER }));
  assert.ok(!assetsEqual(USDC, XLM));
  assert.ok(!assetsEqual(XLM, USDC));
});

// --------------------------------------------------------------------------
// Horizon normalization (fixture-based, no network)

test('horizon: normalizes payment + memo from joined transaction record', () => {
  const record = {
    type: 'payment',
    from: 'GDQNOOP...',
    to: WALLET_A,
    amount: '25.5000000',
    asset_type: 'credit_alphanum4',
    asset_code: 'USDC',
    asset_issuer: USDC_ISSUER,
    transaction_hash: 'abc123hash',
    created_at: '2026-12-05T12:00:00Z',
    paging_token: '7654321',
    transaction: { memo: 'SF-ABC234' },
  };
  const p = normalizeHorizonPayment(record);
  assert.equal(p.txId, 'abc123hash');
  assert.equal(p.to, WALLET_A);
  assert.equal(p.amount, '25.5000000');
  assert.deepEqual(p.asset, USDC);
  assert.equal(p.memo, 'SF-ABC234');
  assert.equal(p.pagingToken, '7654321');

  // Native XLM payment, no memo.
  const native = normalizeHorizonPayment({
    type: 'payment', from: 'X', to: WALLET_A, amount: '10.0000000',
    asset_type: 'native', transaction_hash: 'h2', paging_token: '2',
    transaction: {},
  });
  assert.deepEqual(native.asset, XLM);
  assert.equal(native.memo, '');

  // Non-payment ops are ignored.
  assert.equal(normalizeHorizonPayment({ type: 'create_account' }), null);
  assert.equal(normalizeHorizonPayment({ type: 'account_merge' }), null);

  // The normalized payment flows straight through the engine.
  const out = reconcile([invoice()], [p]);
  assert.equal(out.invoices[0].status, 'PARTIAL');
  assert.equal(out.invoices[0].receivedAmount, '25.5');
});

// --------------------------------------------------------------------------
// Store + invoice service (temp file store)

test('service: createInvoice validates input and produces a payable invoice', () => {
  const tmp = path.join(os.tmpdir(), `settleflow-test-${Date.now()}-${process.pid}`);
  fs.mkdirSync(tmp, { recursive: true });
  try {
    const store = new Store(path.join(tmp, 'store.json'));
    const inv = createInvoice(store, {
      customer: 'Acme Corp',
      amount: '150.25',
      asset: 'USDC',
      dueDate: '2026-12-31',
      receivingWallet: 'GBGZID6BWPKMW2S46JSAJAL5IIF5TFOO5O7EGRLZ33C6U3GTER5RJRZH',
    }, { usdcIssuer: USDC_ISSUER });

    assert.match(inv.memoCode, /^SF-[A-Z2-9]{6}$/);
    assert.equal(inv.amount, '150.25');
    assert.deepEqual(inv.asset, USDC);
    assert.equal(inv.status, 'UNPAID');
    // Receiving wallet is auto-watched.
    assert.equal(store.listWallets().length, 1);

    // Bad inputs rejected.
    assert.throws(() => createInvoice(store, { customer: '', amount: '1', asset: 'USDC', dueDate: '2026-01-01', receivingWallet: WALLET_B }, { usdcIssuer: USDC_ISSUER }), /customer/);
    assert.throws(() => createInvoice(store, { customer: 'A', amount: '0', asset: 'USDC', dueDate: '2026-01-01', receivingWallet: WALLET_B }, { usdcIssuer: USDC_ISSUER }), /greater than 0/);
    assert.throws(() => createInvoice(store, { customer: 'A', amount: '1', asset: 'EURT', dueDate: '2026-01-01', receivingWallet: WALLET_B }, { usdcIssuer: USDC_ISSUER }), /unsupported asset/);
    assert.throws(() => createInvoice(store, { customer: 'A', amount: '1', asset: 'USDC', dueDate: '2026-01-01', receivingWallet: 'NOTAKEY' }, { usdcIssuer: USDC_ISSUER }), /public key/);

    // Persistence round-trip.
    const store2 = new Store(path.join(tmp, 'store.json'));
    assert.equal(store2.listInvoices().length, 1);
    assert.equal(store2.listInvoices()[0].memoCode, inv.memoCode);

    // Duplicate tx stored once via addPayment.
    const tx = payment({ txId: 'tx-store', memo: inv.memoCode, to: inv.receivingWallet, amount: '1.0' });
    assert.equal(store.addPayment(tx), true);
    assert.equal(store.addPayment(tx), false);
    assert.equal(store.listPayments().length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// --------------------------------------------------------------------------
// Reports

test('report: JSON summary and CSV output are consistent with engine state', () => {
  const invA = invoice(); // will be PAID
  const invB = invoice({ id: 'inv-2', memoCode: 'SF-XYZ789', customer: 'Beta' }); // stays UNPAID
  const out = reconcile([invA, invB], [
    payment({ txId: 'tx-r1' }),
    payment({ txId: 'tx-r2', memo: 'SF-NOPE0' }),
  ]);
  const report = buildReport(out.invoices, out.unmatched);

  assert.equal(report.summary.invoiceCount, 2);
  assert.equal(report.summary.totals.PAID, 1);
  assert.equal(report.summary.totals.UNPAID, 1);
  assert.equal(report.summary.unmatchedPaymentCount, 1);
  assert.ok(report.notes.some((n) => /TESTNET/i.test(n)));
  assert.ok(report.notes.some((n) => /not AI/i.test(n)));

  const csv = buildCsv(out.invoices);
  const lines = csv.trim().split(/\r?\n/);
  assert.equal(lines.length, 3); // header + 2 invoices
  assert.match(lines[1], /^SF-ABC234,Acme Corp,100\.0,USDC,PAID,100\.0,1,/);
  assert.match(lines[2], /^SF-XYZ789,Beta,100\.0,USDC,UNPAID,0\.0,0,/);
});

// --------------------------------------------------------------------------
// paymentMatchesInvoice unit sanity (the auto-match rule, spelled out)

test('matching rule: memo + asset + wallet must ALL match', () => {
  const inv = invoice();
  assert.ok(paymentMatchesInvoice(payment(), inv));
  assert.ok(!paymentMatchesInvoice(payment({ memo: 'SF-OTHER' }), inv));
  assert.ok(!paymentMatchesInvoice(payment({ to: WALLET_B }), inv));
  assert.ok(!paymentMatchesInvoice(payment({ asset: XLM }), inv));
});
