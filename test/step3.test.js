'use strict';
// Offline tests for Step 3: canonical hashing commitments and the contract
// wasm bindings. No network. The wasm file is committed alongside the
// contract so these run without a Rust toolchain.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const sdk = require('@stellar/stellar-sdk');
const {
  canonicalJson, canonicalInvoiceRecord, canonicalReportRecord,
  invoiceHash, reportHash, wasmHash, dueDateToUnix,
} = require('../scripts/lib/attest');

const WASM_PATH = path.join(__dirname, '..', 'contracts', 'settlement-registry', 'settlement_registry.wasm');
const DEPLOY_PROOF_PATH = path.join(__dirname, '..', 'proofs', 'soroban-deploy.json');

const XLM = { code: 'XLM' };
function invoice(overrides = {}) {
  return {
    id: 'inv-1',
    memoCode: 'SF-ABC234',
    customer: 'Acme Corp',
    amount: '100.0',
    asset: XLM,
    dueDate: '2026-12-31',
    receivingWallet: 'GAKDEMUODSWEDDC65BH3EGAEAU6X6V6CGYS36VWOIY6FIQFEB4U5XCQK',
    createdAt: '2026-12-01T00:00:00.000Z',
    payments: [
      { txId: 'tx-1', from: 'PAYER1', amount: '60.0', asset: XLM, memo: 'SF-ABC234', ledgerCreatedAt: null },
      { txId: 'tx-2', from: 'PAYER2', amount: '40.0', asset: XLM, memo: 'SF-ABC234', ledgerCreatedAt: null },
    ],
    receivedAmount: '100.0',
    status: 'PAID',
    ...overrides,
  };
}

test('canonicalJson: sorted keys, deterministic, arrays keep order', () => {
  assert.equal(canonicalJson({ b: 1, a: 2 }), '{"a":2,"b":1}');
  assert.equal(canonicalJson({ b: 1, a: { d: 4, c: 3 } }), '{"a":{"c":3,"d":4},"b":1}');
  assert.equal(canonicalJson([3, 1, 2]), '[3,1,2]');
  assert.equal(canonicalJson('x'), '"x"');
  assert.equal(canonicalJson(null), 'null');
  // Key order in the input must not matter.
  assert.equal(canonicalJson({ z: { y: 2, x: 1 }, w: 0 }), canonicalJson({ w: 0, z: { x: 1, y: 2 } }));
});

test('attest: invoice/report hashes are deterministic 64-hex and independent', () => {
  const inv = invoice();
  const ih = invoiceHash(inv);
  const rh = reportHash(inv);

  assert.match(ih, /^[0-9a-f]{64}$/);
  assert.match(rh, /^[0-9a-f]{64}$/);
  assert.notEqual(ih, rh);
  // Same input -> same hash; different input -> different hash.
  assert.equal(invoiceHash(invoice()), ih);
  assert.notEqual(invoiceHash(invoice({ customer: 'Other' })), ih);
  assert.notEqual(reportHash(invoice({ status: 'PARTIAL', receivedAmount: '60.0', payments: inv.payments.slice(0, 1) })), rh);

  // Canonical record shape mirrors the on-chain struct fields.
  const rec = canonicalInvoiceRecord(inv);
  assert.equal(rec.memo_code, 'SF-ABC234');
  assert.equal(rec.amount_stroops, '1000000000');
  assert.equal(rec.asset, 'NativeXlm');
  assert.equal(rec.due_date, dueDateToUnix('2026-12-31').toString());
  assert.equal(rec.payments.length, 2);
  assert.equal(rec.payments[1].amount_stroops, '400000000');

  const rep = canonicalReportRecord(inv);
  assert.equal(rep.status, 'Paid');
  assert.equal(rep.received_stroops, '1000000000');
  assert.equal(rep.payment_count, '2');

  assert.equal(dueDateToUnix('1970-01-01'), 0n);
  assert.throws(() => dueDateToUnix('not-a-date'));
});

