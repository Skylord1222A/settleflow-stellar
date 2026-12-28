'use strict';
// Resolve unmatched payment: deterministic suggestions, safe confirm/undo,
// audit history, report/CSV/buyer agreement, attestation tracking, persistence
// and seeded judge demo. Offline: no network, no secrets.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sdk = require('@stellar/stellar-sdk');
const { Store } = require('../server/store');
const { AttestationService, EXPLORER_BASE } = require('../server/attestation');
const { makeHorizonFetch } = require('./horizon-fixture');
const { PostgresSnapshotStore } = require('../server/pg-store');
const { createViews } = require('../server/views');
const { paymentKey } = require('../server/payment-identity');
const {
  tenantUnmatched,
  tenantPayments,
  reconcileTenant,
  buildTenantReport,
} = require('../server/tenant');
const {
  scoreInvoice,
  buildSuggestionsForPayment,
  confirmResolution,
  undoResolution,
  resolutionView,
  findTenantUnmatchedByKey,
} = require('../server/resolutions');
const { buildCsv, buildHtml } = require('../server/report');
const { seedIfEmpty, resetDemo } = require('../server/seed');

const ROOT = path.join(__dirname, '..');
const SEED_PATH = path.join(ROOT, 'seed', 'demo-store.json');
const CANONICAL_CONTRACT_ID = 'CBKYCYPWWD73MBXB5ZD3UEUKTDV45JSB6SA5UTJUMPW546YWXL6E2HLT';
const REAL_DEMO_TX = 'b14f31e306e2e68c5dfea610e7a0ed22ebb8cc18befeb84e17a6c2a7d781eebe';
const USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const OTHER_ISSUER = 'GBGZID6BWPKMW2S46JSAJAL5IIF5TFOO5O7EGRLZ33C6U3GTER5RJRZH';
const XLM = { code: 'XLM' };
const USDC = { code: 'USDC', issuer: USDC_ISSUER };
const WALLET_A = 'GAKDEMUODSWEDDC65BH3EGAEAU6X6V6CGYS36VWOIY6FIQFEB4U5XCQK';
const WALLET_B = 'GBGZID6BWPKMW2S46JSAJAL5IIF5TFOO5O7EGRLZ33C6U3GTER5RJRZH';
const WALLET_C = 'GBTEHTVE3AVMIGEMFL5QAKGFBURXTIJTG6XLHWMKO3CJ7FX3WXGIPR2E';
const PAYER = 'GCUSYQ7SF2IL7E63EBUK2RAG4G2O4IVMK5WLPOJTPD4ABPVCCSCQ766V';
const PAYER2 = 'GAJ3QIHBR23SYETPNAKZYU5J7DOT6J5FTRMUNEFFBI4NT5NDBF7QPIKW';

function hex64(ch) {
  return ch.repeat(64);
}

function padHash(n) {
  return n.toString(16).padStart(64, '0');
}

function tempStore(t, prefix = 'sf-resolve-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'store.json');
  return { dir, file, store: new Store(file) };
}

function makeInvoice(patch = {}) {
  const memoCode = patch.memoCode || 'SF-ABCDEF';
  return {
    id: `inv-${memoCode}`,
    memoCode,
    customer: 'Resolve Co',
    amount: '10.0',
    asset: XLM,
    dueDate: '2027-01-15',
    receivingWallet: WALLET_A,
    createdAt: '2026-12-20T00:00:00.000Z',
    payments: [],
    receivedAmount: '0.0',
    status: 'UNPAID',
    ...patch,
  };
}

function makePayment(patch = {}) {
  return {
    txId: hex64('1'),
    operationId: 'op-1',
    from: PAYER,
    to: WALLET_A,
    amount: '10.0',
    asset: XLM,
    memo: 'SF-ABCDEF',
    ledgerCreatedAt: '2026-12-20T01:00:00Z',
    ...patch,
  };
}

function addUnmatched(store, payment) {
  store.addPayment(payment);
  store.markUnmatched(paymentKey(payment));
  store.save();
  return payment;
}

function setupDefault(t, patch = {}) {
  const ctx = tempStore(t);
  const invoice = makeInvoice({ memoCode: 'SF-NOPE98', customer: 'Alice Private Customer', amount: '7.0', ...patch.invoice });
  ctx.store.addInvoice(invoice);
  const payment = addUnmatched(ctx.store, makePayment({
    txId: REAL_DEMO_TX,
    operationId: 'op-demo-1',
    amount: '7.0',
    memo: 'SF-NOPE99',
    ...patch.payment,
  }));
  return { ...ctx, invoice, payment };
}

function makeAttService(store, { handler = null, contractId = CANONICAL_CONTRACT_ID, secret } = {}) {
  const keypair = sdk.Keypair.random();
  const calls = [];
  const service = new AttestationService({
    store,
    contractId,
    rpcUrl: 'https://rpc.invalid',
    horizonUrl: 'https://horizon.invalid',
    operatorSecret: secret === undefined ? keypair.secret() : secret,
    logger: null,
    fetchImpl: makeHorizonFetch(store),
    createClient: async () => ({ fake: true }),
    invokeFn: async (client, method, args, invokeOpts) => {
      const index = calls.length;
      const call = { method, args, invokeOpts, index };
      calls.push(call);
      if (handler) {
        const out = await handler({ method, args, invokeOpts, index, calls });
        if (out !== undefined) return out;
      }
      return { txHash: (index + 1).toString(16).padStart(64, '0') };
    },
  });
  return { service, calls };
}

// ---------------------------------------------------------------------------
// 1. deterministic suggestions

