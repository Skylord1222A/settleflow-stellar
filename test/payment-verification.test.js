'use strict';
// Independent Horizon payment verification before Soroban attestation.
// Offline: Horizon responses and Soroban calls are mocked; no network/secrets.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sdk = require('@stellar/stellar-sdk');
const { Store } = require('../server/store');
const { reconcile, applyReconciliation } = require('../server/engine');
const { AttestationService } = require('../server/attestation');
const {
  CCTP, OFFSET, buildHookData, contractStrkeyToBytes32,
} = require('../server/crosschain');

const CONTRACT_ID = 'CBKYCYPWWD73MBXB5ZD3UEUKTDV45JSB6SA5UTJUMPW546YWXL6E2HLT';
const USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const OTHER_ISSUER = 'GBGZID6BWPKMW2S46JSAJAL5IIF5TFOO5O7EGRLZ33C6U3GTER5RJRZH';
const USDC = { code: 'USDC', issuer: USDC_ISSUER };
const XLM = { code: 'XLM' };
const WALLET_A = 'GAKDEMUODSWEDDC65BH3EGAEAU6X6V6CGYS36VWOIY6FIQFEB4U5XCQK';
const WALLET_B = 'GBGZID6BWPKMW2S46JSAJAL5IIF5TFOO5O7EGRLZ33C6U3GTER5RJRZH';
const TX_A = 'a'.repeat(64);
const FIXED_NOW = '2026-12-29T12:00:00.000Z';

function tempStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-verify-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return new Store(path.join(dir, 'store.json'));
}

function makeInvoice(overrides = {}) {
  return {
    id: 'inv-1',
    memoCode: 'SF-ABC234',
    customer: 'Verify Co',
    amount: '5.00',
    asset: USDC,
    dueDate: '2027-01-15',
    receivingWallet: WALLET_A,
    createdAt: '2026-12-23T00:00:00.000Z',
    payments: [],
    receivedAmount: '0.0',
    status: 'UNPAID',
    ...overrides,
  };
}

function makePayment(overrides = {}) {
  return {
    txId: TX_A,
    operationId: '400',
    pagingToken: '500',
    from: WALLET_B,
    to: WALLET_A,
    amount: '5.00',
    asset: USDC,
    memo: 'SF-ABC234',
    ledgerCreatedAt: '2026-12-23T00:00:00Z',
    ...overrides,
  };
}

function horizonPaymentOp(overrides = {}) {
  const asset = overrides.asset !== undefined ? overrides.asset : USDC;
  const assetFields = asset && asset.code !== 'XLM'
    ? {
      asset_type: asset.code.length <= 4 ? 'credit_alphanum4' : 'credit_alphanum12',
      asset_code: asset.code,
      asset_issuer: asset.issuer,
    }
    : { asset_type: 'native' };
  const { asset: _asset, ...rest } = overrides;
  return {
    id: '400',
    paging_token: '500',
    transaction_hash: TX_A,
    transaction_successful: true,
    type: 'payment',
    from: WALLET_B,
    to: WALLET_A,
    amount: '5.0000000',
    ...assetFields,
    ...rest,
  };
}

function horizonTx(overrides = {}) {
  return {
    hash: TX_A,
    successful: true,
    ledger: 5150,
    memo_type: 'text',
    memo: 'SF-ABC234',
    operation_count: 1,
    ...overrides,
  };
}

function fakeHorizon(entries) {
  const calls = [];
  const fetchImpl = async (input) => {
    const url = new URL(String(input));
    calls.push(`${url.pathname}${url.search}`);
    const opsMatch = /\/transactions\/([^/]+)\/operations$/.exec(url.pathname);
    const txMatch = /\/transactions\/([^/]+)$/.exec(url.pathname);
    const hash = decodeURIComponent((opsMatch || txMatch || [])[1] || '').toLowerCase();
    const entry = entries[hash] || entries[hash.toLowerCase()];
    if (!entry) {
      return { ok: false, status: 404, text: async () => 'transaction not found' };
    }
    if (opsMatch) {
      return { ok: true, status: 200, json: async () => ({ _embedded: { records: entry.ops || [] } }) };
    }
    return { ok: true, status: 200, json: async () => entry.tx };
  };
  return { fetchImpl, calls };
}

function makeService(store, fetchImpl) {
  const calls = [];
  const keypair = sdk.Keypair.random();
  const service = new AttestationService({
    store,
    contractId: CONTRACT_ID,
    rpcUrl: 'https://rpc.invalid',
    horizonUrl: 'https://horizon.invalid',
    operatorSecret: keypair.secret(),
    logger: null,
    fetchImpl,
    createClient: async () => ({ fake: true }),
    invokeFn: async (client, method, args) => {
      calls.push({ method, args });
      return { txHash: String(calls.length).padStart(64, 'd') };
    },
    now: () => FIXED_NOW,
  });
  return { service, calls, keypair };
}

