'use strict';
// Phase 3 auto-attestation: registration, payment attestation, idempotency,
// retries, contract fallback, config gating and "Verify on Stellar" links.
// Offline: Soroban client/invoke and Horizon fetch are mocked; no network,
// no secrets committed or printed.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const sdk = require('@stellar/stellar-sdk');
const { Store } = require('../server/store');
const { scanWallets } = require('../server/horizon');
const { makeHorizonFetch } = require('./horizon-fixture');
const { dueDateToUnix, customerHash } = require('../scripts/lib/attest');
const {
  AttestationService,
  EXPLORER_BASE,
  buildVerifyUrl,
  summarizeAttestation,
  explorerContractUrl,
  explorerTxUrl,
  operationIdentity,
  isAlreadyRegistered,
  isDuplicatePayment,
} = require('../server/attestation');

const ROOT = path.join(__dirname, '..');
const CONTRACT_ID = 'CBKYCYPWWD73MBXB5ZD3UEUKTDV45JSB6SA5UTJUMPW546YWXL6E2HLT';
const USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const USDC = { code: 'USDC', issuer: USDC_ISSUER };
const XLM = { code: 'XLM' };
const WALLET_A = 'GAKDEMUODSWEDDC65BH3EGAEAU6X6V6CGYS36VWOIY6FIQFEB4U5XCQK';
const WALLET_B = 'GBGZID6BWPKMW2S46JSAJAL5IIF5TFOO5O7EGRLZ33C6U3GTER5RJRZH';
const TX_A = 'a'.repeat(64);
const TX_B = 'b'.repeat(64);

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function withStore(fn) {
  const dir = tmpDir('sf-attest-');
  const store = new Store(path.join(dir, 'store.json'));
  try {
    return fn(store, dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function makeInvoice(overrides = {}) {
  return {
    id: 'inv-1',
    memoCode: 'SF-ABC234',
    customer: 'Attest Co',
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
    operationId: '1001',
    from: WALLET_B,
    to: WALLET_A,
    amount: '5.00',
    asset: USDC,
    memo: 'SF-ABC234',
    ...overrides,
  };
}

function makeService(store, { handler = null, contractId = CONTRACT_ID, secret, logger = null } = {}) {
  const keypair = sdk.Keypair.random();
  const calls = [];
  const service = new AttestationService({
    store,
    contractId,
    rpcUrl: 'https://rpc.invalid',
    horizonUrl: 'https://horizon.invalid',
    operatorSecret: secret === undefined ? keypair.secret() : secret,
    logger,
    fetchImpl: makeHorizonFetch(store),
    createClient: async () => ({ fake: true }),
    invokeFn: async (client, method, args, opts) => {
      const call = { client, method, args, opts, index: calls.length };
      calls.push(call);
      if (handler) {
        const out = await handler({ method, args, opts, index: call.index, calls });
        if (out !== undefined) return out;
      }
      return { txHash: (call.index + 1).toString(16).padStart(64, '0'), result: null };
    },
  });
  return { service, calls, keypair };
}

// ---------------------------------------------------------------------------
// A. pure helpers

test('attestation helpers: operation identity prefers operationId, then pagingToken, then txId', () => {
  assert.equal(operationIdentity({ operationId: 'op-1', pagingToken: 'page-1', txId: 'tx-1' }), 'op-1');
  assert.equal(operationIdentity({ pagingToken: 'page-1', txId: 'tx-1' }), 'page-1');
  assert.equal(operationIdentity({ txId: 'tx-1' }), 'tx-1');
  assert.throws(() => operationIdentity({}), /no operation identity/);
  assert.throws(() => operationIdentity(null), /missing payment/);
});

test('attestation helpers: explorer URLs are strict and verify URL requires on-chain confirmation', () => {
  assert.equal(explorerContractUrl(CONTRACT_ID), `${EXPLORER_BASE}/contract/${CONTRACT_ID}`);
  assert.equal(explorerContractUrl('bad'), null);
  assert.equal(explorerTxUrl(TX_A), `${EXPLORER_BASE}/tx/${TX_A}`);
  assert.equal(explorerTxUrl('https://evil.test/tx'), null);
  assert.equal(explorerTxUrl('a'.repeat(63)), null);

  assert.equal(
    buildVerifyUrl({
      contractId: CONTRACT_ID,
      attestation: { contractId: CONTRACT_ID, status: 'REGISTERED', registerTxHash: TX_A },
    }),
    `${EXPLORER_BASE}/tx/${TX_A}`
  );
  assert.equal(
    buildVerifyUrl({
      contractId: CONTRACT_ID,
      attestation: {
        contractId: CONTRACT_ID,
        status: 'REGISTERED',
        registerTxHash: TX_A,
        payments: { op: { status: 'ATTESTED', attestTxHash: TX_B } },
      },
    }),
    `${EXPLORER_BASE}/tx/${TX_B}`,
    'attested payment verify link must point to record_payment, not invoice registration'
  );
  assert.equal(
    buildVerifyUrl({
      contractId: CONTRACT_ID,
      attestation: { contractId: CONTRACT_ID, status: 'REGISTERED', registerTxHash: null },
    }),
    `${EXPLORER_BASE}/contract/${CONTRACT_ID}`
  );
  assert.equal(
    buildVerifyUrl({
      contractId: CONTRACT_ID,
      attestation: { contractId: CONTRACT_ID, status: 'PENDING', registerTxHash: null },
    }),
    null
  );
  assert.equal(buildVerifyUrl({ contractId: CONTRACT_ID, attestation: { status: 'FAILED' } }), null);
  assert.equal(buildVerifyUrl({ contractId: CONTRACT_ID, attestation: { status: 'NOT_REGISTERED' } }), null);
  assert.equal(
    buildVerifyUrl({
      contractId: CONTRACT_ID,
      attestation: { status: 'NOT_REGISTERED', payments: { op: { status: 'ATTESTED', attestTxHash: TX_B } } },
    }),
    `${EXPLORER_BASE}/tx/${TX_B}`
  );
  assert.equal(buildVerifyUrl({ contractId: '', attestation: null }), null);
});

test('attestation helpers: contract duplicate error detection matches names and numeric codes', () => {
  assert.equal(isAlreadyRegistered(new Error('HostError: Error(Contract, #1)')), true);
  assert.equal(isAlreadyRegistered({ message: 'simulation failed', name: 'InvoiceAlreadyExists' }), true);
  assert.equal(isAlreadyRegistered(new Error('Error(Contract, #3)')), false);
  assert.equal(isDuplicatePayment(new Error('HostError: Error(Contract, #3)')), true);
  assert.equal(isDuplicatePayment(new Error('DuplicatePayment')), true);
  assert.equal(isDuplicatePayment(new Error('Error(Contract, #1)')), false);
});

test('attestation helpers: summarizeAttestation covers disabled, unregistered and counted receipts', () => {
  assert.deepEqual(summarizeAttestation(null, null), {
    status: 'DISABLED',
    contractId: null,
    registerTxHash: null,
    attempts: 0,
    lastError: null,
    payments: { attested: 0, pending: 0, failed: 0 },
    verifyUrl: null,
  });
  const unregistered = summarizeAttestation(null, CONTRACT_ID);
  assert.equal(unregistered.status, 'NOT_REGISTERED');
  assert.equal(unregistered.verifyUrl, null);

  const record = {
    contractId: CONTRACT_ID,
    status: 'REGISTERED',
    attempts: 2,
    lastError: null,
    registerTxHash: TX_B,
    payments: {
      a: { status: 'ATTESTED' },
      b: { status: 'ATTESTED' },
      c: { status: 'FAILED' },
      d: { status: 'PENDING' },
    },
  };
  const s = summarizeAttestation(record, CONTRACT_ID);
  assert.equal(s.status, 'REGISTERED');
  assert.equal(s.registerTxHash, TX_B);
  assert.equal(s.attempts, 2);
  assert.deepEqual(s.payments, { attested: 2, pending: 1, failed: 1 });
  assert.equal(s.verifyUrl, `${EXPLORER_BASE}/tx/${TX_B}`);
});

// ---------------------------------------------------------------------------
// B. constructor / secret handling

test('attestation service: disabled cleanly without store? (throws) and without contract or secret', () => {
  assert.throws(() => new AttestationService({ contractId: CONTRACT_ID }), /requires a store/);

  withStore((store) => {
    const noContract = new AttestationService({ store, contractId: '', operatorSecret: sdk.Keypair.random().secret(), logger: null });
    assert.equal(noContract.enabled, false);
    assert.match(noContract.disabledReason, /SETTLEMENT_CONTRACT_ID not configured/);

    const badContract = new AttestationService({ store, contractId: 'not-a-contract', operatorSecret: sdk.Keypair.random().secret(), logger: null });
    assert.equal(badContract.enabled, false);
    assert.match(badContract.disabledReason, /not a valid contract id/);

    const noSecret = new AttestationService({ store, contractId: CONTRACT_ID, operatorSecret: '', logger: null });
    assert.equal(noSecret.enabled, false);
    assert.match(noSecret.disabledReason, /SOROBAN_OPERATOR_SECRET not configured/);
  });
});

test('attestation service: invalid secret is rejected and never logged', () => {
  withStore((store) => {
    const logs = [];
    const logger = { error: (m) => logs.push(String(m)), log: (m) => logs.push(String(m)) };
    const badSecret = 'S_NOT_A_VALID_OPERATOR_KEY_0123456789';
    const service = new AttestationService({
      store, contractId: CONTRACT_ID, operatorSecret: badSecret, logger,
    });
    assert.equal(service.enabled, false);
    assert.match(service.disabledReason, /not a valid Stellar secret key/);
    assert.equal(service.keypair, null);
    assert.equal(logs.join('\n').includes(badSecret), false);
    assert.equal(JSON.stringify(service).includes(badSecret), false);
  });
});

test('attestation service: enabled service exposes only the public key, never the secret', () => {
  withStore((store) => {
    const kp = sdk.Keypair.random();
    const service = new AttestationService({
      store, contractId: CONTRACT_ID, operatorSecret: kp.secret(), logger: null,
      createClient: async () => ({}), invokeFn: async () => ({ txHash: TX_A }),
    });
    assert.equal(service.enabled, true);
    assert.equal(service.publicKey, kp.publicKey());
    assert.equal(JSON.stringify(service).includes(kp.secret()), false);
    assert.equal(String(service.keypair.secret()), kp.secret());
  });
});

// ---------------------------------------------------------------------------
// C. store persistence

test('store: attestation receipts are case-insensitive and survive reload', () => {
  const dir = tmpDir('sf-attest-store-');
  const file = path.join(dir, 'store.json');
  try {
    const store = new Store(file);
    assert.equal(store.getAttestation('SF-ABC234'), null);
    store.setAttestation('sf-abc234', {
      contractId: CONTRACT_ID, status: 'REGISTERED', registerTxHash: TX_A, payments: {},
    });
    const reloaded = new Store(file);
    const record = reloaded.getAttestation('SF-ABC234');
    assert.equal(record.status, 'REGISTERED');
    assert.equal(record.registerTxHash, TX_A);
    assert.deepEqual(Object.keys(reloaded.listAttestations()), ['SF-ABC234']);
    assert.throws(() => store.setAttestation('', {}), /memoCode required/);

    fs.writeFileSync(file, JSON.stringify({ invoices: [], attestations: [] }));
    assert.deepEqual(new Store(file).listAttestations(), {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// D. registration + payment attestation + retries

test('registerInvoice: exact contract args, persisted receipt, second call does no write', async () => {
  await withStore(async (store) => {
    const invoice = store.addInvoice(makeInvoice({ asset: XLM, amount: '12.5' }));
    const { service, calls, keypair } = makeService(store);

    const first = await service.registerInvoice(invoice);
    assert.equal(first.skipped, false);
    assert.equal(first.status, 'REGISTERED');
    assert.equal(first.registered, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'register_invoice');
    assert.equal(calls[0].opts.keypair, service.keypair);
    assert.match(invoice.customerSalt, /^[0-9a-f]{64}$/);
    const expectedHash = customerHash('Attest Co', invoice.customerSalt);
    assert.match(expectedHash, /^[0-9a-f]{64}$/);
    assert.deepEqual(calls[0].args, {
      operator: keypair.publicKey(),
      merchant: WALLET_A,
      memo_code: 'SF-ABC234',
      customer: expectedHash,
      amount_stroops: 125000000n,
      asset: { tag: 'NativeXlm' },
      due_date: dueDateToUnix('2027-01-15'),
    });
    const record = store.getAttestation('SF-ABC234');
    assert.equal(record.status, 'REGISTERED');
    assert.equal(calls[0].args.customer === 'Attest Co', false);
    assert.equal(JSON.stringify(calls[0].args, (k, v) => (typeof v === 'bigint' ? v.toString() : v)).includes(invoice.customerSalt), false);
    assert.equal(record.registerTxHash, first.txHash);
    assert.equal(record.network, 'TESTNET');

    const second = await service.registerInvoice(invoice);
    assert.equal(second.skipped, false);
    assert.equal(second.registered, true);
    assert.equal(second.txHash, first.txHash);
    assert.equal(calls.length, 1, 'already registered must not double-write');
    assert.equal(service.viewFor(invoice).verifyUrl, `${EXPLORER_BASE}/tx/${first.txHash}`);
  });
});

test('registerInvoice: failed registration is persisted and retried by processPending', async () => {
  await withStore(async (store) => {
    const invoice = store.addInvoice(makeInvoice());
    let fail = true;
    const { service, calls } = makeService(store, {
      handler: ({ method }) => {
        if (method === 'register_invoice' && fail) throw new Error('rpc unavailable');
      },
    });

    const first = await service.registerInvoice(invoice);
    assert.equal(first.registered, false);
    assert.equal(first.status, 'FAILED');
    let record = store.getAttestation(invoice.memoCode);
    assert.equal(record.status, 'FAILED');
    assert.equal(record.attempts, 1);
    assert.match(record.lastError, /rpc unavailable/);
    assert.equal(service.viewFor(invoice).verifyUrl, null);

    fail = false;
    const pending = await service.processPending();
    assert.deepEqual(pending, { processed: 1, registered: 1, payments: 0, failures: 0 });
    record = store.getAttestation(invoice.memoCode);
    assert.equal(record.status, 'REGISTERED');
    assert.equal(record.attempts, 2);
    assert.equal(record.lastError, null);
    assert.equal(calls.length, 2);
    assert.equal(service.viewFor(invoice).verifyUrl, `${EXPLORER_BASE}/tx/${record.registerTxHash}`);
  });
});

test('registerInvoice: InvoiceAlreadyExists is treated as registered without a tx hash', async () => {
  await withStore(async (store) => {
    const invoice = store.addInvoice(makeInvoice());
    const { service } = makeService(store, {
      handler: ({ method }) => {
        if (method === 'register_invoice') throw new Error('HostError: Error(Contract, #1)');
      },
    });
    const out = await service.registerInvoice(invoice);
    assert.equal(out.registered, true);
    assert.equal(out.status, 'REGISTERED');
    assert.equal(out.txHash, null);
    const record = store.getAttestation(invoice.memoCode);
    assert.equal(record.status, 'REGISTERED');
    assert.equal(record.alreadyOnChain, true);
    assert.equal(record.registerTxHash, null);
    assert.equal(service.viewFor(invoice).verifyUrl, `${EXPLORER_BASE}/contract/${CONTRACT_ID}`);
  });
});

test('disabled attestation: register/sync/processPending skip with no calls and views do not claim verification', async () => {
  await withStore(async (store) => {
    const invoice = store.addInvoice(makeInvoice());
    const { service } = makeService(store, { secret: '' });
    assert.equal(service.enabled, false);
    assert.deepEqual(await service.registerInvoice(invoice), { skipped: true, reason: service.disabledReason });
    assert.deepEqual(await service.syncInvoice(invoice), { skipped: true, reason: service.disabledReason });
    const pending = await service.processPending();
    assert.equal(pending.skipped, true);
    assert.equal(pending.processed, 0);
    assert.equal(store.getAttestation(invoice.memoCode), null);
    // Contract configured but no operator key: nothing is confirmed on-chain,
    // so no "Verify on Stellar" success link is shown yet.
    const view = service.viewFor(invoice);
    assert.equal(view.attestation.status, 'NOT_REGISTERED');
    assert.equal(view.verifyUrl, null);

    const noContract = makeService(store, { contractId: '' });
    const view2 = noContract.service.viewFor(invoice);
    assert.equal(view2.attestation.status, 'DISABLED');
    assert.equal(view2.verifyUrl, null);
  });
});

test('syncInvoice: registers then attests each payment once with operation identity', async () => {
  await withStore(async (store) => {
    const invoice = store.addInvoice(makeInvoice({
      payments: [
        makePayment({ txId: TX_A, operationId: '1001', pagingToken: '9001', amount: '2.00' }),
        makePayment({ txId: TX_A, operationId: undefined, pagingToken: '9002', amount: '3.00' }),
      ],
    }));
    const { service, calls, keypair } = makeService(store);

    const out = await service.syncInvoice(invoice);
    assert.equal(out.registered, true);
    assert.equal(out.attested, 2);
    assert.equal(out.skipped, 0);
    assert.equal(out.failed, 0);
    assert.deepEqual(calls.map((c) => c.method), ['register_invoice', 'record_payment', 'record_payment']);

    const p1 = calls[1].args;
    assert.equal(calls[1].opts.keypair, service.keypair);
    assert.deepEqual(p1, {
      operator: keypair.publicKey(),
      memo_code: 'SF-ABC234',
      payment: {
        tx_id: TX_A,
        operation_id: '1001',
        from: WALLET_B,
        amount_stroops: 20000000n,
        asset: { tag: 'Usdc' },
      },
    });
    const p2 = calls[2].args;
    assert.equal(p2.payment.operation_id, '9002');

    const record = store.getAttestation(invoice.memoCode);
    assert.equal(record.payments['1001'].status, 'ATTESTED');
    assert.equal(record.payments['9002'].status, 'ATTESTED');
    assert.equal(record.payments['1001'].txId, TX_A);
    assert.deepEqual(service.viewFor(invoice).attestation.payments, { attested: 2, pending: 0, failed: 0 });

    const again = await service.syncInvoice(invoice);
    assert.equal(again.attested, 0);
    assert.equal(again.skipped, 2);
    assert.equal(calls.length, 3, 're-sync must not double-write');
  });
});

test('attestPayment: DuplicatePayment is treated as attested (lost-response recovery)', async () => {
  await withStore(async (store) => {
    const invoice = store.addInvoice(makeInvoice({ payments: [makePayment()] }));
    const { service, calls } = makeService(store, {
      handler: ({ method }) => {
        if (method === 'record_payment') throw new Error('HostError: Error(Contract, #3)');
      },
    });
    const out = await service.syncInvoice(invoice);
    assert.equal(out.attested, 1);
    assert.equal(out.failed, 0);
    const record = store.getAttestation(invoice.memoCode);
    assert.equal(record.payments['1001'].status, 'ATTESTED');
    assert.equal(record.payments['1001'].alreadyOnChain, true);
    assert.equal(record.payments['1001'].attestTxHash, null);
    assert.equal(calls.length, 2);

    const again = await service.syncInvoice(invoice);
    assert.equal(again.skipped, 1);
    assert.equal(calls.length, 2);
  });
});

test('attestPayment: registration failure blocks payment writes and is retried later', async () => {
  await withStore(async (store) => {
    const invoice = store.addInvoice(makeInvoice({ payments: [makePayment()] }));
    let failRegister = true;
    const { service, calls } = makeService(store, {
      handler: ({ method }) => {
        if (method === 'register_invoice' && failRegister) throw new Error('network down');
      },
    });
    const first = await service.syncInvoice(invoice);
    assert.equal(first.registered, false);
    assert.equal(first.attested, 0);
    assert.equal(first.failed, 0);
    assert.deepEqual(calls.map((c) => c.method), ['register_invoice']);
    assert.equal(Object.keys(store.getAttestation(invoice.memoCode).payments).length, 0);

    failRegister = false;
    const second = await service.processPending();
    assert.deepEqual(second, { processed: 1, registered: 1, payments: 1, failures: 0 });
    assert.deepEqual(calls.map((c) => c.method), ['register_invoice', 'register_invoice', 'record_payment']);
    assert.equal(store.getAttestation(invoice.memoCode).payments['1001'].status, 'ATTESTED');
  });
});

test('syncInvoice: mixed payment failure persists and retries only the failed operation', async () => {
  await withStore(async (store) => {
    const invoice = store.addInvoice(makeInvoice({
      payments: [
        makePayment({ operationId: 'op-1', amount: '2.00' }),
        makePayment({ operationId: 'op-2', amount: '3.00' }),
      ],
    }));
    let failOp1 = true;
    const { service, calls } = makeService(store, {
      handler: ({ method, args }) => {
        if (method === 'record_payment' && args.payment.operation_id === 'op-1' && failOp1) {
          throw new Error('transient rpc error');
        }
      },
    });

    const first = await service.syncInvoice(invoice);
    assert.equal(first.registered, true);
    assert.equal(first.attested, 1);
    assert.equal(first.failed, 1);
    let record = store.getAttestation(invoice.memoCode);
    assert.equal(record.payments['op-1'].status, 'FAILED');
    assert.match(record.payments['op-1'].lastError, /transient rpc error/);
    assert.equal(record.payments['op-2'].status, 'ATTESTED');
    assert.equal(record.payments['op-2'].attempts, 1);

    failOp1 = false;
    const second = await service.processPending();
    assert.deepEqual(second, { processed: 1, registered: 0, payments: 1, failures: 0 });
    record = store.getAttestation(invoice.memoCode);
    assert.equal(record.payments['op-1'].status, 'ATTESTED');
    assert.equal(record.payments['op-1'].attempts, 2);
    assert.equal(record.payments['op-1'].lastError, null);
    assert.equal(record.payments['op-2'].attempts, 1, 'already attested payment is not retried');
    assert.deepEqual(calls.map((c) => c.method), [
      'register_invoice', 'record_payment', 'record_payment', 'record_payment',
    ]);

    const third = await service.processPending();
    assert.deepEqual(third, { processed: 1, registered: 0, payments: 0, failures: 0 });
    assert.equal(calls.length, 4, 'nothing pending means no writes');
  });
});

test('processPending: invoices without an attestation record are not written', async () => {
  await withStore(async (store) => {
    const invoice = store.addInvoice(makeInvoice());
    const { service, calls } = makeService(store);
    const out = await service.processPending();
    assert.deepEqual(out, { processed: 0, registered: 0, payments: 0, failures: 0 });
    assert.equal(calls.length, 0);
    assert.equal(store.getAttestation(invoice.memoCode), null);
  });
});

test('syncInvoice: concurrent calls are serialized and never double-write', async () => {
  await withStore(async (store) => {
    const invoice = store.addInvoice(makeInvoice({ payments: [makePayment()] }));
    const { service, calls } = makeService(store, {
      handler: async () => {
        await new Promise((r) => setTimeout(r, 10));
        return undefined;
      },
    });
    const [a, b] = await Promise.all([service.syncInvoice(invoice), service.syncInvoice(invoice)]);
    assert.equal(a.registered, true);
    assert.equal(b.registered, true);
    assert.equal(a.attested + b.attested, 1);
    assert.equal(a.skipped + b.skipped, 1);
    assert.deepEqual(calls.map((c) => c.method), ['register_invoice', 'record_payment']);
    const record = store.getAttestation(invoice.memoCode);
    assert.equal(Object.keys(record.payments).length, 1);
    assert.equal(record.payments['1001'].status, 'ATTESTED');
  });
});

// ---------------------------------------------------------------------------
// E. Horizon watcher integration

function horizonPage(records) {
  return { ok: true, status: 200, json: async () => ({ _embedded: { records } }) };
}

function paymentRecord(overrides = {}) {
  return {
    type: 'payment',
    from: WALLET_B,
    to: WALLET_A,
    amount: '5.0000000',
    asset_type: 'credit_alphanum4',
    asset_code: 'USDC',
    asset_issuer: USDC_ISSUER,
    transaction_hash: TX_A,
    created_at: '2026-12-23T00:00:00Z',
    paging_token: '500',
    id: '400',
    transaction: { memo: 'SF-ABC234' },
    ...overrides,
  };
}

test('watcher: matched payment is attested once; re-scan and unmatched payments make no extra writes', async () => {
  await withStore(async (store) => {
    const invoice = store.addInvoice(makeInvoice({ amount: '5.00' }));
    store.addWallet(WALLET_A);
    const { service, calls } = makeService(store);

    const originalFetch = global.fetch;
    let records = [paymentRecord()];
    global.fetch = async () => horizonPage(records);
    try {
      const first = await scanWallets(store, {
        horizonUrl: 'https://horizon.invalid', logger: null, attestation: service,
      });
      assert.deepEqual(first, { checked: 1, applied: 1, unmatched: 0, duplicates: 0, errors: [] });
      assert.equal(store.getInvoiceByMemo('SF-ABC234').status, 'PAID');
      assert.deepEqual(calls.map((c) => c.method), ['register_invoice', 'record_payment']);
      assert.equal(store.getAttestation('SF-ABC234').payments['400'].status, 'ATTESTED');

      const second = await scanWallets(store, {
        horizonUrl: 'https://horizon.invalid', logger: null, attestation: service,
      });
      assert.deepEqual(second, { checked: 1, applied: 0, unmatched: 0, duplicates: 1, errors: [] });
      assert.equal(calls.length, 2, 'duplicate scan must not attest again');

      const inv2 = store.addInvoice(makeInvoice({ memoCode: 'SF-ZZZ234', amount: '1.00' }));
      records = [paymentRecord({
        transaction_hash: 'c'.repeat(64), id: '401', paging_token: '501',
        amount: '1.0000000', transaction: { memo: 'SF-WRONG9' },
      })];
      const third = await scanWallets(store, {
        horizonUrl: 'https://horizon.invalid', logger: null, attestation: service,
      });
      assert.equal(third.applied, 0);
      assert.equal(third.unmatched, 1);
      assert.equal(calls.length, 2, 'unmatched payments are never attested');
      assert.equal(store.getAttestation('SF-ZZZ234'), null);
      assert.equal(store.getInvoiceByMemo('SF-ZZZ234').status, 'UNPAID');
      assert.equal(inv2.status, 'UNPAID');
    } finally {
      global.fetch = originalFetch;
    }
  });
});

test('watcher: attestation failure does not break scan summary and is persisted for retry', async () => {
  await withStore(async (store) => {
    store.addInvoice(makeInvoice({ amount: '5.00' }));
    store.addWallet(WALLET_A);
    const { service } = makeService(store, {
      handler: ({ method }) => {
        if (method === 'register_invoice') throw new Error('soroban down');
      },
    });
    const originalFetch = global.fetch;
    global.fetch = async () => horizonPage([paymentRecord()]);
    try {
      const summary = await scanWallets(store, {
        horizonUrl: 'https://horizon.invalid', logger: null, attestation: service,
      });
      assert.deepEqual(summary, { checked: 1, applied: 1, unmatched: 0, duplicates: 0, errors: [] });
      assert.equal(store.getInvoiceByMemo('SF-ABC234').status, 'PAID');
      const record = store.getAttestation('SF-ABC234');
      assert.equal(record.status, 'FAILED');
      assert.match(record.lastError, /soroban down/);
    } finally {
      global.fetch = originalFetch;
    }
  });
});

// ---------------------------------------------------------------------------
// F. UI + HTTP verify links

test('ui: dashboard and pay page render attestation labels and escaped links', () => {
  const index = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  assert.match(index, /<th>On-chain<\/th>/);
  assert.match(index, /colspan="8"/);
  assert.match(index, /id="attestation-note"/);
  assert.match(index, /Hosted demo auto-attestation is disabled for safety/);
  assert.match(index, /Payment status comes from Horizon; seeded SF-KTBXNV shows confirmed attestation read-back/);
  const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  assert.match(app, /inv\.verifyUrl/);
  assert.match(app, /escapeHtml\(inv\.verifyUrl\)/);
  assert.match(app, /Verify attestation on Stellar/);
  assert.match(app, /Payment on Horizon · Soroban attestation not submitted/);
  assert.doesNotMatch(app, /not confirmed on-chain/);
  assert.doesNotThrow(() => new vm.Script(app, { filename: 'app.js' }));

  const pay = fs.readFileSync(path.join(ROOT, 'public', 'pay.html'), 'utf8');
  assert.match(pay, /id="verify-line"/);
  assert.match(pay, /id="verify-link"/);
  assert.match(pay, /Verify on Stellar/);
  assert.match(pay, /function renderVerifyLink\(url\)/);
  assert.match(pay, /if \(!line \|\| !link\) return;/);
});

test('ui: dashboard labels Horizon-paid invoices and seeded attested invoice clearly', async () => {
  const elements = {
    '#invoice-table tbody': { innerHTML: '' },
    '#scan-msg': { textContent: '' },
    '#unmatched-table tbody': { innerHTML: '' },
    '#wallet-list': { innerHTML: '' },
    '#create-form': { addEventListener() {} },
    '#wallet-form': { addEventListener() {} },
    '#scan-btn': { addEventListener() {} },
  };
  const verifyUrl = EXPLORER_BASE + '/contract/' + CONTRACT_ID;
  const invoices = [
    {
      memoCode: 'SF-PAID01', customer: 'Paid Co', amount: '10.0', receivedAmount: '10.0',
      asset: XLM, status: 'PAID', dueDate: '2027-01-15', receivingWallet: WALLET_A,
    },
    {
      memoCode: 'SF-KTBXNV', customer: 'Exact Co', amount: '5.0', receivedAmount: '5.0',
      asset: XLM, status: 'PAID', dueDate: '2026-12-31', receivingWallet: WALLET_A, verifyUrl,
    },
    {
      memoCode: 'SF-UNPAID', customer: 'Unpaid Co', amount: '1.0', receivedAmount: '0.0',
      asset: XLM, status: 'UNPAID', dueDate: '2027-01-15', receivingWallet: WALLET_A,
    },
  ];
  const responses = {
    '/api/invoices': { invoices },
    '/api/unmatched': { unmatched: [] },
    '/api/wallets': { wallets: [] },
  };
  const context = {
    document: {
      querySelector: (sel) => elements[sel] || { innerHTML: '', textContent: '', addEventListener() {} },
      createElement: () => ({ appendChild() {}, addEventListener() {} }),
    },
    location: { origin: 'https://settleflow.example' },
    navigator: { clipboard: { writeText: async () => {} } },
    fetch: async (url) => ({ ok: true, statusText: 'OK', json: async () => responses[url] || {} }),
    FormData: class {},
    console,
  };
  vm.createContext(context);
  const source = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  new vm.Script(source, { filename: 'app.js' }).runInContext(context);
  await context.refreshInvoices();

  const html = elements['#invoice-table tbody'].innerHTML;
  assert.match(html, /Payment on Horizon · Soroban attestation not submitted/);
  assert.match(html, /No payment on Horizon · Soroban attestation not submitted/);
  assert.match(html, /Verify attestation on Stellar/);
  assert.ok(html.includes('href="' + verifyUrl + '"'));
  assert.doesNotMatch(html, /not confirmed on-chain/i);
});

function payPageHtml() {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'pay.html'), 'utf8');
  const m = /<script>([\s\S]*?)<\/script>/.exec(html);
  assert.ok(m);
  return m[1];
}

function runPayPage(fetchHandler) {
  const elements = new Map();
  function makeEl(id) {
    const el = {
      id, hidden: false, textContent: '', className: '', listeners: {}, attributes: {},
      addEventListener(evt, fn) { this.listeners[evt] = fn; },
      querySelector() { return null; },
      removeAttribute(name) { delete this.attributes[name]; },
    };
    elements.set(id, el);
    return el;
  }
  const memoBox = makeEl('memo-box');
  memoBox.parentElement = { parentElement: { hidden: false } };
  for (const id of [
    'invoice-card', 'memo', 'private-notice', 'pay-details', 'wallet', 'amount', 'asset',
    'issuer', 'due', 'status-line', 'verify-line', 'verify-link', 'source-heading',
    'not-found', 'convert-card', 'quote-error', 'instr-op', 'instr-sendmax',
    'instr-dest', 'instr-path', 'instr-dest-wallet', 'instr-note', 'freighter-card',
    'freighter-memo', 'freighter-pay-btn', 'freighter-status', 'source-select',
  ]) makeEl(id);
  elements.get('verify-line').hidden = true;
  elements.get('freighter-pay-btn').disabled = true;
  const context = vm.createContext({
    document: { getElementById: (id) => elements.get(id) || null },
    location: { pathname: '/pay/SF-ABCDEF', search: '?token=priv-token-123' },
    URLSearchParams,
    fetch: async (url) => fetchHandler(String(url)),
    encodeURIComponent,
    Error,
    console,
    window: {},
    setInterval: () => 1,
    clearInterval: () => {},
  });
  vm.runInContext(payPageHtml(), context, { filename: 'pay.html' });
  return { elements };
}

async function flush(rounds = 25) {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r));
}

test('ui: pay page shows verify link on full invoice and hides it on private view', async () => {
  const fixture = {
    memoCode: 'SF-ABCDEF', customer: 'Verify Co', amount: '10.0', asset: USDC,
    dueDate: '2027-01-15', receivingWallet: WALLET_A, status: 'UNPAID',
    receivedAmount: '0.0', usdcIssuer: USDC_ISSUER,
  };
  const verifyUrl = `${EXPLORER_BASE}/contract/${CONTRACT_ID}`;

  const full = runPayPage(async () => ({ ok: true, json: async () => ({ ...fixture, verifyUrl }) }));
  await flush();
  assert.equal(full.elements.get('verify-line').hidden, false);
  assert.equal(full.elements.get('verify-link').href, verifyUrl);
  assert.match(full.elements.get('verify-link').textContent, /Verify on Stellar/);

  const hidden = runPayPage(async () => ({
    ok: true,
    json: async () => ({ memoCode: 'SF-ABCDEF', status: 'UNPAID', private: true }),
  }));
  await flush();
  assert.equal(hidden.elements.get('verify-line').hidden, true);
  assert.equal(hidden.elements.get('verify-link').attributes.href, undefined);
});

test('http: verify links appear on dashboard + full buyer view, hidden on private view, never leak secrets', async () => {
  const dir = tmpDir('sf-attest-http-');
  const saved = {};
  const keys = [
    'PORT', 'DATA_DIR', 'DEMO_SEED', 'NODE_ENV', 'MERCHANT_TOKENS', 'WATCH_WALLETS',
    'INTENT_SECRET', 'SETTLEMENT_CONTRACT_ID', 'SOROBAN_OPERATOR_SECRET',
  ];
  for (const k of keys) saved[k] = process.env[k];
  process.env.PORT = '0';
  process.env.DATA_DIR = dir;
  process.env.DEMO_SEED = '0';
  process.env.NODE_ENV = 'test';
  process.env.MERCHANT_TOKENS = 'test-token-a=default';
  process.env.WATCH_WALLETS = ',';
  process.env.INTENT_SECRET = 'sf-attest-http-intent-secret-0123456789';
  process.env.SETTLEMENT_CONTRACT_ID = CONTRACT_ID;
  delete process.env.SOROBAN_OPERATOR_SECRET;

  const configPath = require.resolve('../server/config');
  const indexCache = require.cache[require.resolve('../server/index')];
  delete require.cache[configPath];
  delete require.cache[require.resolve('../server/index')];
  const mod = require('../server/index');
  const { server, store } = mod;
  let baseUrl = '';
  try {
    if (!server.listening) await new Promise((r) => server.once('listening', r));
    baseUrl = `http://localhost:${server.address().port}`;
    const auth = { Authorization: 'Bearer test-token-a' };

    const created = await fetch(`${baseUrl}/api/invoices`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customer: 'Link Co', amount: '5.00', asset: 'USDC',
        dueDate: '2027-01-15', receivingWallet: WALLET_A,
      }),
    });
    const createdText = await created.text();
    assert.equal(created.status, 201);
    const createdBody = JSON.parse(createdText);
    const inv = createdBody.invoice;
    assert.equal(inv.verifyUrl, null);
    assert.equal(inv.attestation.status, 'NOT_REGISTERED');
    assert.equal(inv.attestation.registerTxHash, null);
    assert.equal(createdText.includes('SOROBAN_OPERATOR_SECRET'), false);

    const list = await (await fetch(`${baseUrl}/api/invoices`, { headers: auth })).json();
    const listed = list.invoices.find((i) => i.memoCode === inv.memoCode);
    assert.equal(listed.verifyUrl, inv.verifyUrl);
    assert.equal(listed.attestation.status, 'NOT_REGISTERED');

    const detail = await (await fetch(`${baseUrl}/api/invoices/${inv.memoCode}`, { headers: auth })).json();
    assert.equal(detail.invoice.verifyUrl, inv.verifyUrl);

    const priv = await (await fetch(`${baseUrl}/api/pay/${inv.memoCode}`)).json();
    assert.equal(priv.private, true);
    assert.equal(priv.verifyUrl, undefined);
    assert.equal(priv.attestation, undefined);

    const full = await (await fetch(`${baseUrl}/api/pay/${inv.memoCode}?token=${createdBody.privateToken}`)).json();
    assert.equal(full.verifyUrl, null);
    assert.equal(full.amount, '5.0');

    store.setAttestation(inv.memoCode, {
      contractId: CONTRACT_ID,
      network: 'TESTNET',
      status: 'REGISTERED',
      attempts: 1,
      lastError: null,
      registeredAt: '2026-12-23T00:00:00.000Z',
      registerTxHash: TX_B,
      payments: {
        'op-1': { status: 'ATTESTED' },
        'op-2': { status: 'FAILED' },
        'op-3': { status: 'PENDING' },
      },
    });
    const attested = await (await fetch(`${baseUrl}/api/invoices/${inv.memoCode}`, { headers: auth })).json();
    assert.equal(attested.invoice.verifyUrl, `${EXPLORER_BASE}/tx/${TX_B}`);
    assert.equal(attested.invoice.attestation.status, 'REGISTERED');
    assert.equal(attested.invoice.attestation.registerTxHash, TX_B);
    assert.deepEqual(attested.invoice.attestation.payments, { attested: 1, pending: 1, failed: 1 });

    const fullAfter = await (await fetch(`${baseUrl}/api/pay/${inv.memoCode}?token=${createdBody.privateToken}`)).json();
    assert.equal(fullAfter.verifyUrl, `${EXPLORER_BASE}/tx/${TX_B}`);
    const privAfter = await (await fetch(`${baseUrl}/api/pay/${inv.memoCode}`)).json();
    assert.equal(privAfter.verifyUrl, undefined);
    assert.equal(privAfter.attestation, undefined);
  } finally {
    if (server) {
      await new Promise((resolve) => {
        server.close(resolve);
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      });
    }
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    delete require.cache[require.resolve('../server/index')];
    if (indexCache) require.cache[require.resolve('../server/index')] = indexCache;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
