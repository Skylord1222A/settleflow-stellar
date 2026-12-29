'use strict';
// Seeded SF-KTBXNV attestation must come only from the real canonical-contract
// proof, match the seeded invoice exactly, survive demo reset, and fail loudly
// on any mismatch instead of inventing or weakening a verification link.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { Store } = require('../server/store');
const {
  seedIfEmpty,
  resetDemo,
  buildSeedAttestation,
  CANONICAL_DEMO_CONTRACT_ID,
  SEED_ATTESTATION_MEMO,
} = require('../server/seed');
const { buildVerifyUrl } = require('../server/attestation');
const { customerHash, invoiceHash, reportHash } = require('../scripts/lib/attest');

const ROOT = path.resolve(__dirname, '..');
const SEED_PATH = path.join(ROOT, 'seed', 'demo-store.json');
const PROOF_PATH = path.join(ROOT, 'proofs', 'onchain-registry.json');
const EXPECTED_TX = 'd65ba75e58fa4fbb786bc47c33c2dbad7d6b2d6f63c9c2a6e23d3778b9d0f795';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-seed-att-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('seed attestation: SF-KTBXNV is seeded from the real proof and matches the seeded invoice exactly', (t) => {
  const dir = tempDir(t);
  const store = new Store(path.join(dir, 'store.json'));
  const seeded = seedIfEmpty(store, SEED_PATH);
  assert.equal(seeded.seeded, true);

  const proof = JSON.parse(fs.readFileSync(PROOF_PATH, 'utf8'));
  assert.equal(proof.contractId, CANONICAL_DEMO_CONTRACT_ID);
  assert.equal(proof.allMatch, true);

  const invoice = store.getInvoiceByMemo(SEED_ATTESTATION_MEMO);
  assert.ok(invoice);
  assert.equal(invoice.memoCode, proof.invoice.memoCode);
  assert.equal(invoice.amount, proof.invoice.amount);
  assert.equal(invoice.asset.code, proof.invoice.asset);
  assert.equal(invoice.receivingWallet, proof.invoice.merchant);
  assert.equal(invoice.paymentTxId || invoice.payments[0].txId, proof.invoice.paymentTxIds[0]);
  assert.equal(invoice.payments[0].txId, EXPECTED_TX);
  assert.equal(customerHash(invoice.customer, invoice.customerSalt), proof.invoice.customerHash);
  assert.equal(invoiceHash(invoice), proof.commitments.invoiceHash);
  assert.equal(reportHash(invoice), proof.commitments.reportHash);

  const records = store.listAttestations();
  assert.deepEqual(Object.keys(records), [SEED_ATTESTATION_MEMO]);
  const record = records[SEED_ATTESTATION_MEMO];
  assert.equal(record.contractId, CANONICAL_DEMO_CONTRACT_ID);
  assert.equal(record.network, 'TESTNET');
  assert.equal(record.status, 'REGISTERED');
  assert.equal(record.registerTxHash, proof.transactions.registerInvoice);
  const payment = record.payments[EXPECTED_TX];
  assert.ok(payment);
  assert.equal(payment.operationId, EXPECTED_TX);
  assert.equal(payment.txId, EXPECTED_TX);
  assert.equal(payment.status, 'ATTESTED');
  assert.equal(payment.attestTxHash, proof.transactions.recordPayment[0]);
  assert.equal(
    buildVerifyUrl({ contractId: CANONICAL_DEMO_CONTRACT_ID, attestation: record }),
    `https://stellar.expert/explorer/testnet/tx/${proof.transactions.recordPayment[0]}`
  );
  assert.notEqual(proof.transactions.recordPayment[0], proof.transactions.registerInvoice);
});

