'use strict';
// Stellar testnet plumbing for Step 2: friendbot funding, trustlines,
// payment transactions, submission, and the (best-effort) Circle faucet.
// Build + sign via @stellar/stellar-sdk; Horizon REST via fetch.
//
// SECURITY: secrets enter this module only to build transactions.
// Nothing in this module logs or returns secret keys.

const {
  Account, Asset, BASE_FEE, Keypair, Memo, Networks, Operation, TransactionBuilder,
} = require('@stellar/stellar-sdk');

const NETWORK = Networks.TESTNET;

async function horizonGet(horizonUrl, pathAndQuery) {
  const res = await fetch(`${horizonUrl.replace(/\/$/, '')}${pathAndQuery}`, {
    headers: { Accept: 'application/hal+json' },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Horizon GET ${pathAndQuery} -> ${res.status}: ${body.slice(0, 300)}`);
  }
  return res.json();
}

async function getAccount(horizonUrl, publicKey) {
  try {
    return await horizonGet(horizonUrl, `/accounts/${publicKey}`);
  } catch {
    return null; // not found = not funded yet
  }
}

async function friendbotFund(publicKey, friendbotUrl = 'https://friendbot.stellar.org') {
  const res = await fetch(`${friendbotUrl}/?addr=${encodeURIComponent(publicKey)}`);
  const body = await res.text().catch(() => '');
  if (!res.ok) {
    return { ok: false, detail: `friendbot ${res.status}: ${body.slice(0, 200)}` };
  }
  let hash = null;
  try { hash = JSON.parse(body).hash || null; } catch { /* non-JSON ok */ }
  return { ok: true, hash };
}

function buildPaymentTx({ secret, destination, asset, amount, memo, sequence }) {
  const kp = Keypair.fromSecret(secret);
  const account = new Account(kp.publicKey(), sequence);
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK,
  })
    .addOperation(Operation.payment({
      destination,
      asset: assetToSdk(asset),
      amount: normalizeAmount(amount),
    }))
    .addMemo(Memo.text(String(memo)))
    .setTimeout(60)
    .build();
  tx.sign(kp);
  return { xdr: tx.toXDR(), hash: txHashHex(tx) };
}

// SDK v17 returns the tx hash as a Uint8Array; normalize to lowercase hex.
function txHashHex(tx) {
  return Buffer.from(tx.hash()).toString('hex');
}

function buildTrustlineTx({ secret, asset, limit, sequence }) {
  const kp = Keypair.fromSecret(secret);
  const account = new Account(kp.publicKey(), sequence);
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK,
  })
    .addOperation(Operation.changeTrust({
      asset: assetToSdk(asset),
      limit: normalizeAmount(limit),
    }))
    .setTimeout(60)
    .build();
  tx.sign(kp);
  return { xdr: tx.toXDR(), hash: txHashHex(tx) };
}

function assetToSdk(asset) {
  if (!asset || typeof asset !== 'object') throw new Error('asset object required');
  if (asset.code === 'XLM') return Asset.native();
  if (!asset.issuer) throw new Error('non-native asset requires issuer');
  return new Asset(asset.code, asset.issuer);
}

function normalizeAmount(amount) {
  // Horizon wants a decimal string with <= 7 decimals.
  const s = String(amount).trim();
  if (!/^\d+(\.\d{1,7})?$/.test(s)) throw new Error(`bad amount for tx: ${s}`);
  return s;
}

async function submitTx(horizonUrl, txXdr) {
  const res = await fetch(`${horizonUrl.replace(/\/$/, '')}/transactions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `tx=${encodeURIComponent(txXdr)}`,
  });
  const body = await res.text().catch(() => '');
  if (!res.ok) {
    let detail = body.slice(0, 400);
    try {
      const parsed = JSON.parse(body);
      const codes = parsed?.extras?.result_codes;
      if (codes) detail = `result_codes=${JSON.stringify(codes)}`;
    } catch { /* keep raw */ }
    throw new Error(`Horizon submit -> ${res.status}: ${detail}`);
  }
  const parsed = JSON.parse(body);
  return { hash: parsed.hash };
}

// Poll until the transaction is included in a ledger and successful.
async function waitForTx(horizonUrl, hash, { timeoutMs = 45000, intervalMs = 2000, logger } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const tx = await horizonGet(horizonUrl, `/transactions/${hash}`);
      if (tx.successful === true) return tx;
      throw new Error(`tx ${hash} included but NOT successful (result: ${tx.result_xdr || '?'})`);
    } catch (err) {
      if (!/Horizon GET .* -> 404/.test(err.message)) throw err;
      if (Date.now() > deadline) throw new Error(`timeout waiting for tx ${hash}`);
      if (logger) logger(`  waiting for ${hash.slice(0, 8)}…`);
      await sleep(intervalMs);
    }
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Best-effort attempt at Circle's testnet USDC faucet. We do NOT guess that
// it worked: any non-success or unparseable response is reported as
// unavailable, and the proof suite then falls back to XLM (labelled honestly).
async function tryCircleFaucet(publicKey, { timeoutMs = 12000 } = {}) {
  const attempts = [
    { url: 'https://faucet.circle.com/api/stellar/testnet', method: 'POST', body: { address: publicKey, blockchain: 'stellar', network: 'testnet' } },
    { url: 'https://faucet.circle.com/api/testnet/stellar', method: 'POST', body: { address: publicKey, blockchain: 'stellar', network: 'testnet' } },
  ];
  const results = [];
  for (const a of attempts) {
    try {
      const res = await fetch(a.url, {
        method: a.method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(a.body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text().catch(() => '');
      results.push(`${a.url} -> ${res.status} ${text.slice(0, 120)}`);
      if (res.ok) {
        return { ok: true, endpoint: a.url, detail: text.slice(0, 300) };
      }
    } catch (err) {
      results.push(`${a.url} -> ${err.name || 'error'}: ${err.message?.slice(0, 120)}`);
    }
  }
  return { ok: false, attempts: results };
}

module.exports = {
  getAccount, friendbotFund, buildPaymentTx, buildTrustlineTx,
  submitTx, waitForTx, tryCircleFaucet, assetToSdk, sleep, txHashHex,
};
