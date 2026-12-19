'use strict';
// Step 2 setup: create/ensure 4 testnet wallets (merchant x2, payer x2),
// fund them with Friendbot, add USDC trustlines (testnet issuer), and
// attempt the Circle faucet for testnet USDC.
//
// Secrets are written ONLY to .env (git-ignored) and never printed.
// Only public keys and tx hashes are printed.

const path = require('path');
const config = require('../server/config');
const { ensureWallets } = require('./lib/wallets');
const {
  getAccount, friendbotFund, buildTrustlineTx, submitTx, waitForTx, tryCircleFaucet,
} = require('./lib/stellar');

const ENV_PATH = path.join(process.cwd(), '.env');
const USDC = { code: 'USDC', issuer: config.USDC_ISSUER };
const TRUSTLINE_LIMIT = '10000';

async function main() {
  const { roles, created } = ensureWallets(ENV_PATH);

  console.log('== SettleFlow Step 2: wallet setup (Stellar TESTNET) ==');
  for (const role of Object.keys(roles)) {
    console.log(`  ${role}: ${roles[role].publicKey}${created.includes(role) ? ' (new)' : ' (from .env)'}`);
  }
  if (created.length > 0) {
    console.log(`  Secrets for ${created.length} new wallet(s) written to .env (git-ignored). Keys are never printed.`);
  }

  // --- 1. Friendbot funding ---
  console.log('\n-- Friendbot funding (XLM) --');
  const funding = {};
  for (const role of Object.keys(roles)) {
    const publicKey = roles[role].publicKey;
    const existing = await getAccount(config.HORIZON_URL, publicKey);
    if (existing) {
      const xlm = existing.balances?.find((b) => b.asset_type === 'native');
      funding[role] = { ok: true, alreadyFunded: true, balance: xlm?.balance || '?' };
      console.log(`  ${role}: already funded (${xlm?.balance || '?'} XLM) - skipped friendbot`);
      continue;
    }
    const res = await friendbotFund(publicKey);
    funding[role] = res;
    console.log(`  ${role}: friendbot ${res.ok ? `ok${res.hash ? ` tx=${res.hash}` : ''}` : `FAILED: ${res.detail}`}`);
    if (!res.ok) process.exitCode = 1;
  }

  // --- 2. USDC trustlines ---
  console.log('\n-- USDC trustlines (testnet issuer) --');
  const trustlines = {};
  for (const role of Object.keys(roles)) {
    const { publicKey, keypair } = roles[role];
    const acct = await getAccount(config.HORIZON_URL, publicKey);
    if (!acct) {
      console.log(`  ${role}: SKIP (account not funded)`);
      trustlines[role] = { ok: false, reason: 'account not funded' };
      continue;
    }
    const hasUsdc = (acct.balances || []).some(
      (b) => b.asset_code === 'USDC' && b.asset_issuer === config.USDC_ISSUER
    );
    if (hasUsdc) {
      trustlines[role] = { ok: true, already: true };
      console.log(`  ${role}: trustline already present`);
      continue;
    }
    try {
      const { xdr, hash } = buildTrustlineTx({
        secret: keypair.secret(),
        asset: USDC,
        limit: TRUSTLINE_LIMIT,
        sequence: acct.sequence,
      });
      await submitTx(config.HORIZON_URL, xdr);
      await waitForTx(config.HORIZON_URL, hash);
      trustlines[role] = { ok: true, hash };
      console.log(`  ${role}: trustline created tx=${hash}`);
    } catch (err) {
      trustlines[role] = { ok: false, reason: err.message };
      console.log(`  ${role}: trustline FAILED: ${err.message}`);
      process.exitCode = 1;
    }
  }

  // --- 3. Circle faucet (best effort) ---
  console.log('\n-- Circle testnet USDC faucet (best effort) --');
  const circle = { attemptedFor: [], results: [] };
  for (const role of ['PAYER1', 'PAYER2', 'MERCHANT1', 'MERCHANT2']) {
    const res = await tryCircleFaucet(roles[role].publicKey);
    circle.attemptedFor.push(role);
    circle.results.push({ role, ok: res.ok, detail: res.ok ? res.detail : res.attempts });
    console.log(`  ${role}: ${res.ok ? 'faucet ok' : 'unavailable'}`);
    if (!res.ok) {
      for (const line of res.attempts) console.log(`    ${line}`);
    }
  }
  const usdcObtained = circle.results.some((r) => r.ok);
  console.log(`  => Circle faucet ${usdcObtained ? 'WORKED (testnet USDC obtained)' : 'UNAVAILABLE - proofs will use XLM and will be labelled honestly'}`);

  // --- summary record (public keys only) ---
  const summary = {
    runAt: new Date().toISOString(),
    network: 'TESTNET',
    horizon: config.HORIZON_URL,
    usdcIssuer: config.USDC_ISSUER,
    wallets: Object.fromEntries(Object.keys(roles).map((r) => [r, roles[r].publicKey])),
    funding,
    trustlines,
    circleFaucet: { obtained: usdcObtained, detail: circle.results },
  };
  const fs = require('fs');
  fs.mkdirSync(path.join(process.cwd(), 'proofs'), { recursive: true });
  fs.writeFileSync(path.join(process.cwd(), 'proofs', 'wallet-setup.json'), JSON.stringify(summary, null, 2));
  console.log('\nWrote proofs/wallet-setup.json (public keys + tx hashes only).');
  console.log(usdcObtained
    ? 'Setup OK. USDC available for proofs.'
    : 'Setup OK. NO testnet USDC obtained - live proofs will run in XLM and be labelled honestly in README.');
}

main().catch((err) => {
  console.error(`setup failed: ${err.message}`);
  process.exit(1);
});