test('suggest: one-character and two-character memo typos are ranked with plain-English reasons', () => {
  const invoice = makeInvoice({ memoCode: 'SF-ABCDEF', amount: '10.0' });
  const oneChar = scoreInvoice(makePayment({ memo: 'sf-abcdeg', amount: '10.0' }), invoice, [invoice]);
  assert.equal(oneChar.score, 80 + 40 + 15);
  assert.ok(oneChar.reasons.some((r) => /differs by 1 character \(case-insensitive\)/.test(r)));
  assert.ok(oneChar.reasons.some((r) => /amount equals the remaining balance/.test(r)));
  const twoChar = scoreInvoice(makePayment({ memo: 'SF-ABCXEG', amount: '4.0' }), invoice, [invoice]);
  assert.equal(twoChar.score, 55 + 10 + 15);
  assert.ok(twoChar.reasons.some((r) => /differs by 2 characters/.test(r)));
});

test('suggest: missing memo is handled explicitly and never auto-assigns', (t) => {
  const { store } = tempStore(t);
  store.addInvoice(makeInvoice({ memoCode: 'SF-MISS01', amount: '10.0' }));
  const payment = addUnmatched(store, makePayment({ txId: hex64('2'), operationId: 'op-missing', memo: '', amount: '10.0' }));
  const { invoices } = reconcileTenant(store, 'default');
  const result = buildSuggestionsForPayment(payment, invoices);
  assert.equal(result.suggestions.length, 1);
  assert.equal(result.suggestions[0].invoiceMemoCode, 'SF-MISS01');
  assert.ok(result.suggestions[0].reasons.some((r) => /payment memo is missing/.test(r)));
  assert.equal(result.suggestions[0].score, 40 + 15);
  assert.equal(tenantUnmatched(store, 'default').length, 1);
  assert.equal(reconcileTenant(store, 'default').invoices[0].status, 'UNPAID');
});

test('suggest: wrong asset, wrong asset issuer and wrong receiving wallet are ineligible', () => {
  const invoice = makeInvoice({ amount: '10.0', asset: USDC, receivingWallet: WALLET_A });
  assert.equal(scoreInvoice(makePayment({ amount: '10.0', asset: XLM, to: WALLET_A }), invoice, [invoice]), null);
  assert.equal(scoreInvoice(makePayment({
    amount: '10.0', asset: { code: 'USDC', issuer: OTHER_ISSUER }, to: WALLET_A,
  }), invoice, [invoice]), null);
  assert.equal(scoreInvoice(makePayment({ amount: '10.0', asset: USDC, to: WALLET_B }), invoice, [invoice]), null);
});

test('suggest: another tenant and shared-wallet payments are isolated', (t) => {
  const { store } = tempStore(t);
  store.addInvoice(makeInvoice({
    memoCode: 'SF-TNAAAA', tenantId: 'tenant-a', receivingWallet: WALLET_A, amount: '5.0',
  }));
  store.addInvoice(makeInvoice({
    memoCode: 'SF-SHARE1', tenantId: 'tenant-a', receivingWallet: WALLET_C, amount: '3.0',
  }));
  store.addInvoice(makeInvoice({
    memoCode: 'SF-SHARE2', tenantId: 'tenant-b', receivingWallet: WALLET_C, amount: '3.0',
  }));
  const sharedUnknown = addUnmatched(store, makePayment({
    txId: hex64('3'), operationId: 'op-shared', to: WALLET_C, memo: 'SF-UNKNOW', amount: '3.0',
  }));
  assert.deepEqual(tenantUnmatched(store, 'tenant-a'), []);
  assert.deepEqual(tenantUnmatched(store, 'tenant-b'), []);
  assert.equal(findTenantUnmatchedByKey(store, 'tenant-b', paymentKey(sharedUnknown)), null);

  const matchA = addUnmatched(store, makePayment({
    txId: hex64('4'), operationId: 'op-match-a', to: WALLET_C, memo: 'SF-SHARE1', amount: '3.0',
  }));
  assert.equal(tenantPayments(store, 'tenant-a').some((p) => p.operationId === 'op-match-a'), true);
  assert.equal(tenantPayments(store, 'tenant-b').some((p) => p.operationId === 'op-match-a'), false);
  assert.equal(findTenantUnmatchedByKey(store, 'tenant-b', paymentKey(matchA)), null);
  assert.throws(
    () => confirmResolution(store, {
      tenantId: 'tenant-b',
      paymentKey: paymentKey(matchA),
      invoiceMemoCode: 'SF-SHARE1',
      idempotencyKey: 'iso-1',
    }),
    (err) => err.statusCode === 404
  );

  // Tenant B cannot target tenant A's invoice with any key/body.
  const paymentB = addUnmatched(store, makePayment({
    txId: hex64('5'), operationId: 'op-b', to: WALLET_C, memo: 'SF-NOPE99', amount: '3.0',
  }));
  const reconciledB = reconcileTenant(store, 'tenant-b');
  assert.deepEqual(reconciledB.invoices.map((i) => i.memoCode), ['SF-SHARE2']);
  assert.throws(
    () => confirmResolution(store, {
      tenantId: 'tenant-b',
      paymentKey: paymentKey(paymentB),
      invoiceMemoCode: 'SF-SHARE1',
      idempotencyKey: 'iso-2',
    }),
    (err) => err.statusCode === 404
  );
});

test('suggest: close top suggestions are flagged ambiguous with a warning', () => {
  const invA = makeInvoice({ memoCode: 'SF-AAAAAA', amount: '10.0', customer: 'A Co' });
  const invB = makeInvoice({ memoCode: 'SF-BBBBBB', amount: '10.0', customer: 'B Co' });
  const payment = makePayment({ memo: '', amount: '10.0' });
  const result = buildSuggestionsForPayment(payment, [invA, invB]);
  assert.equal(result.suggestions.length, 2);
  assert.equal(result.suggestions[0].score, result.suggestions[1].score);
  assert.equal(result.ambiguous, true);
  assert.match(result.warning, /Ambiguous match/);
  for (const s of result.suggestions) {
    assert.ok(s.reasons.length > 0);
    assert.equal(typeof s.score, 'number');
  }
});