async function runBlockedCase(t, {
  tx = horizonTx(),
  ops = [horizonPaymentOp()],
  invoiceOverrides = {},
  paymentOverrides = {},
  expectedError,
  includePayment = true,
}) {
  const store = tempStore(t);
  const invoice = store.addInvoice(makeInvoice(invoiceOverrides));
  if (includePayment) {
    const payment = makePayment(paymentOverrides);
    applyReconciliation(store, reconcile([invoice], [payment]));
  }
  const target = store.getInvoiceByMemo(invoice.memoCode);
  const { fetchImpl } = fakeHorizon({ [TX_A]: { tx, ops } });
  const { service, calls } = makeService(store, fetchImpl);
  const out = await service.syncInvoice(target);
  assert.equal(out.attested, 0);
  assert.equal(calls.filter((c) => c.method === 'record_payment').length, 0, 'mismatched payment must not be attested');
  const record = store.getAttestation(invoice.memoCode);
  const entry = record.payments['400'];
  assert.ok(entry);
  assert.equal(entry.status, 'FAILED');
  assert.match(entry.lastError, expectedError);
  assert.equal(entry.verification.status, 'FAILED');
  assert.equal(entry.verification.checkedAt, FIXED_NOW);
  assert.deepEqual(entry.verification.checkedFields, {
    successful: false,
    recipient: false,
    asset: false,
    amount: false,
    memo: false,
  });
  return { store, callCount: calls.length, entry, out };
}

test('verification: exact Horizon transaction + operation match is persisted before record_payment', async (t) => {
  const store = tempStore(t);
  const invoice = store.addInvoice(makeInvoice());
  applyReconciliation(store, reconcile([invoice], [makePayment()]));
  const paid = store.getInvoiceByMemo('SF-ABC234');
  assert.equal(paid.status, 'PAID');
  const { fetchImpl, calls: horizonCalls } = fakeHorizon({
    [TX_A]: { tx: horizonTx(), ops: [horizonPaymentOp()] },
  });
  const { service, calls } = makeService(store, fetchImpl);

  const out = await service.syncInvoice(paid);
  assert.equal(out.registered, true);
  assert.equal(out.attested, 1);
  assert.equal(out.failed, 0);
  assert.deepEqual(calls.map((c) => c.method), ['register_invoice', 'record_payment']);
  assert.deepEqual(calls[1].args.payment, {
    tx_id: TX_A,
    operation_id: '400',
    from: WALLET_B,
    amount_stroops: 50000000n,
    asset: { tag: 'Usdc' },
  });
  assert.ok(horizonCalls.some((u) => u.startsWith(`/transactions/${TX_A}?`) || u === `/transactions/${TX_A}` || u.startsWith(`/transactions/${TX_A}`)));
  assert.ok(horizonCalls.some((u) => u.includes(`/transactions/${TX_A}/operations`)));

  const entry = store.getAttestation('SF-ABC234').payments['400'];
  assert.equal(entry.status, 'ATTESTED');
  assert.equal(entry.verification.status, 'VERIFIED');
  assert.equal(entry.verification.txHash, TX_A);
  assert.equal(entry.verification.ledger, 5150);
  assert.equal(entry.verification.operationId, '400');
  assert.equal(entry.verification.checkedAt, FIXED_NOW);
  assert.deepEqual(entry.verification.checkedFields, {
    successful: true,
    recipient: true,
    asset: true,
    amount: true,
    memo: true,
  });
  assert.equal(entry.verification.expected.recipient, WALLET_A);
  assert.equal(entry.verification.expected.asset, `USDC:${USDC_ISSUER}`);
  assert.equal(entry.verification.expected.amount, '5.00');
  assert.equal(entry.verification.expected.memo, 'SF-ABC234');
  assert.equal(entry.verification.expected.invoiceMemo, 'SF-ABC234');
  assert.equal(store.getInvoiceByMemo('SF-ABC234').status, 'PAID');

  const again = await service.syncInvoice(store.getInvoiceByMemo('SF-ABC234'));
  assert.equal(again.skipped, 1);
  assert.equal(calls.length, 2, 're-sync must not re-attest or double-credit');
  assert.equal(store.getInvoiceByMemo('SF-ABC234').receivedAmount, '5.0');
});

