'use strict';
// Hard adversarial regression tests (offline, no network, no live payments).
// Covers reproduced tenant-payment visibility and legacy-resolution undo bugs,
// replay/idempotency, report agreement and escaping, persistence with JSON and
// mocked Postgres, seeded proof honesty, due dates and malformed input.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sdk = require('@stellar/stellar-sdk');

const { Store } = require('../server/store');
const { createInvoice } = require('../server/invoices');
const { reconcile, applyReconciliation } = require('../server/engine');
const { AttestationService, buildVerifyUrl } = require('../server/attestation');
const { makeHorizonFetch } = require('./horizon-fixture');
const { createViews } = require('../server/views');
const { paymentKey } = require('../server/payment-identity');
const {
  tenantPayments, tenantUnmatched, reconcileTenant, buildTenantReport,
} = require('../server/tenant');
const {
  confirmResolution, undoResolution,
} = require('../server/resolutions');
const { scanWallets } = require('../server/horizon');
const { seedIfEmpty, resetDemo } = require('../server/seed');
const { PostgresSnapshotStore } = require('../server/pg-store');
const { buildCsv, buildHtml } = require('../server/report');

const ROOT = path.join(__dirname, '..');
const SEED_PATH = path.join(ROOT, 'seed', 'demo-store.json');
const CANONICAL_CONTRACT_ID = 'CBKYCYPWWD73MBXB5ZD3UEUKTDV45JSB6SA5UTJUMPW546YWXL6E2HLT';
const SEED_REGISTER_TX = '4cb73b37080eba4be32869a30e5be16a6c088ca473bfd5c8d7da2e92bf0156a8';
const SEED_RECORD_PAYMENT_TX = 'e5232f6f3064c51d88f2959b43356a6abb7836936f85d0a8d0c7e2b0d1cd7c9e';
const SEEDED_PAYMENT_TX = 'd65ba75e58fa4fbb786bc47c33c2dbad7d6b2d6f63c9c2a6e23d3778b9d0f795';
const REAL_DEMO_TX = 'b14f31e306e2e68c5dfea610e7a0ed22ebb8cc18befeb84e17a6c2a7d781eebe';
const DEMO_KEY = 'op:27168610199826433';
const USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const USDC = { code: 'USDC', issuer: USDC_ISSUER };
const XLM = { code: 'XLM' };
const WALLET_A = 'GAKDEMUODSWEDDC65BH3EGAEAU6X6V6CGYS36VWOIY6FIQFEB4U5XCQK';
const WALLET_B = 'GBGZID6BWPKMW2S46JSAJAL5IIF5TFOO5O7EGRLZ33C6U3GTER5RJRZH';
const WALLET_C = 'GBTEHTVE3AVMIGEMFL5QAKGFBURXTIJTG6XLHWMKO3CJ7FX3WXGIPR2E';
const SHARED_WALLET = 'GB2PEOPZIZZTFATI3ZVRGFN43ENHHTQ7ABJFEIR2EHMYKWOYR4FZBCDR';
const PAYER = 'GCUSYQ7SF2IL7E63EBUK2RAG4G2O4IVMK5WLPOJTPD4ABPVCCSCQ766V';

function tempStore(t, prefix = 'sf-adversarial-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'store.json');
  return { dir, file, store: new Store(file) };
}

function makeInvoice(patch = {}) {
  const memoCode = patch.memoCode || 'SF-ABCDEF';
  return {
    id: `inv-${memoCode}-${patch.tenantId || 'default'}`,
    memoCode,
    customer: 'Adversarial Co',
    amount: '10.0',
    asset: XLM,
    dueDate: '2027-01-15',
    receivingWallet: WALLET_A,
    createdAt: '2026-12-24T00:00:00.000Z',
    payments: [],
    receivedAmount: '0.0',
    status: 'UNPAID',
    ...patch,
  };
}

function makePayment(patch = {}) {
  return {
    txId: '1'.repeat(64),
    operationId: 'op-adv-1',
    from: PAYER,
    to: WALLET_A,
    amount: '10.0',
    asset: XLM,
    memo: 'SF-ABCDEF',
    ledgerCreatedAt: '2026-12-24T01:00:00Z',
    ...patch,
  };
}

function addUnmatched(store, payment) {
  assert.equal(store.addPayment(payment), true);
  store.markUnmatched(paymentKey(payment));
  store.save();
  return payment;
}

function jsonResponse(obj) {
  return { ok: true, status: 200, json: async () => obj, text: async () => JSON.stringify(obj) };
}