test('suggest: exact, partial, overpaid, slight-under and fee-shortfall projections', () => {
  const invoice = makeInvoice({ memoCode: 'SF-AMT001', amount: '10.0' });
  const exact = scoreInvoice(makePayment({ memo: 'SF-AMT001', amount: '10.0' }), invoice, [invoice]);
  assert.equal(exact.projectedStatus, 'PAID');
  assert.equal(exact.projectedRemainingBalance, '0.0');
  assert.ok(exact.reasons.some((r) => /equals the remaining balance/.test(r)));

  const partial = scoreInvoice(makePayment({ memo: 'SF-AMT001', amount: '4.0' }), invoice, [invoice]);
  assert.equal(partial.projectedStatus, 'PARTIAL');
  assert.equal(partial.projectedRemainingBalance, '6.0');
  assert.ok(partial.reasons.some((r) => /would make the invoice PARTIAL/.test(r)));

  const over = scoreInvoice(makePayment({ memo: 'SF-AMT001', amount: '12.0' }), invoice, [invoice]);
  assert.equal(over.projectedStatus, 'OVERPAID');
  assert.equal(over.projectedRemainingBalance, '0.0');
  assert.ok(over.reasons.some((r) => /would OVERPAY the invoice/.test(r)));

  const slight = scoreInvoice(makePayment({ memo: 'SF-AMT001', amount: '9.99' }), invoice, [invoice]);
  assert.equal(slight.projectedStatus, 'PARTIAL');
  assert.ok(slight.reasons.some((r) => /slightly under the remaining balance/.test(r)));
  assert.equal(slight.score, 100 + 25 + 15);

  const tolInvoice = makeInvoice({ memoCode: 'SF-AMT001', amount: '10.0', asset: USDC, feeTolerance: '0.01' });
  const fee = scoreInvoice(makePayment({
    memo: 'SF-AMT001', amount: '9.99', asset: USDC, from: PAYER,
  }), tolInvoice, [tolInvoice]);
  assert.equal(fee.projectedStatus, 'PAID');
  assert.equal(fee.projectedContractStatus, 'PARTIAL');
  assert.equal(fee.projectedToleranceApplied, true);
  assert.ok(fee.reasons.some((r) => /within the invoice fee tolerance/.test(r)));
});

test('suggest: already paid and cancelled invoices are never suggested', (t) => {
  const { store } = tempStore(t);
  store.addInvoice(makeInvoice({ memoCode: 'SF-PAID01', amount: '3.0' }));
  store.addPayment(makePayment({
    txId: hex64('6'), operationId: 'op-paid-exact', memo: 'SF-PAID01', amount: '3.0',
  }));
  store.addInvoice(makeInvoice({ memoCode: 'SF-CANCE1', amount: '7.0', cancelled: true }));
  store.addInvoice(makeInvoice({ memoCode: 'SF-NOPE98', amount: '7.0' }));
  addUnmatched(store, makePayment({
    txId: REAL_DEMO_TX, operationId: 'op-demo-1', memo: 'SF-NOPE99', amount: '7.0',
  }));
  const { invoices, unmatchedPayments } = reconcileTenant(store, 'default');
  const paid = invoices.find((i) => i.memoCode === 'SF-PAID01');
  assert.equal(paid.status, 'PAID');
  const wrong = unmatchedPayments.find((p) => p.operationId === 'op-demo-1');
  const suggestions = buildSuggestionsForPayment(wrong, invoices);
  assert.ok(!suggestions.suggestions.some((s) => s.invoiceMemoCode === 'SF-PAID01'));
  assert.ok(!suggestions.suggestions.some((s) => s.invoiceMemoCode === 'SF-CANCE1'));

  assert.throws(
    () => confirmResolution(store, {
      tenantId: 'default',
      paymentKey: paymentKey(wrong),
      invoiceMemoCode: 'SF-PAID01',
      idempotencyKey: 'paid-1',
    }),
    (err) => err.statusCode === 409 && /already settled/.test(err.message)
  );
});

// ---------------------------------------------------------------------------
// 2. confirm, record, idempotency, undo

test('confirm: records original memo, note, tx, reasons and credits once across double-clicks', (t) => {
  const { store, invoice, payment } = setupDefault(t);
  const key = paymentKey(payment);
  const first = confirmResolution(store, {
    tenantId: 'default',
    paymentKey: key,
    invoiceMemoCode: 'SF-NOPE98',
    note: 'Client paid with typo',
    idempotencyKey: 'confirm-1',
    contractId: CANONICAL_CONTRACT_ID,
  });
  assert.equal(first.created, true);
  assert.equal(first.idempotentReplay, false);
  assert.equal(first.invoice.status, 'PAID');
  assert.equal(first.invoice.receivedAmount, '7.0');
  assert.equal(first.resolution.originalMemo, 'SF-NOPE99');
  assert.equal(first.resolution.note, 'Client paid with typo');
  assert.equal(first.resolution.txId, REAL_DEMO_TX);
  assert.equal(first.resolution.tenantId, 'default');
  assert.equal(first.resolution.status, 'CONFIRMED');
  assert.equal(first.resolution.attestation.status, 'NOT_QUEUED');
  assert.equal(first.resolution.attestation.contractId, CANONICAL_CONTRACT_ID);
  assert.ok(first.resolution.suggestionReasons.length > 0);
  assert.equal(store.listResolutions('default').length, 1);
  assert.equal(store.listResolutionAudit('default').length, 1);
  assert.equal(store.listResolutionAudit('default')[0].action, 'confirmed');

  // Double-click replay with the same idempotency key returns the same record.
  const replay = confirmResolution(store, {
    tenantId: 'default',
    paymentKey: key,
    invoiceMemoCode: 'SF-NOPE98',
    note: 'Client paid with typo',
    idempotencyKey: 'confirm-1',
  });
  assert.equal(replay.idempotentReplay, true);
  assert.equal(replay.resolution.id, first.resolution.id);
  assert.equal(store.listResolutions('default').length, 1);
  assert.equal(store.listResolutionAudit('default').length, 1);
  const after = reconcileTenant(store, 'default');
  const credited = after.invoices.find((i) => i.memoCode === 'SF-NOPE98');
  assert.equal(credited.receivedAmount, '7.0');
  assert.equal(credited.payments.length, 1);
  assert.equal(credited.payments[0].memo, 'SF-NOPE99');
  assert.equal(credited.payments[0].resolvedManually, true);
  assert.equal(credited.payments[0].manualResolutionId, first.resolution.id);

  // Same key with different invoice is rejected; different key cannot double-credit.
  assert.throws(() => confirmResolution(store, {
    tenantId: 'default',
    paymentKey: key,
    invoiceMemoCode: 'SF-OTHER1',
    idempotencyKey: 'confirm-1',
  }), (err) => err.statusCode === 409);
  assert.throws(() => confirmResolution(store, {
    tenantId: 'default',
    paymentKey: key,
    invoiceMemoCode: 'SF-NOPE98',
    idempotencyKey: 'confirm-2',
  }), (err) => err.statusCode === 404);
  assert.equal(store.getInvoiceByMemo('SF-NOPE98').receivedAmount, '7.0');
  assert.equal(store.getResolution(first.resolution.id).invoiceMemoCode, 'SF-NOPE98');
});