test('adversarial: wrong recipient on Horizon is blocked before attestation', async (t) => {
  await runBlockedCase(t, {
    ops: [horizonPaymentOp({ to: WALLET_B })],
    expectedError: /recipient mismatch/,
  });
});

test('adversarial: wrong asset on Horizon is blocked before attestation', async (t) => {
  await runBlockedCase(t, {
    ops: [horizonPaymentOp({ asset: XLM })],
    expectedError: /asset mismatch/,
  });
});

test('adversarial: wrong asset issuer on Horizon is blocked before attestation', async (t) => {
  await runBlockedCase(t, {
    ops: [horizonPaymentOp({ asset: { code: 'USDC', issuer: OTHER_ISSUER } })],
    expectedError: /asset mismatch/,
  });
});

test('adversarial: wrong amount on Horizon is blocked before attestation', async (t) => {
  await runBlockedCase(t, {
    ops: [horizonPaymentOp({ amount: '4.9999999' })],
    expectedError: /amount mismatch/,
  });
});

test('adversarial: wrong memo on Horizon is blocked before attestation', async (t) => {
  await runBlockedCase(t, {
    tx: horizonTx({ memo: 'SF-WRONG9' }),
    expectedError: /memo mismatch/,
  });
});

test('adversarial: failed Stellar transaction is blocked before attestation', async (t) => {
  await runBlockedCase(t, {
    tx: horizonTx({ successful: false }),
    expectedError: /failed on Stellar/,
  });
});

test('adversarial: missing/unverified Horizon payment cannot be attested', async (t) => {
  const store = tempStore(t);
  const invoice = store.addInvoice(makeInvoice());
  applyReconciliation(store, reconcile([invoice], [makePayment({
    verification: { status: 'VERIFIED', txHash: TX_A, operationId: '400', ledger: 1 },
    verified: true,
  })]));
  const { fetchImpl } = fakeHorizon({});
  const { service, calls } = makeService(store, fetchImpl);
  const out = await service.syncInvoice(store.getInvoiceByMemo('SF-ABC234'));
  assert.equal(out.attested, 0);
  assert.equal(calls.filter((c) => c.method === 'record_payment').length, 0);
  const entry = store.getAttestation('SF-ABC234').payments['400'];
  assert.equal(entry.status, 'FAILED');
  assert.match(entry.lastError, /verification failed: Horizon 404/);
  assert.equal(entry.verification.status, 'FAILED');
});

test('adversarial: duplicate on-chain payment is idempotent on repeat and rejected across invoices', async (t) => {
  const store = tempStore(t);
  const invoice = store.addInvoice(makeInvoice());
  applyReconciliation(store, reconcile([invoice], [makePayment()]));
  const { fetchImpl } = fakeHorizon({
    [TX_A]: { tx: horizonTx(), ops: [horizonPaymentOp()] },
  });
  const { service, calls } = makeService(store, fetchImpl);
  const first = await service.syncInvoice(store.getInvoiceByMemo('SF-ABC234'));
  assert.equal(first.attested, 1);
  assert.equal(calls.filter((c) => c.method === 'record_payment').length, 1);

  store.data.resolutions.push({
    id: 'res-attacker-replay',
    status: 'CONFIRMED',
    tenantId: 'default',
    invoiceMemoCode: 'SF-OTHER2',
    originalMemo: 'SF-ABC234',
    paymentKey: 'op:400',
    paymentKeys: ['op:400'],
    operationId: '400',
    pagingToken: '500',
    txId: TX_A,
    from: WALLET_B,
    to: WALLET_A,
    amount: '5.00',
    asset: USDC,
    attestation: { status: 'NOT_QUEUED' },
  });
  const replayInvoice = store.addInvoice(makeInvoice({
    id: 'inv-2',
    memoCode: 'SF-OTHER2',
    payments: [makePayment({ manualResolutionId: 'res-attacker-replay' })],
    receivedAmount: '5.0',
    status: 'PAID',
  }));
  const replay = await service.syncInvoice(replayInvoice);
  assert.equal(replay.attested, 0);
  assert.equal(calls.filter((c) => c.method === 'record_payment').length, 1, 'duplicate payment must not be double-attested');
  const replayEntry = store.getAttestation('SF-OTHER2').payments['400'];
  assert.equal(replayEntry.status, 'FAILED');
  assert.match(replayEntry.lastError, /duplicate payment rejected/);
  assert.equal(replayEntry.verification.status, 'REJECTED');
  assert.equal(replayEntry.verification.txHash, TX_A);
  assert.equal(replayEntry.verification.operationId, '400');

  const secondRepeat = await service.syncInvoice(store.getInvoiceByMemo('SF-ABC234'));
  assert.equal(secondRepeat.skipped, 1);
  assert.equal(calls.filter((c) => c.method === 'record_payment').length, 1);
  assert.equal(store.getInvoiceByMemo('SF-ABC234').receivedAmount, '5.0');
});

