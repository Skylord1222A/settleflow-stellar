'use strict';
// Operation-level payment identity: a Stellar transaction can carry multiple
// payment operations. Dedup on operation id / paging token, not tx hash alone,
// while legacy records without operation identity still fall back to txId.

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const { reconcile, applyReconciliation } = require('../server/engine');
const { normalizeHorizonPayment } = require('../server/horizon');
const { Store } = require('../server/store');
const {
  operationKeys, hasOperationIdentity, paymentKeys, paymentKey, paymentsConflict,
} = require('../server/payment-identity');

const USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const USDC = { code: 'USDC', issuer: USDC_ISSUER };
const WALLET_A = 'GAKDEMUODSWEDDC65BH3EGAEAU6X6V6CGYS36VWOIY6FIQFEB4U5XCQK';

function invoice(overrides = {}) {
  return {
    id: 'inv-1',
    memoCode: 'SF-ABC234',
    customer: 'Acme Corp',
    amount: '150',
    asset: USDC,
    dueDate: '2026-12-31',
    receivingWallet: WALLET_A,
    createdAt: '2026-12-01T00:00:00.000Z',
    payments: [],
    receivedAmount: '0',
    status: 'UNPAID',
    ...overrides,
  };
}

function payment(overrides = {}) {
  return {
    txId: 'tx-multi-op',
    from: 'GPAYER',
    to: WALLET_A,
    amount: '100',
    asset: USDC,
    memo: 'SF-ABC234',
    ledgerCreatedAt: '2026-12-05T12:00:00Z',
    ...overrides,
  };
}

test('payment identity: operation id and paging token are aliases, txId is legacy fallback', () => {
  const both = payment({ operationId: '123', pagingToken: '456' });
  assert.deepEqual(operationKeys(both), ['op:123', 'op:456']);
  assert.equal(hasOperationIdentity(both), true);
  assert.deepEqual(paymentKeys(both), ['op:123', 'op:456']);
  assert.equal(paymentKey(both), 'op:123');

  const pagingOnly = payment({ txId: 'tx-a', pagingToken: '456' });
  assert.deepEqual(operationKeys(pagingOnly), ['op:456']);
  assert.equal(paymentsConflict(both, pagingOnly), true);

  const legacy = payment({ txId: 'tx-legacy' });
  assert.equal(hasOperationIdentity(legacy), false);
  assert.deepEqual(paymentKeys(legacy), ['tx-legacy']);
  assert.equal(paymentKey(legacy), 'tx-legacy');
  assert.equal(paymentsConflict(legacy, payment({ txId: 'tx-legacy' })), true);
});

test('horizon normalize: captures operation id when present, keeps paging token', () => {
  const base = {
    type: 'payment',
    from: 'GPAYER',
    to: WALLET_A,
    amount: '10.0000000',
    asset_type: 'native',
    transaction_hash: 'tx-h',
    created_at: '2026-12-05T12:00:00Z',
    paging_token: '999',
    transaction: { memo: 'SF-ABC234' },
  };
  const withId = normalizeHorizonPayment({ ...base, id: '888' }, WALLET_A);
  assert.equal(withId.operationId, '888');
  assert.equal(withId.pagingToken, '999');
  assert.equal(withId.txId, 'tx-h');

  const noId = normalizeHorizonPayment(base, WALLET_A);
  assert.equal('operationId' in noId, false);
  assert.equal(noId.pagingToken, '999');
});

test('reconcile: two payment operations in one tx both apply; replay is ignored', () => {
  const inv = invoice();
  const first = payment({ amount: '100', operationId: '101', pagingToken: '1001' });
  const second = payment({ amount: '50', operationId: '102', pagingToken: '1002' });

  const out = reconcile([inv], [first, second]);
  assert.equal(out.applied.length, 2);
  assert.equal(out.unmatched.length, 0);
  assert.equal(out.duplicates.length, 0);
  assert.equal(out.invoices[0].status, 'PAID');
  assert.equal(out.invoices[0].receivedAmount, '150.0');
  assert.equal(out.invoices[0].payments.length, 2);
  assert.equal(out.invoices[0].payments[0].operationId, '101');
  assert.equal(out.invoices[0].payments[0].pagingToken, '1001');
  assert.equal(out.invoices[0].payments[1].operationId, '102');

  // Replayed page: same operation seen again under either alias is a duplicate.
  const replay = reconcile(out.invoices, [
    first,
    { ...second, operationId: undefined },
    { ...first, operationId: '101', pagingToken: '2001' },
  ]);
  assert.equal(replay.applied.length, 0);
  assert.equal(replay.duplicates.length, 3);
  assert.equal(replay.invoices[0].receivedAmount, '150.0');
  assert.equal(replay.invoices[0].payments.length, 2);
  assert.equal(replay.invoices[0].status, 'PAID');
});

test('reconcile: legacy identity-less payments sharing a txId still dedup', () => {
  const out = reconcile([invoice()], [payment({ amount: '100' }), payment({ amount: '100' })]);
  assert.equal(out.applied.length, 1);
  assert.equal(out.duplicates.length, 1);
  assert.equal(out.invoices[0].receivedAmount, '100.0');
  assert.equal(out.invoices[0].status, 'PARTIAL');
});

test('store: allows two operations in one tx, rejects same-op replay, keeps legacy tx fallback', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'settleflow-dedup-add-'));
  try {
    const store = new Store(path.join(tmp, 'store.json'));
    const a = payment({ operationId: '101', pagingToken: '1001', amount: '100' });
    const b = payment({ operationId: '102', pagingToken: '1002', amount: '50', memo: 'SF-WRONG9' });
    assert.equal(store.addPayment(a), true);
    assert.equal(store.addPayment(b), true);
    assert.equal(store.addPayment({ ...b, operationId: undefined }), false);
    assert.equal(store.listPayments().length, 2);

    assert.equal(store.addPayment(payment({ txId: 'tx-old' })), true);
    assert.equal(store.addPayment(payment({ txId: 'tx-old' })), false);
    assert.equal(store.addPayment({ txId: 'tx-old', operationId: '900' }), false);
    assert.equal(store.listPayments().length, 3);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('applyReconciliation: unmatched op markers resolve to txId for legacy readers', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'settleflow-dedup-store-'));
  try {
    const store = new Store(path.join(tmp, 'store.json'));
    const inv = invoice({ amount: '50' });
    const matched = payment({ amount: '50', operationId: '101', pagingToken: '1001' });
    const unmatchedA = payment({ amount: '5', memo: 'SF-WRONG9', operationId: '102', pagingToken: '1002' });
    const unmatchedB = payment({ amount: '6', memo: 'SF-WRONG9', operationId: '103', pagingToken: '1003' });

    applyReconciliation(store, reconcile([inv], [matched, unmatchedA, unmatchedB]));
    assert.equal(store.listPayments().length, 3);
    assert.deepEqual(store.listUnmatchedMarkers(), ['op:102', 'op:103']);
    assert.deepEqual(store.listUnmatchedTxIds(), ['tx-multi-op']);

    // A second op in the same tx still creates exactly one txId entry.
    applyReconciliation(store, reconcile(store.listInvoices(), [
      payment({ amount: '7', memo: 'SF-WRONG9', operationId: '104', pagingToken: '1004' }),
    ]));
    assert.deepEqual(store.listUnmatchedTxIds(), ['tx-multi-op']);
    assert.equal(store.listPayments().length, 4);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