test('undo: before attestation reverses the credit, keeps history and restores unmatched visibility', (t) => {
  const { store, payment } = setupDefault(t);
  const confirmed = confirmResolution(store, {
    tenantId: 'default',
    paymentKey: paymentKey(payment),
    invoiceMemoCode: 'SF-NOPE98',
    note: 'before attestation',
    idempotencyKey: 'c-undo-1',
    contractId: CANONICAL_CONTRACT_ID,
  });
  assert.equal(tenantUnmatched(store, 'default').length, 0);
  const undone = undoResolution(store, {
    tenantId: 'default',
    resolutionId: confirmed.resolution.id,
    idempotencyKey: 'u-1',
  });
  assert.equal(undone.resolution.status, 'REVERSED');
  assert.equal(undone.invoice.status, 'UNPAID');
  assert.equal(undone.invoice.receivedAmount, '0.0');
  assert.equal(undone.invoice.payments.length, 0);
  assert.equal(tenantUnmatched(store, 'default').length, 1);
  assert.equal(tenantUnmatched(store, 'default')[0].txId, REAL_DEMO_TX);
  assert.equal(store.listResolutions('default').length, 1, 'reversed record must not be deleted');
  const audit = store.listResolutionAudit('default');
  assert.deepEqual(audit.map((a) => a.action), ['confirmed', 'reversed']);
  assert.equal(undone.resolution.reversal.previousAttestation.status, 'NOT_QUEUED');
  assert.equal(undone.resolution.reversal.idempotencyKey, 'u-1');
  // Replay same undo key is idempotent.
  const replay = undoResolution(store, {
    tenantId: 'default',
    resolutionId: confirmed.resolution.id,
    idempotencyKey: 'u-1',
  });
  assert.equal(replay.idempotentReplay, true);
});

test('undo: rejected once attestation is pending/submitted or confirmed', (t) => {
  const { store, payment } = setupDefault(t);
  const confirmed = confirmResolution(store, {
    tenantId: 'default',
    paymentKey: paymentKey(payment),
    invoiceMemoCode: 'SF-NOPE98',
    idempotencyKey: 'c-lock-1',
    contractId: CANONICAL_CONTRACT_ID,
  });
  const res = store.getResolution(confirmed.resolution.id);
  res.attestation.status = 'PENDING';
  res.attestation.submittedAt = '2026-12-24T00:00:00.000Z';
  store.save();
  assert.throws(() => undoResolution(store, {
    tenantId: 'default',
    resolutionId: res.id,
    idempotencyKey: 'u-pending',
  }), (err) => err.statusCode === 409 && err.code === 'UNDO_LOCKED' && /cannot undo/.test(err.message));
  assert.equal(res.status, 'CONFIRMED');

  res.attestation.status = 'CONFIRMED';
  res.attestation.txHash = hex64('9');
  store.save();
  const view = resolutionView(res, { contractId: CANONICAL_CONTRACT_ID });
  assert.equal(view.canUndo, false);
  assert.match(view.undoBlockedReason, /already confirmed/);
  assert.equal(view.attestation.verifyUrl, `${EXPLORER_BASE}/tx/${hex64('9')}`);
  assert.throws(() => undoResolution(store, {
    tenantId: 'default',
    resolutionId: res.id,
    idempotencyKey: 'u-confirmed',
  }), (err) => err.statusCode === 409 && err.code === 'UNDO_LOCKED');
  assert.equal(res.status, 'CONFIRMED');
  assert.equal(store.getInvoiceByMemo('SF-NOPE98').status, 'PAID');
});

// ---------------------------------------------------------------------------
// 3. attestation lifecycle (mocked, canonical contract only)

test('attestation: disabled operator leaves resolution NOT_QUEUED and undoable', async (t) => {
  const { store, payment } = setupDefault(t);
  const confirmed = confirmResolution(store, {
    tenantId: 'default',
    paymentKey: paymentKey(payment),
    invoiceMemoCode: 'SF-NOPE98',
    idempotencyKey: 'c-att-off',
    contractId: CANONICAL_CONTRACT_ID,
  });
  const { service } = makeAttService(store, { secret: '' });
  assert.equal(service.enabled, false);
  const out = await service.processResolution(confirmed.resolution.id);
  assert.equal(out.skipped, true);
  const res = store.getResolution(confirmed.resolution.id);
  assert.equal(res.attestation.status, 'NOT_QUEUED');
  const view = resolutionView(res, { contractId: CANONICAL_CONTRACT_ID });
  assert.equal(view.attestation.verifyUrl, null);
  assert.equal(view.canUndo, true);
});