test('adversarial: attacker-supplied manual resolution id cannot bypass memo check or blocking', async (t) => {
  const store = tempStore(t);
  const invoice = store.addInvoice(makeInvoice({ payments: [], receivedAmount: '0.0', status: 'UNPAID' }));
  const forged = makePayment({
    memo: 'SF-WRONG9',
    manualResolutionId: 'does-not-exist',
  });
  invoice.payments.push(forged);
  const { fetchImpl } = fakeHorizon({
    [TX_A]: { tx: horizonTx({ memo: 'SF-WRONG9' }), ops: [horizonPaymentOp()] },
  });
  const { service, calls } = makeService(store, fetchImpl);
  const out = await service.syncInvoice(store.getInvoiceByMemo('SF-ABC234'));
  assert.equal(out.attested, 0);
  assert.equal(calls.filter((c) => c.method === 'record_payment').length, 0);
  const entry = store.getAttestation('SF-ABC234').payments['400'];
  assert.equal(entry.status, 'FAILED');
  assert.match(entry.lastError, /memo mismatch/);
});

function writeU256(buf, offset, value) {
  const hex = BigInt(value).toString(16).padStart(64, '0');
  Buffer.from(hex, 'hex').copy(buf, offset);
}

function buildCctpMessage({ recipient, memo, netCanonical, feeExecuted = 0n }) {
  const hook = buildHookData({ forwardRecipient: recipient, memo });
  const buf = Buffer.alloc(OFFSET.hookData + hook.length);
  buf.writeUInt32BE(1, 0);
  buf.writeUInt32BE(CCTP.sourceDomain, 4);
  buf.writeUInt32BE(CCTP.destinationDomain, 8);
  Buffer.alloc(32, 0).copy(buf, 12);
  Buffer.alloc(32, 0x11).copy(buf, 44);
  Buffer.from(contractStrkeyToBytes32(CCTP.tokenMessengerMinterContractId).slice(2), 'hex').copy(buf, 76);
  Buffer.from(contractStrkeyToBytes32(CCTP.forwarderContractId).slice(2), 'hex').copy(buf, 108);
  buf.writeUInt32BE(1000, 140);
  buf.writeUInt32BE(1000, 144);
  buf.writeUInt32BE(1, 148);
  Buffer.alloc(32, 0x22).copy(buf, OFFSET.burnToken);
  Buffer.from(contractStrkeyToBytes32(CCTP.forwarderContractId).slice(2), 'hex').copy(buf, OFFSET.mintRecipient);
  writeU256(buf, OFFSET.amount, BigInt(netCanonical) + BigInt(feeExecuted));
  Buffer.from(`${'00'.repeat(12)}${'ab'.repeat(20)}`, 'hex').copy(buf, OFFSET.messageSender);
  writeU256(buf, OFFSET.maxFee, 0n);
  writeU256(buf, OFFSET.feeExecuted, feeExecuted);
  writeU256(buf, OFFSET.expirationBlock, 0n);
  hook.copy(buf, OFFSET.hookData);
  return buf;
}

function cctpOp({ mintTxHash, message, deliveryAmount = '0.0499940', issuer = USDC_ISSUER }) {
  return {
    id: '27464159784407041',
    paging_token: '27464159784407041',
    transaction_hash: mintTxHash,
    transaction_successful: true,
    type: 'invoke_host_function',
    parameters: [
      { type: 'Address', value: sdk.nativeToScVal(CCTP.forwarderContractId, { type: 'address' }).toXDR('base64') },
      { type: 'Sym', value: sdk.nativeToScVal('mint_and_forward', { type: 'symbol' }).toXDR('base64') },
      { type: 'Bytes', value: sdk.nativeToScVal(message, { type: 'bytes' }).toXDR('base64') },
      { type: 'Bytes', value: sdk.nativeToScVal(Buffer.from('attestation'), { type: 'bytes' }).toXDR('base64') },
    ],
    asset_balance_changes: [
      {
        asset_type: 'credit_alphanum4',
        asset_code: 'USDC',
        asset_issuer: issuer,
        type: 'transfer',
        from: CCTP.forwarderContractId,
        to: WALLET_A,
        amount: deliveryAmount,
      },
    ],
  };
}

