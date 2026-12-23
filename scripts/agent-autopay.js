'use strict';
// Demo agent for agent auto-pay (innovation 2), Stellar TESTNET only.
//
// Given a PRIVATE invoice link (memo + private token + SettleFlow base URL),
// the agent:
//   1. fetches the invoice + payment instructions + SIGNED payment intent
//      from GET /api/agent/:memo?token=...&source=XLM|USDC,
//   2. verifies the intent signature (HMAC-SHA256 with INTENT_SECRET from the
//      git-ignored .env - never printed) and the expiry,
//   3. pays the intent on testnet: a plain payment for the invoice asset, or
//      a pathPaymentStrictReceive (XLM -> USDC via testnet SDEX) when the
//      agent wallet only holds XLM,
//   4. the SettleFlow Horizon watcher then reconciles the invoice (PAID).
//
// Usage:
//   node scripts/agent-autopay.js --base http://localhost:3000 \
//        --memo SF-XXXXXX --token <privateToken> [--source XLM] [--pay]
//
// Without --pay it only fetches + verifies + prints the intent (public fields
// only). With --pay it signs and submits a real TESTNET transaction from the
// PAYER1 wallet (secret read from .env only, never printed).
//
// Exported for the live proof run (scripts/../proofs/agent-pay.json generator).

const path = require('path');
const { parseEnvFile } = require('./lib/wallets');
const { verifyIntent } = require('../server/intent');
const {
  getAccount, buildPaymentTx, submitTx, waitForTx,
} = require('./lib/stellar');
const {
  Account, Asset, BASE_FEE, Keypair, Memo, Networks, Operation, TransactionBuilder,
} = require('@stellar/stellar-sdk');

const DEFAULT_HORIZON = 'https://horizon-testnet.stellar.org';

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--pay') out.pay = true;
    else if (a.startsWith('--')) {
      out[a.slice(2)] = argv[i + 1];
      i++;
    }
  }
  return out;
}

// 1 + 2: fetch the signed intent for a private invoice link and verify it.
async function fetchIntent({ base, memo, token, source = 'XLM', intentSecret, fetchImpl = fetch }) {
  const url = `${String(base).replace(/\/$/, '')}/api/agent/${encodeURIComponent(memo)}` +
    `?token=${encodeURIComponent(token)}&source=${encodeURIComponent(source)}`;
  const res = await fetchImpl(url, { headers: { Accept: 'application/json' } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`agent link ${res.status}: ${body.error || 'request failed'}`);
  }
  const ok = verifyIntent(body.intent, body.signature, intentSecret);
  if (!ok) throw new Error('intent signature verification FAILED - refusing to pay');
  if (new Date(body.intent.expiresAt).getTime() < Date.now()) {
    throw new Error(`intent expired at ${body.intent.expiresAt} - refusing to pay`);
  }
  return body;
}

// 3: pay a verified intent on Stellar testnet from the given payer secret.
async function payIntent(intent, { payerSecret, horizonUrl = DEFAULT_HORIZON }) {
  if (intent.op !== 'payment' && intent.op !== 'pathPaymentStrictReceive') {
    throw new Error(`unknown intent op "${intent.op}" - refusing to pay`);
  }
  const kp = Keypair.fromSecret(payerSecret);
  const acct = await getAccount(horizonUrl, kp.publicKey());
  if (!acct) throw new Error('payer account is not funded on testnet');
  let builder = new TransactionBuilder(new Account(kp.publicKey(), acct.sequence), {
    fee: BASE_FEE, networkPassphrase: Networks.TESTNET,
  });
  if (intent.op === 'payment') {
    builder = builder.addOperation(Operation.payment({
      destination: intent.destination,
      asset: assetFromSpec(intent.destAsset),
      amount: intent.destAmount,
    }));
  } else {
    builder = builder.addOperation(Operation.pathPaymentStrictReceive({
      sendAsset: assetFromSpec(intent.sendAsset),
      sendMax: intent.sendMax,
      destination: intent.destination,
      destAsset: assetFromSpec(intent.destAsset),
      destAmount: intent.destAmount,
      path: (intent.path || []).map(assetFromSpec),
    }));
  }
  const tx = builder.addMemo(Memo.text(String(intent.memo))).setTimeout(60).build();
  tx.sign(kp);
  const hash = Buffer.from(tx.hash()).toString('hex');
  await submitTx(horizonUrl, tx.toXDR());
  const rec = await waitForTx(horizonUrl, hash);
  return { hash, ledger: rec.ledger, successful: rec.successful === true };
}

function assetFromSpec(spec) {
  if (!spec || spec.code === 'XLM' || !spec.issuer) return Asset.native();
  return new Asset(spec.code, spec.issuer);
}

async function main() {
  const args = parseArgs(process.argv);
  const { base, memo, token, source = 'XLM' } = args;
  if (!base || !memo || !token) {
    console.error('usage: node scripts/agent-autopay.js --base URL --memo SF-XXXXXX --token PRIVATE_TOKEN [--source XLM] [--pay]');
    process.exit(2);
  }
  const env = parseEnvFile(path.join(process.cwd(), '.env'));
  const intentSecret = process.env.INTENT_SECRET || env.INTENT_SECRET;
  if (!intentSecret) { console.error('INTENT_SECRET not configured (.env) - cannot verify intents'); process.exit(1); }

  const body = await fetchIntent({ base, memo, token, source, intentSecret });
  console.log('== demo agent: signed payment intent VERIFIED ==');
  console.log(`  invoice ${body.invoice.memoCode} (${body.invoice.customer}, ${body.invoice.amount} ${body.invoice.asset.code}, status ${body.invoice.status})`);
  console.log(`  op ${body.intent.op} source ${body.intent.source} dest ${body.intent.destAmount} ${body.intent.destAsset.code}` +
    `${body.intent.sendMax ? ` sendMax ${body.intent.sendMax} ${body.intent.sendAsset.code}` : ''}`);
  console.log(`  memo ${body.intent.memo} destination ${body.intent.destination}`);
  console.log(`  valid until ${body.intent.expiresAt} (signature ${body.signatureAlgorithm})`);

  if (!args.pay) { console.log('  (dry run - pass --pay to submit a real TESTNET transaction)'); return; }

  const payerSecret = env.PAYER1_SECRET;
  if (!payerSecret) { console.error('PAYER1_SECRET missing from .env'); process.exit(1); }
  const horizonUrl = env.HORIZON_URL || DEFAULT_HORIZON;
  const result = await payIntent(body.intent, { payerSecret, horizonUrl });
  console.log(`  PAID on testnet: tx ${result.hash} (ledger ${result.ledger}, successful=${result.successful})`);
  console.log('  the SettleFlow watcher will reconcile the invoice to PAID on the next scan');
}

if (require.main === module) {
  main().catch((err) => { console.error(`agent failed: ${err.message}`); process.exit(1); });
}

module.exports = { fetchIntent, payIntent, parseArgs };