test('attestation: confirmed resolution uses canonical contract, tracks status and never puts names/notes on-chain', async (t) => {
  const { store, payment } = setupDefault(t);
  const note = 'SECRET MERCHANT NOTE do not publish';
  const confirmed = confirmResolution(store, {
    tenantId: 'default',
    paymentKey: paymentKey(payment),
    invoiceMemoCode: 'SF-NOPE98',
    note,
    idempotencyKey: 'c-att-ok',
    contractId: CANONICAL_CONTRACT_ID,
  });
  const { service, calls } = makeAttService(store);
  const out = await service.processResolution(confirmed.resolution.id);
  assert.equal(out.skipped, false);
  assert.equal(out.status, 'CONFIRMED');
  assert.equal(out.txHash, padHash(2));
  assert.deepEqual(calls.map((c) => c.method), ['register_invoice', 'record_payment']);
  const register = calls[0].args;
  const record = calls[1].args;
  assert.equal(register.memo_code, 'SF-NOPE98');
  assert.notEqual(register.customer, 'Alice Private Customer');
  assert.match(register.customer, /^[0-9a-f]{64}$/);
  assert.equal(record.memo_code, 'SF-NOPE98');
  assert.equal(record.payment.operation_id, 'op-demo-1');
  const wire = JSON.stringify(calls, (key, value) => (typeof value === 'bigint' ? value.toString() : value));
  assert.ok(!wire.includes('Alice Private Customer'));
  assert.ok(!wire.includes(note));
  assert.ok(!wire.includes('SF-NOPE99'));

  const res = store.getResolution(confirmed.resolution.id);
  assert.equal(res.attestation.status, 'CONFIRMED');
  assert.equal(res.attestation.contractId, CANONICAL_CONTRACT_ID);
  assert.equal(res.attestation.attempts, 1);
  assert.ok(res.attestation.submittedAt);
  assert.ok(res.attestation.confirmedAt);
  const view = resolutionView(res, { contractId: CANONICAL_CONTRACT_ID });
  assert.equal(view.canUndo, false);
  assert.ok(view.attestation.verifyUrl.startsWith(`${EXPLORER_BASE}/tx/`));
  assert.equal(store.getAttestation('SF-NOPE98').contractId, CANONICAL_CONTRACT_ID);

  // No double-write on repeated calls.
  const again = await service.processResolution(confirmed.resolution.id);
  assert.equal(again.skipped, true);
  assert.equal(again.reason, 'already confirmed');
  assert.equal(calls.length, 2);
});

test('attestation: pending state locks undo and only a confirmed attestation exposes Verify', async (t) => {
  const { store, payment } = setupDefault(t);
  const confirmed = confirmResolution(store, {
    tenantId: 'default',
    paymentKey: paymentKey(payment),
    invoiceMemoCode: 'SF-NOPE98',
    idempotencyKey: 'c-att-pending',
    contractId: CANONICAL_CONTRACT_ID,
  });
  let release;
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const { service } = makeAttService(store, {
    handler: async ({ method }) => {
      if (method === 'register_invoice') return { txHash: hex64('b') };
      markStarted();
      await gate;
      return { txHash: hex64('c') };
    },
  });
  const pending = service.processResolution(confirmed.resolution.id);
  await started;
  const during = store.getResolution(confirmed.resolution.id);
  assert.equal(during.attestation.status, 'PENDING');
  assert.ok(during.attestation.submittedAt);
  const view = resolutionView(during, { contractId: CANONICAL_CONTRACT_ID });
  assert.equal(view.canUndo, false);
  assert.equal(view.attestation.verifyUrl, null);
  assert.throws(() => undoResolution(store, {
    tenantId: 'default',
    resolutionId: during.id,
    idempotencyKey: 'u-pending-real',
  }), (err) => err.code === 'UNDO_LOCKED');
  release();
  const out = await pending;
  assert.equal(out.status, 'CONFIRMED');
  assert.equal(out.txHash, hex64('c'));
  const after = resolutionView(store.getResolution(confirmed.resolution.id), { contractId: CANONICAL_CONTRACT_ID });
  assert.equal(after.attestation.verifyUrl, `${EXPLORER_BASE}/tx/${hex64('c')}`);
});

