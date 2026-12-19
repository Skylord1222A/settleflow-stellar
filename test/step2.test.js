'use strict';
// Offline tests for Step 2 helpers: transaction builders and .env wallet
// management. No network, no secrets in output.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const sdk = require('@stellar/stellar-sdk');
const { buildPaymentTx, buildTrustlineTx, assetToSdk } = require('../scripts/lib/stellar');
const { ensureWallets, ROLES } = require('../scripts/lib/wallets');

const USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const DEST = 'GBGZID6BWPKMW2S46JSAJAL5IIF5TFOO5O7EGRLZ33C6U3GTER5RJRZH';

function decode(xdr) {
  return sdk.TransactionBuilder.fromXDR(xdr, sdk.Networks.TESTNET);
}

test('tx builder: payment tx has correct op, memo, asset, amount', () => {
  const { xdr, hash } = buildPaymentTx({
    secret: sdk.Keypair.random().secret(),
    destination: DEST,
    asset: { code: 'XLM' },
    amount: '5.0000000',
    memo: 'SF-ABC234',
    sequence: '1234',
  });
  assert.match(hash, /^[0-9a-f]{64}$/);
  const tx = decode(xdr);
  assert.equal(tx.operations.length, 1);
  const op = tx.operations[0];
  assert.equal(op.type, 'payment');
  assert.equal(op.destination, DEST);
  assert.equal(op.amount, '5.0000000');
  assert.equal(op.asset.isNative(), true);
  const memo = tx.memo;
  assert.equal(memo.type, 'text');
  const memoText = memo.value instanceof Uint8Array
    ? Buffer.from(memo.value).toString('utf8')
    : String(memo.value);
  assert.equal(memoText.trim(), 'SF-ABC234');
});

test('tx builder: USDC payment uses the exact issuer; bad amounts rejected', () => {
  const kp = sdk.Keypair.random();
  const { xdr } = buildPaymentTx({
    secret: kp.secret(),
    destination: DEST,
    asset: { code: 'USDC', issuer: USDC_ISSUER },
    amount: '12.5',
    memo: 'SF-USDC01',
    sequence: '7',
  });
  const op = decode(xdr).operations[0];
  assert.equal(op.asset.isNative(), false);
  assert.equal(op.asset.getCode(), 'USDC');
  assert.equal(op.asset.getIssuer(), USDC_ISSUER);

  assert.throws(() => buildPaymentTx({
    secret: kp.secret(), destination: DEST, asset: { code: 'USDC', issuer: USDC_ISSUER },
    amount: '1.12345678', memo: 'x', sequence: '7',
  }), /bad amount/);
  assert.throws(() => buildPaymentTx({
    secret: kp.secret(), destination: DEST, asset: { code: 'USDC' }, amount: '1', memo: 'x', sequence: '7',
  }), /issuer/);
});

test('tx builder: trustline tx is a changeTrust op with asset + limit', () => {
  const kp = sdk.Keypair.random();
  const { xdr } = buildTrustlineTx({
    secret: kp.secret(),
    asset: { code: 'USDC', issuer: USDC_ISSUER },
    limit: '10000',
    sequence: '42',
  });
  const tx = decode(xdr);
  assert.equal(tx.operations.length, 1);
  const op = tx.operations[0];
  assert.equal(op.type, 'changeTrust');
  assert.equal(op.line.getCode(), 'USDC');
  assert.equal(op.line.getIssuer(), USDC_ISSUER);
  assert.equal(op.limit, '10000.0000000');
});

test('assetToSdk: native vs issued', () => {
  assert.ok(assetToSdk({ code: 'XLM' }).isNative());
  const usdc = assetToSdk({ code: 'USDC', issuer: USDC_ISSUER });
  assert.equal(usdc.getCode(), 'USDC');
  assert.equal(usdc.getIssuer(), USDC_ISSUER);
});

test('wallets: ensureWallets writes secrets ONLY to .env, is idempotent', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'settleflow-env-'));
  const envPath = path.join(tmp, '.env');
  try {
    const first = ensureWallets(envPath);
    assert.deepEqual(Object.keys(first.roles).sort(), [...ROLES].sort());
    assert.equal(first.created.length, ROLES.length);

    const written = fs.readFileSync(envPath, 'utf8');
    for (const role of ROLES) {
      assert.match(written, new RegExp(`^${role}_SECRET=S[A-Z2-7]{55}$`, 'm'));
      assert.match(written, new RegExp(`^${role}_PUBLIC=G[A-Z2-7]{55}$`, 'm'));
    }

    // Public keys are printable; the returned structure must never contain
    // any of the secret keys that were written to the file.
    const writtenEnv = {};
    for (const line of written.split(/\r?\n/)) {
      const m = line.match(/^([A-Z0-9_]+_SECRET)=(S[A-Z2-7]{55})$/);
      if (m) writtenEnv[m[1]] = m[2];
    }
    const returned = JSON.stringify(first.roles);
    for (const [name, secret] of Object.entries(writtenEnv)) {
      assert.ok(!returned.includes(secret), `${name} leaked into ensureWallets() return value`);
      assert.match(first.roles[name.replace('_SECRET', '')].publicKey, /^G[A-Z2-7]{55}$/);
    }

    // Second call reuses the same wallets (idempotent, no new keys).
    const second = ensureWallets(envPath);
    assert.equal(second.created.length, 0);
    for (const role of ROLES) {
      assert.equal(second.roles[role].publicKey, first.roles[role].publicKey);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