test('wasm spec: contract exposes the registry functions', async () => {
  const wasm = fs.readFileSync(WASM_PATH);
  const client = await sdk.contract.Client.fromWasm(wasm, {
    contractId: 'CADQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQP5KR', // dummy; not used offline
    rpcUrl: 'https://soroban-testnet.stellar.org',
    networkPassphrase: sdk.Networks.TESTNET,
    allowHttp: false,
  });
  const names = client.spec.funcs().map((f) => String(f.name));
  for (const fn of [
    'register_invoice', 'record_payment', 'invoice_status', 'get_invoice',
    'record_invoice_hash', 'get_invoice_hash', 'record_report_hash', 'get_report_hash',
  ]) {
    assert.ok(names.includes(fn), `missing contract function ${fn}`);
  }
  // The dynamic client has a method per contract function.
  assert.equal(typeof client.register_invoice, 'function');
  assert.equal(typeof client.get_report_hash, 'function');
});

test('wasm spec: register_invoice args convert (u128 BigInt, asset enum)', async () => {
  const wasm = fs.readFileSync(WASM_PATH);
  const client = await sdk.contract.Client.fromWasm(wasm, {
    contractId: 'CADQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQP5KR',
    rpcUrl: 'https://soroban-testnet.stellar.org',
    networkPassphrase: sdk.Networks.TESTNET,
    allowHttp: false,
  });
  const args = client.spec.funcArgsToScVals('register_invoice', {
    operator: 'GAKDEMUODSWEDDC65BH3EGAEAU6X6V6CGYS36VWOIY6FIQFEB4U5XCQK',
    merchant: 'GAKDEMUODSWEDDC65BH3EGAEAU6X6V6CGYS36VWOIY6FIQFEB4U5XCQK',
    memo_code: 'SF-ABC234',
    customer: 'Acme Corp',
    amount_stroops: 1000000000n,
    asset: { tag: 'Usdc' },
    due_date: 1798761600n,
  });
  assert.equal(args.length, 7);
  // Asset enum becomes a Soroban UDT union vector: [symbol('Usdc')].
  assert.deepEqual(JSON.parse(JSON.stringify(args[5])), { vec: [{ symbol: 'Usdc' }] });
  // Missing auth arguments are rejected.
  assert.throws(() => client.spec.funcArgsToScVals('register_invoice', {
    memo_code: 'x', customer: 'y', amount_stroops: 1000n, asset: { tag: 'Usdc' },
  }));
});

test('wasm spec: record_payment args convert (struct + enum)', async () => {
  const wasm = fs.readFileSync(WASM_PATH);
  const client = await sdk.contract.Client.fromWasm(wasm, {
    contractId: 'CADQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQP5KR',
    rpcUrl: 'https://soroban-testnet.stellar.org',
    networkPassphrase: sdk.Networks.TESTNET,
    allowHttp: false,
  });
  const args = client.spec.funcArgsToScVals('record_payment', {
    operator: 'GAKDEMUODSWEDDC65BH3EGAEAU6X6V6CGYS36VWOIY6FIQFEB4U5XCQK',
    memo_code: 'SF-ABC234',
    payment: {
      tx_id: 'abc123',
      operation_id: 'op-123',
      from: 'GAKDEMUODSWEDDC65BH3EGAEAU6X6V6CGYS36VWOIY6FIQFEB4U5XCQK',
      amount_stroops: 50000000n,
      asset: { tag: 'NativeXlm' },
    },
  });
  assert.equal(args.length, 3);
  assert.throws(() => client.spec.funcArgsToScVals('record_payment', {
    memo_code: 'SF-ABC234',
    payment: { tx_id: 'abc123', operation_id: 'op-123', from: 'G', amount_stroops: 1n, asset: { tag: 'NativeXlm' } },
  }));
});

test('integrity: committed wasm hash matches the deployed contract record', () => {
  assert.ok(fs.existsSync(WASM_PATH), 'committed wasm missing');
  assert.ok(fs.existsSync(DEPLOY_PROOF_PATH), 'proofs/soroban-deploy.json missing - run npm run deploy');
  const deployed = JSON.parse(fs.readFileSync(DEPLOY_PROOF_PATH, 'utf8'));
  assert.equal(wasmHash(fs.readFileSync(WASM_PATH)), deployed.wasmSha256);
  assert.match(deployed.contractId, /^C[A-Z2-7]{55}$/);
});