test('seed attestation: reset restores the confirmed record after it was overwritten or cleared', (t) => {
  const dir = tempDir(t);
  const store = new Store(path.join(dir, 'store.json'));
  seedIfEmpty(store, SEED_PATH);

  store.setAttestation(SEED_ATTESTATION_MEMO, {
    contractId: CANONICAL_DEMO_CONTRACT_ID,
    network: 'TESTNET',
    status: 'FAILED',
    attempts: 0,
    lastError: 'tampered',
    registerTxHash: null,
    payments: {},
  });
  const reset = resetDemo(store, SEED_PATH);
  assert.equal(reset.seeded, true);
  const record = store.getAttestation(SEED_ATTESTATION_MEMO);
  assert.equal(record.status, 'REGISTERED');
  assert.equal(record.lastError, null);
  assert.equal(record.registerTxHash, JSON.parse(fs.readFileSync(PROOF_PATH, 'utf8')).transactions.registerInvoice);
  assert.equal(record.payments[EXPECTED_TX].status, 'ATTESTED');

  store.data.attestations = {};
  store.save();
  resetDemo(store, SEED_PATH);
  assert.equal(store.getAttestation(SEED_ATTESTATION_MEMO).status, 'REGISTERED');
});

test('seed attestation: any seeded invoice/proof mismatch throws instead of exposing Verify', (t) => {
  const dir = tempDir(t);
  const seed = JSON.parse(fs.readFileSync(SEED_PATH, 'utf8'));
  const invoice = seed.invoices.find((i) => i.memoCode === SEED_ATTESTATION_MEMO);
  assert.ok(invoice);

  const mutations = [
    ['memo', (inv) => { inv.memoCode = 'SF-OTHER1'; }],
    ['amount', (inv) => { inv.amount = '6.0'; }],
    ['asset', (inv) => { inv.asset = { code: 'USDC' }; }],
    ['wallet', (inv) => { inv.receivingWallet = 'GB2PEOPZIZZTFATI3ZVRGFN43ENHHTQ7ABJFEIR2EHMYKWOYR4FZBCDR'; }],
    ['payment tx', (inv) => { inv.payments[0].txId = '0'.repeat(64); }],
    ['operation identity', (inv) => { inv.payments[0].operationId = 'other-operation'; }],
    ['customer salt', (inv) => { inv.customerSalt = 'a'.repeat(64); }],
    ['due date', (inv) => { inv.dueDate = '2027-01-31'; }],
    ['status', (inv) => { inv.status = 'PARTIAL'; }],
    ['received amount', (inv) => { inv.receivedAmount = '4.0'; }],
  ];
  for (const [label, mutate] of mutations) {
    const copy = structuredClone(invoice);
    mutate(copy);
    assert.throws(
      () => buildSeedAttestation(copy, PROOF_PATH),
      /seed attestation proof mismatch/,
      label
    );
  }

  const proof = JSON.parse(fs.readFileSync(PROOF_PATH, 'utf8'));
  const wrongContract = path.join(dir, 'wrong-contract.json');
  fs.writeFileSync(wrongContract, JSON.stringify({
    ...proof,
    contractId: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  }));
  assert.throws(
    () => buildSeedAttestation(invoice, wrongContract),
    /not canonical/
  );

  const failedCheck = path.join(dir, 'failed-check.json');
  fs.writeFileSync(failedCheck, JSON.stringify({ ...proof, allMatch: false }));
  assert.throws(
    () => buildSeedAttestation(invoice, failedCheck),
    /checks are not all passing/
  );

  assert.throws(
    () => buildSeedAttestation(invoice, path.join(dir, 'missing-proof.json')),
    /cannot read/
  );
});

test('seed attestation: canonical reset fails loudly if the proof is missing, keeping prior store state', (t) => {
  const dir = tempDir(t);
  const store = new Store(path.join(dir, 'store.json'));
  seedIfEmpty(store, SEED_PATH);
  const before = JSON.stringify(store.data);
  assert.throws(
    () => resetDemo(store, SEED_PATH, { proofPath: path.join(dir, 'missing-proof.json') }),
    /seed attestation proof mismatch: cannot read/
  );
  assert.equal(JSON.stringify(store.data), before);
});