test('CCTP: Stellar mint is verified from Horizon before record_payment and uses burn hash as payment tx id', async (t) => {
  const store = tempStore(t);
  const burnTx = `0x${'ab'.repeat(32)}`;
  const mintTx = 'c'.repeat(64);
  const amount = '0.0499940';
  const payment = {
    txId: burnTx,
    from: `0x${'cd'.repeat(20)}`,
    to: WALLET_A,
    amount,
    asset: USDC,
    memo: 'SF-ABC234',
    ledgerCreatedAt: '2026-12-23T00:00:00Z',
  };
  store.setCrosschain(burnTx, {
    status: 'complete',
    mintTxHash: mintTx,
    mintLedger: 5500,
    memo: 'SF-ABC234',
    forwardRecipient: WALLET_A,
    amount,
    payment,
  });
  const invoice = store.addInvoice(makeInvoice({
    amount,
    payments: [payment],
    receivedAmount: amount,
    status: 'PAID',
  }));
  const message = buildCctpMessage({ recipient: WALLET_A, memo: 'SF-ABC234', netCanonical: 49994 });
  const { fetchImpl, calls: horizonCalls } = fakeHorizon({
    [mintTx]: {
      tx: horizonTx({ hash: mintTx, ledger: 5500, memo_type: 'none', memo: '' }),
      ops: [cctpOp({ mintTxHash: mintTx, message })],
    },
  });
  const { service, calls } = makeService(store, fetchImpl);
  const out = await service.syncInvoice(invoice);
  assert.equal(out.attested, 1);
  assert.equal(out.failed, 0);
  assert.deepEqual(calls.map((c) => c.method), ['register_invoice', 'record_payment']);
  assert.equal(calls[1].args.payment.tx_id, burnTx);
  assert.equal(calls[1].args.payment.operation_id, burnTx);
  assert.equal(calls[1].args.payment.amount_stroops, 499940n);
  assert.ok(horizonCalls.some((u) => u.includes(`/transactions/${mintTx}/operations`)));
  const entry = store.getAttestation('SF-ABC234').payments[burnTx];
  assert.equal(entry.status, 'ATTESTED');
  assert.equal(entry.verification.status, 'VERIFIED');
  assert.equal(entry.verification.txHash, mintTx);
  assert.equal(entry.verification.ledger, 5500);
  assert.equal(entry.verification.operationId, '27464159784407041');
  assert.equal(entry.verification.expected.crosschain, true);
  assert.equal(entry.verification.expected.memoSource, 'cctp_hook');
  assert.equal(entry.verification.expected.paymentTxId, burnTx);
  assert.deepEqual(entry.verification.checkedFields, {
    successful: true,
    recipient: true,
    asset: true,
    amount: true,
    memo: true,
  });

  const repeat = await service.syncInvoice(invoice);
  assert.equal(repeat.skipped, 1);
  assert.equal(calls.filter((c) => c.method === 'record_payment').length, 1);
});

test('CCTP: mismatched minted asset/issuer is blocked before attestation', async (t) => {
  const store = tempStore(t);
  const burnTx = `0x${'ef'.repeat(32)}`;
  const mintTx = 'f'.repeat(64);
  const amount = '0.0499940';
  const payment = {
    txId: burnTx,
    from: `0x${'cd'.repeat(20)}`,
    to: WALLET_A,
    amount,
    asset: USDC,
    memo: 'SF-ABC234',
  };
  store.setCrosschain(burnTx, {
    status: 'complete',
    mintTxHash: mintTx,
    mintLedger: 5500,
    memo: 'SF-ABC234',
    forwardRecipient: WALLET_A,
    amount,
    payment,
  });
  const invoice = store.addInvoice(makeInvoice({
    amount,
    payments: [payment],
    receivedAmount: amount,
    status: 'PAID',
  }));
  const message = buildCctpMessage({ recipient: WALLET_A, memo: 'SF-ABC234', netCanonical: 49994 });
  const { fetchImpl } = fakeHorizon({
    [mintTx]: {
      tx: horizonTx({ hash: mintTx, ledger: 5500, memo_type: 'none', memo: '' }),
      ops: [cctpOp({ mintTxHash: mintTx, message, issuer: OTHER_ISSUER })],
    },
  });
  const { service, calls } = makeService(store, fetchImpl);
  const out = await service.syncInvoice(invoice);
  assert.equal(out.attested, 0);
  assert.equal(calls.filter((c) => c.method === 'record_payment').length, 0);
  const entry = store.getAttestation('SF-ABC234').payments[burnTx];
  assert.equal(entry.status, 'FAILED');
  assert.match(entry.lastError, /asset mismatch/);
});