test('attestation: failure is persisted for safe retry and duplicate contract error counts as confirmed', async (t) => {
  const { store, payment } = setupDefault(t);
  const confirmed = confirmResolution(store, {
    tenantId: 'default',
    paymentKey: paymentKey(payment),
    invoiceMemoCode: 'SF-NOPE98',
    idempotencyKey: 'c-att-retry',
    contractId: CANONICAL_CONTRACT_ID,
  });
  let recordCalls = 0;
  const { service, calls } = makeAttService(store, {
    handler: async ({ method }) => {
      if (method === 'record_payment') {
        recordCalls++;
        if (recordCalls === 1) throw new Error('rpc down');
        return { txHash: hex64('d') };
      }
      return { txHash: hex64('e') };
    },
  });
  const failed = await service.processResolution(confirmed.resolution.id);
  assert.equal(failed.status, 'FAILED');
  assert.match(failed.lastError, /rpc down/);
  const res = store.getResolution(confirmed.resolution.id);
  assert.equal(res.attestation.status, 'FAILED');
  assert.equal(res.attestation.attempts, 1);
  assert.ok(res.attestation.submittedAt);
  const view = resolutionView(res, { contractId: CANONICAL_CONTRACT_ID });
  assert.equal(view.canUndo, false);
  assert.equal(view.attestation.verifyUrl, null);
  assert.throws(() => undoResolution(store, {
    tenantId: 'default',
    resolutionId: res.id,
    idempotencyKey: 'u-failed-locked',
  }), (err) => err.code === 'UNDO_LOCKED');

  const retried = await service.processResolution(confirmed.resolution.id);
  assert.equal(retried.status, 'CONFIRMED');
  assert.equal(retried.txHash, hex64('d'));
  assert.equal(store.getResolution(confirmed.resolution.id).attestation.attempts, 2);
  assert.equal(recordCalls, 2);
  assert.equal(calls.filter((c) => c.method === 'register_invoice').length, 1);

  // Duplicate contract error on a fresh resolution is treated as confirmed (no double-write failure).
  const secondPayment = addUnmatched(store, makePayment({
    txId: hex64('8'), operationId: 'op-demo-2', amount: '7.0', memo: 'SF-NOPE99',
  }));
  store.addInvoice(makeInvoice({ memoCode: 'SF-DUP001', amount: '7.0' }));
  const second = confirmResolution(store, {
    tenantId: 'default',
    paymentKey: paymentKey(secondPayment),
    invoiceMemoCode: 'SF-DUP001',
    idempotencyKey: 'c-att-dup',
    contractId: CANONICAL_CONTRACT_ID,
  });
  const dupSvc = makeAttService(store, {
    handler: async ({ method }) => {
      if (method === 'record_payment') {
        const err = new Error('HostError: Error(Contract, #3) DuplicatePayment');
        throw err;
      }
      return { txHash: hex64('f') };
    },
  });
  const dupOut = await dupSvc.service.processResolution(second.resolution.id);
  assert.equal(dupOut.status, 'CONFIRMED');
  const dupView = resolutionView(store.getResolution(second.resolution.id), { contractId: CANONICAL_CONTRACT_ID });
  assert.equal(dupView.attestation.status, 'CONFIRMED');
  assert.equal(dupView.attestation.verifyUrl, `${EXPLORER_BASE}/contract/${CANONICAL_CONTRACT_ID}`);
});

test('attestation: processPending retries failed resolution attestations', async (t) => {
  const { store, payment } = setupDefault(t);
  const confirmed = confirmResolution(store, {
    tenantId: 'default',
    paymentKey: paymentKey(payment),
    invoiceMemoCode: 'SF-NOPE98',
    idempotencyKey: 'c-att-pending-retry',
    contractId: CANONICAL_CONTRACT_ID,
  });
  let recordCalls = 0;
  const { service } = makeAttService(store, {
    handler: async ({ method }) => {
      if (method === 'record_payment') {
        recordCalls++;
        if (recordCalls === 1) throw new Error('temporary outage');
        return { txHash: hex64('a') };
      }
      return { txHash: hex64('b') };
    },
  });
  await service.processResolution(confirmed.resolution.id);
  assert.equal(store.getResolution(confirmed.resolution.id).attestation.status, 'FAILED');
  const out = await service.processPending();
  assert.equal(store.getResolution(confirmed.resolution.id).attestation.status, 'CONFIRMED');
  assert.ok(out.payments >= 1);
  assert.equal(out.failures, 0);
});

// ---------------------------------------------------------------------------
// 4. report / CSV / HTML / buyer agreement + escape safety

test('agreement: dashboard view, buyer view, report JSON, CSV and HTML agree after resolution and undo', (t) => {
  const { store, payment } = setupDefault(t);
  const attestation = new AttestationService({
    store, contractId: CANONICAL_CONTRACT_ID, rpcUrl: 'https://rpc.invalid', operatorSecret: '', logger: null,
  });
  const views = createViews({ attestation, config: { USDC_ISSUER, SETTLEMENT_CONTRACT_ID: CANONICAL_CONTRACT_ID }, store });
  const evilNote = '=SUM(A1) "quoted", line\nbreak <img src=x onerror=alert(1)>';
  const confirmed = confirmResolution(store, {
    tenantId: 'default',
    paymentKey: paymentKey(payment),
    invoiceMemoCode: 'SF-NOPE98',
    note: evilNote,
    idempotencyKey: 'c-agree-1',
    contractId: CANONICAL_CONTRACT_ID,
  });

  const report = buildTenantReport(store, 'default');
  const reportRow = report.invoices.find((i) => i.memoCode === 'SF-NOPE98');
  assert.equal(report.summary.invoiceCount, 1);
  assert.equal(report.summary.totals.PAID, 1);
  assert.equal(report.summary.totals.UNPAID, 0);
  assert.equal(report.summary.unmatchedPaymentCount, 0);
  assert.equal(reportRow.status, 'PAID');
  assert.equal(reportRow.receivedAmount, '7.0');
  assert.equal(reportRow.resolvedManually, true);
  assert.equal(reportRow.resolutionLabel, 'resolved manually');
  assert.equal(reportRow.manualResolutions.length, 1);
  assert.equal(reportRow.manualResolutions[0].originalMemo, 'SF-NOPE99');
  assert.equal(reportRow.manualResolutions[0].note, evilNote);
  assert.equal(reportRow.manualResolutions[0].txId, REAL_DEMO_TX);
  assert.equal(reportRow.manualResolutions[0].label, 'resolved manually');
  assert.equal(reportRow.manualResolutions[0].invoiceMemoCode, 'SF-NOPE98');

  const csv = buildCsv(reconcileTenant(store, 'default').invoices);
  assert.equal(csv.split('\r\n')[0], 'memo_code,customer,amount,asset,status,received_amount,payment_count,due_date,receiving_wallet,payment_tx_hashes,resolution_label,original_memo,resolution_note');
  assert.ok(csv.includes(`,PAID,7.0,1,2027-01-15,${WALLET_A},${REAL_DEMO_TX},resolved manually,SF-NOPE99,"'=SUM(A1) ""quoted"", line\nbreak <img src=x onerror=alert(1)>"\r\n`));

  const html = buildHtml(report);
  assert.ok(html.includes('resolved manually'));
  assert.ok(html.includes('SF-NOPE99'));
  assert.ok(html.includes(REAL_DEMO_TX));
  assert.ok(!html.includes('<img src=x onerror=alert(1)>'));
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));

  const rawInvoice = store.getInvoiceByMemo('SF-NOPE98');
  const dash = views.invoiceView(rawInvoice);
  assert.equal(dash.status, 'PAID');
  assert.equal(dash.receivedAmount, '7.0');
  assert.equal(dash.resolvedManually, true);
  assert.equal(dash.manualResolutions[0].note, evilNote);
  assert.equal(dash.manualResolutions[0].attestation.verifyUrl, null);
  const buyer = views.buyerPayView(rawInvoice);
  assert.equal(buyer.status, reportRow.status);
  assert.equal(buyer.receivedAmount, reportRow.receivedAmount);
  assert.ok(!JSON.stringify(buyer).includes(evilNote));
  assert.ok(!JSON.stringify(buyer).includes('SF-NOPE99'));

  undoResolution(store, {
    tenantId: 'default',
    resolutionId: confirmed.resolution.id,
    idempotencyKey: 'u-agree-1',
  });
  const afterReport = buildTenantReport(store, 'default');
  const afterRow = afterReport.invoices.find((i) => i.memoCode === 'SF-NOPE98');
  assert.equal(afterRow.status, 'UNPAID');
  assert.equal(afterRow.resolvedManually, undefined);
  assert.equal(afterRow.manualResolutions, undefined);
  assert.equal(afterReport.summary.totals.PAID, 0);
  assert.equal(afterReport.summary.totals.UNPAID, 1);
  assert.equal(afterReport.summary.unmatchedPaymentCount, 1);
  const afterCsv = buildCsv(reconcileTenant(store, 'default').invoices);
  assert.ok(afterCsv.includes(',UNPAID,0.0,0,2027-01-15,'));
  assert.ok(afterCsv.trimEnd().endsWith(',,,'));
  const afterBuyer = views.buyerPayView(store.getInvoiceByMemo('SF-NOPE98'));
  assert.equal(afterBuyer.status, 'UNPAID');
  assert.equal(afterBuyer.receivedAmount, '0.0');
  assert.ok(!buildHtml(afterReport).includes('resolved manually'));
  assert.equal(store.listResolutionAudit('default').length, 2);
});