function memoryPgPool(initial = null) {
  let stored = initial == null ? null : JSON.parse(JSON.stringify(initial));
  return {
    get stored() { return stored; },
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
}

// ---------------------------------------------------------------------------
// 1. Reproduced bug: exclusive tenant wallet payments hidden by global memo
// collisions (other tenant invoice or duplicate memo on another wallet).

test('isolation: exclusive tenant wallet payments are not hidden by memo collisions on other wallets', (t) => {
  const { store } = tempStore(t);

  store.addInvoice(makeInvoice({
    memoCode: 'SF-DUP001', tenantId: 'default', receivingWallet: WALLET_A, amount: '5.0',
  }));
  store.addInvoice(makeInvoice({
    memoCode: 'SF-DUP001', tenantId: 'tenant-b', receivingWallet: WALLET_B, amount: '5.0',
  }));
  const ownWalletPayment = {
    txId: '2'.repeat(64), operationId: 'op-dup-a', from: PAYER, to: WALLET_A,
    amount: '5.0', asset: XLM, memo: 'SF-DUP001', ledgerCreatedAt: '2026-12-24T01:00:00Z',
  };
  const otherWalletPayment = {
    txId: '3'.repeat(64), operationId: 'op-dup-b', from: PAYER, to: WALLET_B,
    amount: '5.0', asset: XLM, memo: 'SF-DUP001', ledgerCreatedAt: '2026-12-24T01:00:00Z',
  };
  assert.equal(store.addPayment(ownWalletPayment), true);
  assert.equal(store.addPayment(otherWalletPayment), true);

  // Duplicate memo on two other tenants' wallets, plus a wrong memo on a tenant-a
  // wallet that happens to equal a tenant-b invoice code elsewhere.
  store.addInvoice(makeInvoice({
    memoCode: 'SF-COLL01', tenantId: 'tenant-a', receivingWallet: WALLET_C, amount: '4.0',
  }));
  store.addInvoice(makeInvoice({
    memoCode: 'SF-COLL01', tenantId: 'tenant-b', receivingWallet: WALLET_B, amount: '4.0',
  }));
  store.addInvoice(makeInvoice({
    memoCode: 'SF-ONLYB1', tenantId: 'tenant-b', receivingWallet: WALLET_B, amount: '4.0',
  }));
  const tenantAPayment = {
    txId: '4'.repeat(64), operationId: 'op-coll-a', from: PAYER, to: WALLET_C,
    amount: '4.0', asset: XLM, memo: 'SF-COLL01', ledgerCreatedAt: '2026-12-24T01:01:00Z',
  };
  const tenantAWrongMemo = {
    txId: '5'.repeat(64), operationId: 'op-only-a', from: PAYER, to: WALLET_C,
    amount: '4.0', asset: XLM, memo: 'SF-ONLYB1', ledgerCreatedAt: '2026-12-24T01:02:00Z',
  };
  assert.equal(store.addPayment(tenantAPayment), true);
  assert.equal(store.addPayment(tenantAWrongMemo), true);
  store.markUnmatched('op:op-only-a');
  store.save();

  assert.equal(store.paymentBelongsToTenant(ownWalletPayment, 'default'), true);
  assert.equal(store.paymentBelongsToTenant(ownWalletPayment, 'tenant-b'), false);
  assert.equal(store.paymentBelongsToTenant(otherWalletPayment, 'tenant-b'), true);
  assert.equal(store.paymentBelongsToTenant(otherWalletPayment, 'default'), false);
  assert.equal(store.paymentBelongsToTenant(tenantAPayment, 'tenant-a'), true);
  assert.equal(store.paymentBelongsToTenant(tenantAPayment, 'tenant-b'), false);
  assert.equal(store.paymentBelongsToTenant(tenantAWrongMemo, 'tenant-a'), true);

  assert.deepEqual(
    tenantPayments(store, 'tenant-a').map((p) => p.operationId).sort(),
    ['op-coll-a', 'op-only-a']
  );
  assert.equal(tenantUnmatched(store, 'tenant-a').some((p) => p.operationId === 'op-only-a'), true);

  const defaultRec = reconcileTenant(store, 'default');
  const dupDefault = defaultRec.invoices.find((i) => i.memoCode === 'SF-DUP001' && i.receivingWallet === WALLET_A);
  assert.ok(dupDefault);
  assert.equal(dupDefault.status, 'PAID');
  assert.equal(dupDefault.receivedAmount, '5.0');
  assert.equal(reconcileTenant(store, 'default').invoices.find((i) => i.receivingWallet === WALLET_B), undefined);
  const tenantARec = reconcileTenant(store, 'tenant-a');
  assert.equal(tenantARec.invoices.find((i) => i.memoCode === 'SF-COLL01').status, 'PAID');
  assert.equal(tenantARec.invoices.find((i) => i.memoCode === 'SF-COLL01').receivedAmount, '4.0');
  const report = buildTenantReport(store, 'tenant-a');
  assert.equal(report.summary.totals.PAID, 1);
  assert.equal(report.summary.unmatchedPaymentCount, 1);
  assert.ok(!JSON.stringify(report).includes('op-dup-a'));
});

test('isolation: shared-wallet matching is scoped to invoices on the shared wallet and still fails closed on ambiguity', (t) => {
  const { store } = tempStore(t);
  store.addInvoice(makeInvoice({
    memoCode: 'SF-SHRA01', tenantId: 'tenant-a', receivingWallet: SHARED_WALLET, amount: '3.0',
  }));
  store.addInvoice(makeInvoice({
    memoCode: 'SF-SHRB01', tenantId: 'tenant-b', receivingWallet: SHARED_WALLET, amount: '3.0',
  }));
  store.addInvoice(makeInvoice({
    memoCode: 'SF-DUPL01', tenantId: 'tenant-a', receivingWallet: SHARED_WALLET, amount: '3.0',
  }));
  store.addInvoice(makeInvoice({
    memoCode: 'SF-DUPL01', tenantId: 'tenant-b', receivingWallet: SHARED_WALLET, amount: '3.0',
  }));
  store.addInvoice(makeInvoice({
    memoCode: 'SF-CROSS1', tenantId: 'tenant-a', receivingWallet: SHARED_WALLET, amount: '3.0',
  }));
  store.addInvoice(makeInvoice({
    memoCode: 'SF-CROSS1', tenantId: 'tenant-b', receivingWallet: WALLET_B, amount: '3.0',
  }));

  const forA = {
    txId: '6'.repeat(64), operationId: 'op-shra', from: PAYER, to: SHARED_WALLET,
    amount: '3.0', asset: XLM, memo: 'SF-SHRA01',
  };
  const unknown = {
    txId: '7'.repeat(64), operationId: 'op-unknown', from: PAYER, to: SHARED_WALLET,
    amount: '3.0', asset: XLM, memo: 'SF-UNKNOWN',
  };
  const tie = {
    txId: '8'.repeat(64), operationId: 'op-tie', from: PAYER, to: SHARED_WALLET,
    amount: '3.0', asset: XLM, memo: 'SF-DUPL01',
  };
  const crossWallet = {
    txId: '9'.repeat(64), operationId: 'op-cross', from: PAYER, to: SHARED_WALLET,
    amount: '3.0', asset: XLM, memo: 'SF-CROSS1',
  };
  for (const p of [forA, unknown, tie, crossWallet]) assert.equal(store.addPayment(p), true);

  assert.equal(store.paymentBelongsToTenant(forA, 'tenant-a'), true);
  assert.equal(store.paymentBelongsToTenant(forA, 'tenant-b'), false);
  assert.equal(store.paymentBelongsToTenant(unknown, 'tenant-a'), false);
  assert.equal(store.paymentBelongsToTenant(unknown, 'tenant-b'), false);
  assert.equal(store.paymentBelongsToTenant(tie, 'tenant-a'), false);
  assert.equal(store.paymentBelongsToTenant(tie, 'tenant-b'), false);
  assert.equal(store.paymentBelongsToTenant(crossWallet, 'tenant-a'), true);
  assert.equal(store.paymentBelongsToTenant(crossWallet, 'tenant-b'), false);
});

// ---------------------------------------------------------------------------
// 2. Reproduced bug: legacy default resolution without tenantId was visible
// and active for the default tenant, but undo returned 404.

test('resolution: legacy confirmed resolution without tenantId is default-visible and undoable, other tenant gets 404', (t) => {
  const { store } = tempStore(t);
  store.addInvoice(makeInvoice({
    memoCode: 'SF-LEG001', tenantId: 'default', receivingWallet: WALLET_A, amount: '5.0',
  }));
  const payment = addUnmatched(store, makePayment({
    txId: 'a'.repeat(64), operationId: 'op-legacy', to: WALLET_A,
    amount: '5.0', memo: 'SF-WRONG1',
  }));
  const legacyResolution = {
    id: 'legacy-resolution-1',
    paymentKey: paymentKey(payment),
    paymentKeys: [paymentKey(payment)],
    operationId: payment.operationId,
    pagingToken: null,
    txId: payment.txId,
    invoiceMemoCode: 'SF-LEG001',
    originalMemo: 'SF-WRONG1',
    from: payment.from,
    to: payment.to,
    amount: payment.amount,
    asset: payment.asset,
    ledgerCreatedAt: payment.ledgerCreatedAt,
    note: 'legacy record without tenantId',
    status: 'CONFIRMED',
    idempotencyKey: 'legacy-confirm-key',
    confirmedAt: '2026-12-24T02:00:00.000Z',
    reversedAt: null,
    reversal: null,
    attestation: { status: 'NOT_QUEUED' },
  };
  store.data.resolutions.push(legacyResolution);
  store.data.resolutionAudit.push({
    id: 'legacy-audit-1',
    resolutionId: legacyResolution.id,
    action: 'confirmed',
    at: '2026-12-24T02:00:00.000Z',
    paymentKey: paymentKey(payment),
    paymentKeys: [paymentKey(payment)],
    txId: payment.txId,
    invoiceMemoCode: 'SF-LEG001',
    originalMemo: 'SF-WRONG1',
    note: legacyResolution.note,
  });
  store.clearUnmatched(paymentKey(payment));
  store.save();

  assert.equal(store.listResolutions('default').length, 1);
  assert.equal(store.listResolutionAudit('default').length, 1);
  assert.equal(store.listResolutions('tenant-b').length, 0);
  const beforeUndo = reconcileTenant(store, 'default');
  assert.equal(beforeUndo.invoices.find((i) => i.memoCode === 'SF-LEG001').status, 'PAID');
  assert.equal(beforeUndo.invoices.find((i) => i.memoCode === 'SF-LEG001').manualResolutions.length, 1);
  assert.equal(tenantUnmatched(store, 'default').length, 0);
  assert.equal(tenantPayments(store, 'tenant-b').length, 0);

  assert.throws(() => undoResolution(store, {
    tenantId: 'tenant-b',
    resolutionId: legacyResolution.id,
    idempotencyKey: 'bad-tenant-undo',
  }), (err) => err.statusCode === 404);

  const undone = undoResolution(store, {
    tenantId: 'default',
    resolutionId: legacyResolution.id,
    idempotencyKey: 'legacy-undo-key',
  });
  assert.equal(undone.idempotentReplay, false);
  assert.equal(undone.resolution.status, 'REVERSED');
  assert.equal(undone.invoice.status, 'UNPAID');
  assert.equal(undone.invoice.receivedAmount, '0.0');
  const afterUndo = reconcileTenant(store, 'default');
  assert.equal(afterUndo.invoices.find((i) => i.memoCode === 'SF-LEG001').status, 'UNPAID');
  assert.equal(tenantUnmatched(store, 'default').length, 1);
  assert.deepEqual(store.listResolutionAudit('default').map((a) => a.action), ['confirmed', 'reversed']);
  assert.equal(store.listResolutionAudit('tenant-b').length, 0);
});

// ---------------------------------------------------------------------------
// 3. Replay/idempotency: duplicate Horizon scans, same-tx operations, duplicate
// resolution confirms and repeated attestation sync never double-credit.

test('replay: duplicate Horizon pages and same-tx operations credit once; scan cursor/dedup is stable', async (t) => {
  const { store } = tempStore(t);
  store.addInvoice(makeInvoice({
    memoCode: 'SF-SCAN01', tenantId: 'default', receivingWallet: WALLET_A, amount: '10.0',
  }));
  store.setCursor(WALLET_A, '0');

  const records = [
    {
      type: 'payment', id: 'op-scan-1', paging_token: '101', transaction_hash: 'b'.repeat(64),
      from: PAYER, to: WALLET_A, amount: '6.0000000', asset_type: 'native',
      created_at: '2026-12-24T01:00:00Z', transaction: { memo: 'SF-SCAN01' },
    },
    {
      type: 'payment', id: 'op-scan-2', paging_token: '102', transaction_hash: 'b'.repeat(64),
      from: PAYER, to: WALLET_A, amount: '4.0000000', asset_type: 'native',
      created_at: '2026-12-24T01:00:00Z', transaction: { memo: 'SF-SCAN01' },
    },
    {
      type: 'payment', id: 'op-scan-3', paging_token: '103', transaction_hash: 'c'.repeat(64),
      from: PAYER, to: WALLET_A, amount: '2.0000000', asset_type: 'native',
      created_at: '2026-12-24T01:01:00Z', transaction: { memo: 'SF-WRONG9' },
    },
  ];
  const originalFetch = global.fetch;
  let fetchCalls = 0;
  global.fetch = async () => {
    fetchCalls++;
    return jsonResponse({ _embedded: { records } });
  };
  try {
    const first = await scanWallets(store, {
      horizonUrl: 'https://h.invalid', wallets: [WALLET_A], logger: null,
    });
    assert.equal(first.errors.length, 0);
    assert.equal(first.checked, 3);
    assert.equal(first.applied, 2);
    assert.equal(first.unmatched, 1);
    assert.equal(first.duplicates, 0);
    let invoice = store.getInvoiceByMemo('SF-SCAN01');
    assert.equal(invoice.status, 'PAID');
    assert.equal(invoice.receivedAmount, '10.0');
    assert.equal(invoice.payments.length, 2);
    assert.equal(store.listPayments().length, 3);
    assert.equal(store.getCursor(WALLET_A), '103');
    assert.equal(tenantUnmatched(store, 'default').length, 1);

    // A replayed page (Horizon ignoring the cursor) is a no-op.
    const second = await scanWallets(store, {
      horizonUrl: 'https://h.invalid', wallets: [WALLET_A], logger: null,
    });
    assert.equal(second.errors.length, 0);
    assert.equal(second.applied, 0);
    assert.equal(second.unmatched, 0);
    assert.equal(second.duplicates, 3);
    invoice = store.getInvoiceByMemo('SF-SCAN01');
    assert.equal(invoice.status, 'PAID');
    assert.equal(invoice.receivedAmount, '10.0');
    assert.equal(invoice.payments.length, 2);
    assert.equal(store.listPayments().length, 3);
    assert.equal(store.getCursor(WALLET_A), '103');
    assert.equal(fetchCalls, 2);
  } finally {
    global.fetch = originalFetch;
  }
});

test('replay: idempotent resolution confirm/undo never double-credits and blocks reused keys', (t) => {
  const { store } = tempStore(t);
  store.addInvoice(makeInvoice({
    memoCode: 'SF-IDEM01', tenantId: 'default', receivingWallet: WALLET_A, amount: '3.0',
  }));
  const payment = addUnmatched(store, makePayment({
    txId: 'd'.repeat(64), operationId: 'op-idem', to: WALLET_A, amount: '3.0', memo: 'SF-TYPO01',
  }));
  const key = paymentKey(payment);
  const first = confirmResolution(store, {
    tenantId: 'default', paymentKey: key, invoiceMemoCode: 'SF-IDEM01',
    note: 'first', idempotencyKey: 'idem-confirm-1', contractId: CANONICAL_CONTRACT_ID,
  });
  assert.equal(first.created, true);
  const replay = confirmResolution(store, {
    tenantId: 'default', paymentKey: key, invoiceMemoCode: 'SF-IDEM01',
    note: 'ignored on replay', idempotencyKey: 'idem-confirm-1', contractId: CANONICAL_CONTRACT_ID,
  });
  assert.equal(replay.created, false);
  assert.equal(replay.idempotentReplay, true);
  assert.equal(replay.resolution.id, first.resolution.id);
  assert.equal(replay.resolution.note, 'first');
  assert.equal(store.getInvoiceByMemo('SF-IDEM01').payments.length, 1);
  assert.equal(reconcileTenant(store, 'default').invoices[0].receivedAmount, '3.0');

  assert.throws(() => confirmResolution(store, {
    tenantId: 'default', paymentKey: key, invoiceMemoCode: 'SF-OTHER1',
    idempotencyKey: 'idem-confirm-1',
  }), (err) => err.statusCode === 409);
  assert.throws(() => confirmResolution(store, {
    tenantId: 'default', paymentKey: key, invoiceMemoCode: 'SF-IDEM01',
    idempotencyKey: 'idem-confirm-2',
  }), (err) => err.statusCode === 404, 'already resolved payment must not be credited by a second key');

  undoResolution(store, {
    tenantId: 'default', resolutionId: first.resolution.id, idempotencyKey: 'idem-undo-1',
  });
  assert.equal(store.getInvoiceByMemo('SF-IDEM01').payments.length, 0);
  assert.equal(tenantUnmatched(store, 'default').length, 1);
  assert.throws(() => confirmResolution(store, {
    tenantId: 'default', paymentKey: key, invoiceMemoCode: 'SF-IDEM01',
    idempotencyKey: 'idem-confirm-1',
  }), (err) => err.statusCode === 409, 'reused key of a reversed resolution must stay rejected');

  const reconfirmed = confirmResolution(store, {
    tenantId: 'default', paymentKey: key, invoiceMemoCode: 'SF-IDEM01',
    note: 'second', idempotencyKey: 'idem-confirm-3', contractId: CANONICAL_CONTRACT_ID,
  });
  assert.equal(reconfirmed.created, true);
  assert.notEqual(reconfirmed.resolution.id, first.resolution.id);
  assert.equal(store.getInvoiceByMemo('SF-IDEM01').payments.length, 1);
  assert.equal(reconcileTenant(store, 'default').invoices[0].receivedAmount, '3.0');
  assert.equal(store.listResolutions('default').length, 2);
});

test('replay: repeated attestation sync and duplicate contract errors never double-write or double-credit', async (t) => {
  const { store } = tempStore(t);
  createInvoice(store, {
    customer: 'Attest Replay Co', amount: '5.00', asset: 'XLM',
    dueDate: '2027-01-15', receivingWallet: WALLET_A,
  }, { tenantId: 'default' });
  const invoice = store.listInvoices('default')[0];
  const payment = makePayment({
    txId: 'e'.repeat(64), operationId: 'op-att-1', to: WALLET_A,
    amount: '5.0', memo: invoice.memoCode,
  });
  applyReconciliation(store, reconcile([invoice], [payment]));

  const calls = [];
  const keypair = sdk.Keypair.random();
  const service = new AttestationService({
    store,
    contractId: CANONICAL_CONTRACT_ID,
    rpcUrl: 'https://rpc.invalid',
    horizonUrl: 'https://horizon.invalid',
    operatorSecret: keypair.secret(),
    logger: null,
    fetchImpl: makeHorizonFetch(store),
    createClient: async () => ({ fake: true }),
    invokeFn: async (client, method, args) => {
      calls.push(method);
      return { txHash: String(calls.length).padStart(64, 'a') };
    },
  });
  const first = await service.syncInvoice(store.getInvoiceByMemo(invoice.memoCode));
  assert.equal(first.registered, true);
  assert.equal(first.attested, 1);
  assert.equal(calls.filter((m) => m === 'register_invoice').length, 1);
  assert.equal(calls.filter((m) => m === 'record_payment').length, 1);
  const record = store.getAttestation(invoice.memoCode);
  assert.equal(Object.keys(record.payments).length, 1);
  assert.equal(record.payments['op-att-1'].status, 'ATTESTED');

  const second = await service.syncInvoice(store.getInvoiceByMemo(invoice.memoCode));
  assert.equal(second.attested, 0);
  assert.equal(second.skipped, 1);
  await service.processPending();
  assert.equal(calls.filter((m) => m === 'register_invoice').length, 1);
  assert.equal(calls.filter((m) => m === 'record_payment').length, 1);
  assert.equal(Object.keys(store.getAttestation(invoice.memoCode).payments).length, 1);
  assert.equal(reconcileTenant(store, 'default').invoices[0].receivedAmount, '5.0');

  // A crash after the on-chain write is recovered via DuplicatePayment (#3).
  const store2 = new Store(path.join(path.dirname(store.filePath), 'store2.json'));
  const inv2 = makeInvoice({ memoCode: 'SF-DUPE01', receivingWallet: WALLET_B, amount: '2.0' });
  store2.addInvoice(inv2);
  const p2 = makePayment({
    txId: 'f'.repeat(64), operationId: 'op-dupe-1', to: WALLET_B, amount: '2.0', memo: 'SF-DUPE01',
  });
  applyReconciliation(store2, reconcile([inv2], [p2]));
  const errorCalls = [];
  const service2 = new AttestationService({
    store: store2,
    contractId: CANONICAL_CONTRACT_ID,
    rpcUrl: 'https://rpc.invalid',
    horizonUrl: 'https://horizon.invalid',
    operatorSecret: sdk.Keypair.random().secret(),
    logger: null,
    fetchImpl: makeHorizonFetch(store2),
    createClient: async () => ({ fake: true }),
    invokeFn: async (client, method) => {
      errorCalls.push(method);
      if (method === 'record_payment') {
        throw new Error('HostError: Error(Contract, #3) DuplicatePayment');
      }
      return { txHash: '1'.padStart(64, 'b') };
    },
  });
  const recovered = await service2.syncInvoice(store2.getInvoiceByMemo('SF-DUPE01'));
  assert.equal(recovered.registered, true);
  assert.equal(recovered.attested, 1);
  const entry = store2.getAttestation('SF-DUPE01').payments['op-dupe-1'];
  assert.equal(entry.status, 'ATTESTED');
  assert.equal(entry.alreadyOnChain, true);
  assert.equal(errorCalls.filter((m) => m === 'record_payment').length, 1);
});

// ---------------------------------------------------------------------------
// 4. Report/CSV/HTML/dashboard/buyer agreement across statuses + escaping and
// private-token non-leakage.

test('agreement: report, CSV, HTML, dashboard and buyer agree for all statuses and escape hostile fields without leaking private tokens', (t) => {
  const { store } = tempStore(t);
  const secretToken = 'priv-adv-leak-token-0123456789';
  const hostileCustomer = '=HYPERLINK("http://evil.invalid","x") <img src=x onerror=alert(1)>';
  store.addInvoice(makeInvoice({
    memoCode: 'SF-NORM01', customer: 'Normal Co', amount: '10.0', privateToken: secretToken,
  }));
  store.addInvoice(makeInvoice({
    memoCode: 'SF-PART01', customer: 'Partial Co', amount: '10.0', privateToken: secretToken,
  }));
  store.addInvoice(makeInvoice({
    memoCode: 'SF-OVER01', customer: 'Over Co', amount: '5.0', privateToken: secretToken,
  }));
  store.addInvoice(makeInvoice({
    memoCode: 'SF-TOL001', customer: 'Tolerance Co', amount: '5.0',
    feeTolerance: '0.01', privateToken: secretToken,
  }));
  store.addInvoice(makeInvoice({
    memoCode: 'SF-MANU01', customer: hostileCustomer, amount: '3.0', privateToken: secretToken,
  }));

  const payments = [
    makePayment({ txId: '1'.repeat(64), operationId: 'op-norm', amount: '10.0', memo: 'SF-NORM01' }),
    makePayment({ txId: '2'.repeat(64), operationId: 'op-part-1', amount: '4.0', memo: 'SF-PART01' }),
    makePayment({ txId: '2'.repeat(64), operationId: 'op-part-2', amount: '3.0', memo: 'SF-PART01' }),
    makePayment({ txId: '3'.repeat(64), operationId: 'op-over', amount: '6.0', memo: 'SF-OVER01' }),
    makePayment({ txId: '4'.repeat(64), operationId: 'op-tol', amount: '4.999', memo: 'SF-TOL001' }),
  ];
  applyReconciliation(store, reconcile(store.listInvoices('default'), payments));
  const manualPayment = addUnmatched(store, makePayment({
    txId: '5'.repeat(64), operationId: 'op-manual', amount: '3.0', memo: 'SF-WRONG1',
  }));
  const evilNote = '=cmd|"/C calc"!A1, "quoted"\nline <script>alert(1)</script>';
  confirmResolution(store, {
    tenantId: 'default',
    paymentKey: paymentKey(manualPayment),
    invoiceMemoCode: 'SF-MANU01',
    note: evilNote,
    idempotencyKey: 'agree-adv-1',
    contractId: CANONICAL_CONTRACT_ID,
  });

  const attestation = new AttestationService({
    store, contractId: CANONICAL_CONTRACT_ID, rpcUrl: 'https://rpc.invalid',
    operatorSecret: '', logger: null,
  });
  const views = createViews({
    attestation,
    config: { USDC_ISSUER, SETTLEMENT_CONTRACT_ID: CANONICAL_CONTRACT_ID },
    store,
  });
  const report = buildTenantReport(store, 'default');
  const csv = buildCsv(reconcileTenant(store, 'default').invoices);
  const html = buildHtml(report);
  const rows = Object.fromEntries(report.invoices.map((i) => [i.memoCode, i]));
  assert.equal(rows['SF-NORM01'].status, 'PAID');
  assert.equal(rows['SF-NORM01'].receivedAmount, '10.0');
  assert.equal(rows['SF-PART01'].status, 'PARTIAL');
  assert.equal(rows['SF-PART01'].receivedAmount, '7.0');
  assert.equal(rows['SF-PART01'].shortfallAmount, '3.0');
  assert.equal(rows['SF-PART01'].paymentCount, 2);
  assert.equal(rows['SF-OVER01'].status, 'OVERPAID');
  assert.equal(rows['SF-OVER01'].receivedAmount, '6.0');
  assert.equal(rows['SF-TOL001'].status, 'PAID');
  assert.equal(rows['SF-TOL001'].contractStatus, 'PARTIAL');
  assert.equal(rows['SF-TOL001'].toleranceApplied, true);
  assert.equal(rows['SF-TOL001'].shortfallAmount, '0.001');
  assert.equal(rows['SF-MANU01'].status, 'PAID');
  assert.equal(rows['SF-MANU01'].resolvedManually, true);
  assert.equal(rows['SF-MANU01'].manualResolutions[0].originalMemo, 'SF-WRONG1');

  assert.match(csv, /SF-NORM01,.*,PAID,10\.0,1,/);
  assert.match(csv, /SF-PART01,.*,PARTIAL,7\.0,2,/);
  assert.match(csv, /SF-OVER01,.*,OVERPAID,6\.0,1,/);
  assert.match(csv, /SF-TOL001,.*,PAID,4\.999,1,/);
  assert.ok(csv.includes(`SF-MANU01,"'=HYPERLINK(""http://evil.invalid"",""x"") <img src=x onerror=alert(1)>"`));
  assert.ok(csv.includes(`"'=cmd|""/C calc""!A1, ""quoted""\nline <script>alert(1)</script>"`));
  assert.ok(html.includes('SF-PART01'));
  assert.ok(html.includes('shortfall 3.0 XLM'));
  assert.ok(html.includes('shortfall 0.001 XLM within 0.01 fee tolerance; on-chain contract status: PARTIAL'));
  assert.ok(html.includes('resolved manually'));
  assert.ok(!html.includes('<img src=x onerror=alert(1)>'));
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(!html.includes('<script>alert(1)</script>'));

  for (const inv of store.listInvoices('default')) {
    const raw = reconcileTenant(store, 'default').invoices.find((i) => i.memoCode === inv.memoCode);
    const dash = views.invoiceView(store.getInvoiceByMemo(inv.memoCode));
    const buyer = views.buyerPayView(store.getInvoiceByMemo(inv.memoCode));
    const reportRow = rows[inv.memoCode];
    assert.equal(dash.status, reportRow.status);
    assert.equal(buyer.status, reportRow.status);
    assert.equal(raw.status, reportRow.status);
    assert.equal(buyer.receivedAmount, reportRow.receivedAmount);
    assert.equal(dash.receivedAmount, reportRow.receivedAmount);
    assert.equal(buyer.verifyUrl, null);
    assert.equal(buyer.privateToken, undefined);
    assert.equal(buyer.payments, undefined);
    assert.equal(buyer.manualResolutions, undefined);
    assert.ok(!JSON.stringify(buyer).includes(secretToken));
  }
  const reportJson = JSON.stringify(buildTenantReport(store, 'default'));
  assert.ok(!reportJson.includes(secretToken));
  assert.ok(!csv.includes(secretToken));
  assert.ok(!html.includes(secretToken));
  const manualBuyer = views.buyerPayView(store.getInvoiceByMemo('SF-MANU01'));
  assert.ok(!JSON.stringify(manualBuyer).includes('SF-WRONG1'));
  assert.ok(!JSON.stringify(manualBuyer).includes(evilNote));
});

// ---------------------------------------------------------------------------
// 5. Seed attestation proof honesty, verify URL gating, due dates and ranking.

test('seed: due dates, SF-NOPE98 ranking and SF-KTBXNV real Verify URL on dashboard and buyer views', (t) => {
  const { store } = tempStore(t);
  assert.equal(seedIfEmpty(store, SEED_PATH).seeded, true);
  const invoices = store.listInvoices('default');
  assert.equal(invoices.length, 10);
  for (const inv of invoices) {
    if (inv.memoCode === 'SF-KTBXNV') assert.equal(inv.dueDate, '2026-12-31');
    else assert.equal(inv.dueDate, '2027-01-31', inv.memoCode);
  }

  const unmatched = tenantUnmatched(store, 'default');
  assert.equal(unmatched.length, 2);
  const demo = unmatched.find((p) => p.txId === REAL_DEMO_TX);
  assert.ok(demo);
  const { buildSuggestionsForPayment } = require('../server/resolutions');
  const suggestions = buildSuggestionsForPayment(demo, reconcileTenant(store, 'default').invoices);
  assert.equal(suggestions.suggestions[0].invoiceMemoCode, 'SF-NOPE98');
  assert.equal(suggestions.suggestions[0].score, 135);
  assert.equal(suggestions.suggestions[1].invoiceMemoCode, 'SF-E3TN9S');
  assert.equal(suggestions.suggestions[1].score, 55);
  assert.equal(suggestions.ambiguous, false);
  assert.equal(suggestions.suggestions[0].projectedStatus, 'PAID');

  const attestation = new AttestationService({
    store, contractId: CANONICAL_CONTRACT_ID, rpcUrl: 'https://rpc.invalid',
    operatorSecret: '', logger: null,
  });
  const views = createViews({
    attestation,
    config: { USDC_ISSUER, SETTLEMENT_CONTRACT_ID: CANONICAL_CONTRACT_ID },
    store,
  });
  const seededInvoice = store.getInvoiceByMemo('SF-KTBXNV');
  const seededPayment = seededInvoice.payments.find((p) => p.txId === SEEDED_PAYMENT_TX);
  assert.ok(seededPayment);
  assert.equal(seededPayment.operationId ?? seededPayment.txId, SEEDED_PAYMENT_TX);
  assert.equal(store.getAttestation('SF-KTBXNV').payments[SEEDED_PAYMENT_TX].status, 'ATTESTED');
  const dash = views.invoiceView(seededInvoice);
  const buyer = views.buyerPayView(seededInvoice);
  const expected = `https://stellar.expert/explorer/testnet/tx/${SEED_RECORD_PAYMENT_TX}`;
  assert.equal(dash.verifyUrl, expected);
  assert.equal(dash.attestation.status, 'REGISTERED');
  assert.equal(dash.attestation.registerTxHash, SEED_REGISTER_TX);
  assert.equal(dash.attestation.payments.attested, 1);
  assert.equal(buyer.verifyUrl, expected);
  assert.equal(buyer.privateToken, undefined);
  assert.equal(views.invoiceView(store.getInvoiceByMemo('SF-NOPE98')).verifyUrl, null);
  assert.equal(views.buyerPayView(store.getInvoiceByMemo('SF-NOPE98')).verifyUrl, null);

  // Verify links are never invented for pending/failed/forged/missing states.
  assert.equal(buildVerifyUrl({ contractId: CANONICAL_CONTRACT_ID, attestation: null }), null);
  assert.equal(buildVerifyUrl({
    contractId: CANONICAL_CONTRACT_ID,
    attestation: { status: 'PENDING', contractId: CANONICAL_CONTRACT_ID, payments: {} },
  }), null);
  assert.equal(buildVerifyUrl({
    contractId: CANONICAL_CONTRACT_ID,
    attestation: { status: 'FAILED', contractId: CANONICAL_CONTRACT_ID, lastError: 'x', payments: {} },
  }), null);
  assert.equal(buildVerifyUrl({
    contractId: CANONICAL_CONTRACT_ID,
    attestation: { status: 'CONFIRMED', contractId: CANONICAL_CONTRACT_ID, payments: {} },
  }), null);
  assert.equal(buildVerifyUrl({
    contractId: undefined,
    attestation: { status: 'REGISTERED', contractId: 'CINVALID', registerTxHash: 'bad', payments: {} },
  }), null);
  assert.equal(buildVerifyUrl({
    contractId: CANONICAL_CONTRACT_ID,
    attestation: {
      status: 'ATTESTED', contractId: CANONICAL_CONTRACT_ID, registerTxHash: null,
      payments: { op: { status: 'ATTESTED', attestTxHash: 'ab'.repeat(32) } },
    },
  }), `https://stellar.expert/explorer/testnet/tx/${'ab'.repeat(32)}`);

  // Reset restores the seeded proof and does not invent a new hash.
  store.setAttestation('SF-KTBXNV', {
    contractId: CANONICAL_CONTRACT_ID, network: 'TESTNET', status: 'FAILED',
    attempts: 2, lastError: 'tampered', registerTxHash: null, payments: {},
  });
  assert.equal(resetDemo(store, SEED_PATH).seeded, true);
  const resetInvoice = store.getInvoiceByMemo('SF-KTBXNV');
  assert.equal(views.invoiceView(resetInvoice).verifyUrl, expected);
  assert.equal(store.getAttestation('SF-KTBXNV').registerTxHash, SEED_REGISTER_TX);
});

// ---------------------------------------------------------------------------
// 6. JSON restart + mocked Postgres persistence without duplication.

test('persistence: invoices, resolutions, cursors and attestations survive JSON restart and mocked Postgres without duplication', async (t) => {
  const pool = memoryPgPool();
  const { store, file } = tempStore(t, 'sf-adv-pg1-');
  store.attachRemote(new PostgresSnapshotStore({ pool }));
  store.addInvoice(makeInvoice({
    memoCode: 'SF-PST001', tenantId: 'default', receivingWallet: WALLET_A, amount: '4.0',
    privateToken: 'persist-private-token',
  }));
  store.addInvoice(makeInvoice({
    memoCode: 'SF-PST002', tenantId: 'tenant-b', receivingWallet: WALLET_B, amount: '6.0',
  }));
  store.addWallet(WALLET_C, 'tenant-b');
  store.setCursor(WALLET_A, 'cursor-a-100');
  store.setCursor(WALLET_C, 'cursor-c-200');
  const payment = addUnmatched(store, makePayment({
    txId: '9'.repeat(64), operationId: 'op-pst-1', to: WALLET_A, amount: '4.0', memo: 'SF-BAD001',
  }));
  const confirmed = confirmResolution(store, {
    tenantId: 'default',
    paymentKey: paymentKey(payment),
    invoiceMemoCode: 'SF-PST001',
    note: 'persists across reload',
    idempotencyKey: 'pst-confirm-1',
    contractId: CANONICAL_CONTRACT_ID,
  });
  store.setAttestation('SF-PST001', {
    contractId: CANONICAL_CONTRACT_ID,
    network: 'TESTNET',
    status: 'REGISTERED',
    attempts: 1,
    registerTxHash: 'cd'.repeat(32),
    payments: { 'op:op-pst-1': { status: 'ATTESTED', attestTxHash: 'ef'.repeat(32) } },
  });
  await store.flush();

  const jsonReload = new Store(file);
  assert.equal(jsonReload.listInvoices('default').length, 1);
  assert.equal(jsonReload.listInvoices('tenant-b').length, 1);
  assert.equal(jsonReload.listResolutions('default').length, 1);
  assert.equal(jsonReload.listResolutionAudit('default').length, 1);
  assert.equal(jsonReload.getCursor(WALLET_A), 'cursor-a-100');
  assert.equal(jsonReload.getCursor(WALLET_C), 'cursor-c-200');
  assert.equal(jsonReload.getAttestation('SF-PST001').registerTxHash, 'cd'.repeat(32));
  assert.equal(reconcileTenant(jsonReload, 'default').invoices[0].status, 'PAID');

  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-adv-pg2-'));
  const dir3 = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-adv-pg3-'));
  t.after(() => {
    fs.rmSync(dir2, { recursive: true, force: true });
    fs.rmSync(dir3, { recursive: true, force: true });
  });
  const adapter2 = new PostgresSnapshotStore({ pool });
  const snap2 = await adapter2.load();
  assert.ok(snap2);
  assert.equal(snap2.resolutions.length, 1);
  assert.equal(snap2.payments.length, 1);
  const rehydrated = new Store(path.join(dir2, 'store.json'));
  assert.equal(rehydrated.hydrate(snap2), true);
  assert.equal(rehydrated.listInvoices().length, 2);
  assert.equal(rehydrated.getResolution(confirmed.resolution.id).status, 'CONFIRMED');
  assert.equal(rehydrated.getCursor(WALLET_A), 'cursor-a-100');
  assert.equal(rehydrated.getCursor(WALLET_C), 'cursor-c-200');
  assert.equal(rehydrated.getAttestation('SF-PST001').payments['op:op-pst-1'].status, 'ATTESTED');
  assert.equal(rehydrated.listPayments().length, 1);
  assert.equal(tenantPayments(rehydrated, 'default').length, 1);
  assert.equal(tenantPayments(rehydrated, 'tenant-b').length, 0);
  assert.equal(rehydrated.listResolutions('tenant-b').length, 0);

  // Re-saving the hydrated snapshot must not duplicate records.
  rehydrated.attachRemote(adapter2);
  rehydrated.save();
  await rehydrated.flush();
  const rehydrated2 = new Store(path.join(dir3, 'store.json'));
  assert.equal(rehydrated2.hydrate(await new PostgresSnapshotStore({ pool }).load()), true);
  assert.equal(rehydrated2.listInvoices().length, 2);
  assert.equal(rehydrated2.listResolutions().length, 1);
  assert.equal(rehydrated2.listResolutionAudit().length, 1);
  assert.equal(rehydrated2.listPayments().length, 1);
  assert.equal(rehydrated2.getAttestation('SF-PST001').registerTxHash, 'cd'.repeat(32));
});

// ---------------------------------------------------------------------------
// 7. Malformed input and resolution validation.

test('input: malformed invoices, dates, wallets, assets and resolution payloads are rejected without mutation', (t) => {
  const { store } = tempStore(t);
  const valid = {
    customer: 'Valid Co',
    amount: '10.00',
    asset: 'XLM',
    dueDate: '2028-02-29',
    receivingWallet: WALLET_A,
  };
  const invalidInputs = [
    [null, /JSON object/],
    [[], /JSON object/],
    [{ ...valid, customer: '   ' }, /customer is required/],
    [{ ...valid, amount: '0' }, /greater than 0/],
    [{ ...valid, amount: '-1' }, /positive decimal|greater than 0/],
    [{ ...valid, amount: '1.12345678' }, /positive decimal/],
    [{ ...valid, amount: 'abc' }, /positive decimal/],
    [{ ...valid, feeTolerance: '10' }, /less than amount/],
    [{ ...valid, feeTolerance: '-0.01' }, /feeTolerance/],
    [{ ...valid, dueDate: '2027-02-29' }, /dueDate/],
    [{ ...valid, dueDate: '2027-04-31' }, /dueDate/],
    [{ ...valid, dueDate: '2027-13-01' }, /dueDate/],
    [{ ...valid, dueDate: '2027-00-10' }, /dueDate/],
    [{ ...valid, dueDate: '2027-01-00' }, /dueDate/],
    [{ ...valid, dueDate: '2027-1-1' }, /dueDate/],
    [{ ...valid, receivingWallet: 'GABC' }, /receivingWallet/],
    [{ ...valid, receivingWallet: WALLET_A.toLowerCase() }, /receivingWallet/],
    [{ ...valid, asset: 'EURC' }, /unsupported asset/],
  ];
  for (const [input, pattern] of invalidInputs) {
    assert.throws(
      () => createInvoice(store, input, { usdcIssuer: USDC_ISSUER, tenantId: 'default' }),
      (err) => err.statusCode === 400 && pattern.test(err.message),
      JSON.stringify(input)
    );
  }
  assert.throws(
    () => createInvoice(store, { ...valid, asset: 'USDC' }, { usdcIssuer: 'GINVALID', tenantId: 'default' }),
    (err) => err.statusCode === 400 && /USDC issuer/.test(err.message)
  );
  assert.equal(store.listInvoices().length, 0);
  assert.deepEqual(store.listWallets(), []);

  // Valid leap-day invoice works and is stored with normalized values.
  const created = createInvoice(store, {
    ...valid, asset: 'usdc', amount: '10.00', customer: '  Leap Co  ',
  }, { usdcIssuer: USDC_ISSUER, tenantId: 'default' });
  assert.equal(created.dueDate, '2028-02-29');
  assert.equal(created.amount, '10.0');
  assert.deepEqual(created.asset, USDC);
  assert.equal(created.customer, 'Leap Co');
  assert.equal(created.tenantId, 'default');
  assert.equal(created.privateToken.length, 48);

  // Resolution payload validation does not mutate state.
  const wrongMemoPayment = addUnmatched(store, makePayment({
    txId: '6'.repeat(64), operationId: 'op-bad-res', to: WALLET_A,
    amount: '10.0', asset: USDC, memo: 'SF-TYPO99',
  }));
  const key = paymentKey(wrongMemoPayment);
  const badResolutionInputs = [
    [{ tenantId: 'default', paymentKey: key, invoiceMemoCode: created.memoCode }, 400],
    [{ tenantId: 'default', paymentKey: key, invoiceMemoCode: created.memoCode, idempotencyKey: '   ' }, 400],
    [{ tenantId: 'default', paymentKey: key, invoiceMemoCode: created.memoCode, idempotencyKey: 'k'.repeat(201) }, 400],
    [{ tenantId: 'default', paymentKey: key, invoiceMemoCode: created.memoCode, idempotencyKey: 'ok', note: 7 }, 400],
    [{ tenantId: 'default', paymentKey: key, invoiceMemoCode: created.memoCode, idempotencyKey: 'ok', note: 'n'.repeat(501) }, 400],
    [{ tenantId: 'default', paymentKey: key, invoiceMemoCode: '  ', idempotencyKey: 'ok' }, 400],
    [{ tenantId: 'default', paymentKey: key, invoiceMemoCode: 'SF-NOPE99', idempotencyKey: 'ok' }, 404],
  ];
  for (const [input, status] of badResolutionInputs) {
    assert.throws(() => confirmResolution(store, input), (err) => err.statusCode === status, JSON.stringify(input));
  }
  assert.equal(store.listResolutions().length, 0);
  assert.equal(store.listResolutionAudit().length, 0);
  assert.equal(reconcileTenant(store, 'default').invoices[0].status, 'UNPAID');

  // Wrong asset and cancelled/paid invoice guards.
  const wrongAssetPayment = addUnmatched(store, makePayment({
    txId: '7'.repeat(64), operationId: 'op-wrong-asset', to: WALLET_A,
    amount: '10.0', asset: XLM, memo: 'SF-TYPO98',
  }));
  assert.throws(() => confirmResolution(store, {
    tenantId: 'default', paymentKey: paymentKey(wrongAssetPayment),
    invoiceMemoCode: created.memoCode, idempotencyKey: 'wrong-asset',
  }), (err) => err.statusCode === 400);

  created.cancelled = true;
  store.save();
  assert.throws(() => confirmResolution(store, {
    tenantId: 'default', paymentKey: key,
    invoiceMemoCode: created.memoCode, idempotencyKey: 'cancelled',
  }), (err) => err.statusCode === 409);
});
