'use strict';
// Task 4: customer privacy - on-chain registration sends a salted hash only,
// while the random salt stays in the off-chain store.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sdk = require('@stellar/stellar-sdk');

const { Store } = require('../server/store');
const { createInvoice } = require('../server/invoices');
const { AttestationService } = require('../server/attestation');
const attest = require('../scripts/lib/attest');

const CONTRACT_ID = 'CCYBJFS33DTS76PDO6EXMBNETO34W6H4P2CRNXXRIDE5SNCD73P53A2B';
const USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const WALLET_A = 'GAKDEMUODSWEDDC65BH3EGAEAU6X6V6CGYS36VWOIY6FIQFEB4U5XCQK';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeInvoice(store, customer = 'Private Customer Ltd') {
  return createInvoice(store, {
    customer, amount: '12.50', asset: 'USDC', dueDate: '2027-01-15', receivingWallet: WALLET_A,
  }, { usdcIssuer: USDC_ISSUER });
}

test('privacy: new invoices get an off-chain random salt and a salted canonical hash', () => {
  const dir = tmpDir('sf-privacy-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    const a = makeInvoice(store, 'Same Customer');
    const b = makeInvoice(store, 'Same Customer');
    assert.match(a.customerSalt, /^[0-9a-f]{64}$/);
    assert.notEqual(a.customerSalt, b.customerSalt, 'each invoice needs its own salt');

    const expected = attest.customerHash('Same Customer', a.customerSalt);
    assert.match(expected, /^[0-9a-f]{64}$/);
    const canonical = attest.canonicalInvoiceRecord(a);
    assert.equal(canonical.customer, expected);
    assert.equal(canonical.customer.includes('Same Customer'), false);
    assert.notEqual(attest.invoiceHash(a), attest.invoiceHash(b));
    assert.equal(attest.invoiceHash(a), attest.invoiceHash({ ...a }));

    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'store.json'), 'utf8'));
    assert.equal(saved.invoices[0].customerSalt, a.customerSalt);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('privacy: register_invoice receives only the salted hash, never the name or salt', async () => {
  const dir = tmpDir('sf-privacy-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    const invoice = makeInvoice(store, 'Secret Customer Name');
    const calls = [];
    const keypair = sdk.Keypair.random();
    const service = new AttestationService({
      store,
      contractId: CONTRACT_ID,
      rpcUrl: 'https://rpc.invalid',
      operatorSecret: keypair.secret(),
      logger: null,
      createClient: async () => ({ fake: true }),
      invokeFn: async (client, method, args, opts) => {
        calls.push({ method, args, opts });
        return { txHash: 'a'.repeat(64) };
      },
    });

    const out = await service.registerInvoice(invoice);
    assert.equal(out.status, 'REGISTERED');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'register_invoice');
    const expectedHash = attest.customerHash('Secret Customer Name', invoice.customerSalt);
    assert.equal(calls[0].args.customer, expectedHash);
    const serializedArgs = JSON.stringify(calls[0].args, (k, v) => (typeof v === 'bigint' ? v.toString() : v));
    assert.equal(serializedArgs.includes('Secret Customer Name'), false);
    assert.equal(serializedArgs.includes(invoice.customerSalt), false);

    // The salt is persisted off-chain and reused on any later attempt.
    const reloaded = new Store(path.join(dir, 'store.json'));
    assert.equal(reloaded.getInvoiceByMemo(invoice.memoCode).customerSalt, invoice.customerSalt);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('privacy: legacy invoices without a salt get one before any on-chain write', () => {
  const dir = tmpDir('sf-privacy-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    const legacy = {
      id: 'legacy-1', memoCode: 'SF-LEGACY', customer: 'Legacy Customer',
      amount: '5.0', asset: { code: 'XLM' }, dueDate: '2027-01-15',
      receivingWallet: WALLET_A, payments: [], receivedAmount: '0.0', status: 'UNPAID',
    };
    store.addInvoice(legacy);
    assert.equal(legacy.customerSalt, undefined);

    const salt = attest.ensureCustomerSalt(legacy, store);
    assert.match(salt, /^[0-9a-f]{64}$/);
    const commitment = attest.customerCommitment(legacy);
    assert.equal(commitment, attest.customerHash('Legacy Customer', salt));
    assert.equal(attest.canonicalInvoiceRecord(legacy).customer, commitment);
    assert.equal(commitment.includes('Legacy Customer'), false);
    const reloaded = new Store(path.join(dir, 'store.json'));
    assert.equal(reloaded.getInvoiceByMemo('SF-LEGACY').customerSalt, salt);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