// ---------------------------------------------------------------------------
// 5. persistence: restart and Postgres snapshot

test('persistence: resolution, audit and canonical invoice state survive JSON restart, including undo', (t) => {
  const { store, file, payment } = setupDefault(t);
  const confirmed = confirmResolution(store, {
    tenantId: 'default',
    paymentKey: paymentKey(payment),
    invoiceMemoCode: 'SF-NOPE98',
    note: 'survives restart',
    idempotencyKey: 'c-restart',
    contractId: CANONICAL_CONTRACT_ID,
  });
  const reloaded = new Store(file);
  assert.equal(reloaded.listResolutions('default').length, 1);
  assert.equal(reloaded.listResolutionAudit('default').length, 1);
  const rec = reconcileTenant(reloaded, 'default');
  const inv = rec.invoices.find((i) => i.memoCode === 'SF-NOPE98');
  assert.equal(inv.status, 'PAID');
  assert.equal(inv.receivedAmount, '7.0');
  assert.equal(inv.manualResolutions[0].originalMemo, 'SF-NOPE99');
  assert.equal(buildTenantReport(reloaded, 'default').invoices[0].resolvedManually, true);
  undoResolution(reloaded, {
    tenantId: 'default',
    resolutionId: confirmed.resolution.id,
    idempotencyKey: 'u-restart',
  });
  const reloaded2 = new Store(file);
  assert.equal(reloaded2.getResolution(confirmed.resolution.id).status, 'REVERSED');
  assert.deepEqual(reloaded2.listResolutionAudit('default').map((a) => a.action), ['confirmed', 'reversed']);
  assert.equal(reconcileTenant(reloaded2, 'default').invoices[0].status, 'UNPAID');
  assert.equal(tenantUnmatched(reloaded2, 'default').length, 1);
});

test('persistence: Postgres snapshot survives redeploy with resolution and reversal audit state', async (t) => {
  let stored = null;
  const pool = {
    async query(sql, params = []) {
      if (/^\s*CREATE TABLE/i.test(sql)) return { rows: [] };
      if (/^\s*SELECT data FROM settleflow_store/i.test(sql)) {
        return { rows: stored == null ? [] : [{ data: JSON.parse(JSON.stringify(stored)) }] };
      }
      if (/^\s*INSERT INTO settleflow_store/i.test(sql)) {
        stored = JSON.parse(params[1]);
        return { rows: [] };
      }
      throw new Error(`unexpected SQL: ${sql}`);
    },
  };
  const dir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-resolve-pg1-'));
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-resolve-pg2-'));
  const dir3 = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-resolve-pg3-'));
  t.after(() => {
    for (const d of [dir1, dir2, dir3]) fs.rmSync(d, { recursive: true, force: true });
  });
  const s1 = new Store(path.join(dir1, 'store.json'));
  s1.attachRemote(new PostgresSnapshotStore({ pool }));
  s1.addInvoice(makeInvoice({ memoCode: 'SF-NOPE98', amount: '7.0', customer: 'PG Co' }));
  const p = addUnmatched(s1, makePayment({ txId: REAL_DEMO_TX, operationId: 'op-pg', amount: '7.0', memo: 'SF-NOPE99' }));
  const confirmed = confirmResolution(s1, {
    tenantId: 'default',
    paymentKey: paymentKey(p),
    invoiceMemoCode: 'SF-NOPE98',
    note: 'pg note',
    idempotencyKey: 'c-pg',
    contractId: CANONICAL_CONTRACT_ID,
  });
  await s1.flush();

  const s2 = new Store(path.join(dir2, 'store.json'));
  const adapter2 = new PostgresSnapshotStore({ pool });
  const snap = await adapter2.load();
  assert.ok(snap);
  assert.ok(s2.hydrate(snap));
  assert.equal(s2.listResolutions('default').length, 1);
  assert.equal(s2.listResolutionAudit('default').length, 1);
  const rec2 = reconcileTenant(s2, 'default');
  assert.equal(rec2.invoices[0].status, 'PAID');
  assert.equal(rec2.invoices[0].manualResolutions[0].originalMemo, 'SF-NOPE99');
  undoResolution(s2, {
    tenantId: 'default',
    resolutionId: confirmed.resolution.id,
    idempotencyKey: 'u-pg',
  });
  s2.attachRemote(adapter2);
  s2.save();
  await s2.flush();

  const s3 = new Store(path.join(dir3, 'store.json'));
  const snap3 = await new PostgresSnapshotStore({ pool }).load();
  assert.ok(s3.hydrate(snap3));
  assert.equal(s3.getResolution(confirmed.resolution.id).status, 'REVERSED');
  assert.deepEqual(s3.listResolutionAudit('default').map((a) => a.action), ['confirmed', 'reversed']);
  assert.equal(reconcileTenant(s3, 'default').invoices[0].status, 'UNPAID');
  assert.equal(tenantUnmatched(s3, 'default').length, 1);
});

// ---------------------------------------------------------------------------
// 6. judge demo seed + proof honesty + dashboard strings

test('demo: seeded judge payment resolves in one confirmation and resetDemo restores it for the next judge', (t) => {
  const { store } = tempStore(t);
  const seeded = seedIfEmpty(store, SEED_PATH);
  assert.equal(seeded.seeded, true);
  assert.equal(seeded.invoices, 10);
  const unmatched = tenantUnmatched(store, 'default');
  assert.equal(unmatched.length, 2);
  const p = unmatched.find((x) => x.txId === REAL_DEMO_TX);
  assert.ok(p, 'seeded real wrong-memo payment missing');
  assert.match(p.seededCopyLabel, /Seeded copy of the real Step 2 wrong-memo testnet transaction/);
  const { invoices } = reconcileTenant(store, 'default');
  const sug = buildSuggestionsForPayment(p, invoices);
  assert.equal(sug.suggestions[0].invoiceMemoCode, 'SF-NOPE98');
  assert.equal(sug.suggestions[0].score, 135);
  assert.equal(sug.ambiguous, false);
  assert.equal(sug.suggestions[0].projectedStatus, 'PAID');

  const res = confirmResolution(store, {
    tenantId: 'default',
    paymentKey: paymentKey(p),
    invoiceMemoCode: 'SF-NOPE98',
    note: 'judge demo',
    idempotencyKey: 'judge-1',
    contractId: CANONICAL_CONTRACT_ID,
  });
  assert.equal(res.invoice.status, 'PAID');
  assert.equal(tenantUnmatched(store, 'default').length, 1);

  const reset = resetDemo(store, SEED_PATH);
  assert.equal(reset.seeded, true);
  assert.equal(reset.invoices, 10);
  assert.equal(store.listResolutions().length, 0);
  assert.equal(store.listResolutionAudit().length, 0);
  const attestations = store.listAttestations();
  assert.deepEqual(Object.keys(attestations), ['SF-KTBXNV']);
  assert.equal(attestations['SF-KTBXNV'].contractId, CANONICAL_CONTRACT_ID);
  assert.equal(attestations['SF-KTBXNV'].status, 'REGISTERED');
  assert.equal(store.getInvoiceByMemo('SF-NOPE98').status, 'UNPAID');
  assert.equal(tenantUnmatched(store, 'default').length, 2);
  const again = buildSuggestionsForPayment(
    tenantUnmatched(store, 'default').find((x) => x.txId === REAL_DEMO_TX),
    reconcileTenant(store, 'default').invoices
  );
  assert.equal(again.suggestions[0].invoiceMemoCode, 'SF-NOPE98');

  const proof = JSON.parse(fs.readFileSync(path.join(ROOT, 'proofs', 'resolve-unmatched.json'), 'utf8'));
  const deploy = JSON.parse(fs.readFileSync(path.join(ROOT, 'proofs', 'soroban-deploy.json'), 'utf8'));
  assert.equal(proof.canonicalContractId, deploy.contractId);
  assert.equal(proof.canonicalContractId, CANONICAL_CONTRACT_ID);
  assert.equal(proof.demo.realTransactionHash, REAL_DEMO_TX);
  assert.equal(proof.demo.seededCopy, true);
  assert.equal(proof.demo.wrongMemo, 'SF-NOPE99');
  assert.equal(proof.demo.seededInvoiceMemo, 'SF-NOPE98');
  const proofCases = JSON.parse(fs.readFileSync(path.join(ROOT, 'proofs', 'proof-cases.json'), 'utf8'));
  assert.ok(JSON.stringify(proofCases).includes(REAL_DEMO_TX), 'demo tx must be a real proof-cases transaction');
});

test('ui: dashboard exposes resolve/undo/demo controls, warnings and escaping', () => {
  const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  assert.doesNotThrow(() => new (require('node:vm').Script)(app, { filename: 'app.js' }));
  for (const needle of [
    '/api/unmatched/', '/suggestions', '/resolve', '/api/resolutions/', '/undo',
    '/api/demo/status', '/api/demo/reset', 'resolved manually', 'Undo resolution',
    'On-chain attestation cannot be erased once submitted or confirmed',
    'escapeHtml(r.note', 'escapeHtml(s.invoiceMemoCode',
  ]) {
    assert.ok(app.includes(needle), needle);
  }
  const index = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  assert.ok(index.includes('id="reset-demo-btn"'));
  assert.match(index, /Payments are never auto-assigned/);
  const css = fs.readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8');
  assert.match(css, /\.resolve-box \{/);
  assert.match(css, /\.warning/);
});
