'use strict';
// Step 2 live proof run: executes proof cases 1-7 on Stellar TESTNET with
// real transactions, ingests them through the real watcher (Horizon scan),
// asserts the matching engine outcomes, and records tx hashes.
//
// Cases (mirroring the unit-test scenarios):
//   1 exact        - full payment with correct memo -> PAID
//   2 partial x2   - two partials from DIFFERENT payers accumulate -> PARTIAL,
//                    completing payment -> PAID
//   3 under        - single payment just under the amount -> PARTIAL
//   4 over         - single payment above the amount -> OVERPAID
//   5 duplicate tx - re-observe the SAME tx from Horizon -> counted once
//   6 wrong memo   - right wallet/asset, wrong memo -> UNMATCHED
//   7 multi-wallet - payment to wallet B with wallet A's memo -> UNMATCHED,
//                    correct memo to wallet B -> B PAID, A still UNPAID
//
// Exit code 0 only if every case passes. Tx hashes are recorded to
// proofs/proof-cases.json. Secrets are read from .env only, never printed.

const fs = require('fs');
const path = require('path');
const config = require('../server/config');
const { Store } = require('../server/store');
const { createInvoice } = require('../server/invoices');
const { scanWallets } = require('../server/horizon');
const { getAccount, buildPaymentTx, submitTx, waitForTx, sleep } = require('./lib/stellar');
const { parseEnvFile } = require('./lib/wallets');

const ENV_PATH = path.join(process.cwd(), '.env');
const STORE_PATH = path.join(process.cwd(), config.DATA_DIR, config.STORE_FILE);
const PROOFS_PATH = path.join(process.cwd(), 'proofs', 'proof-cases.json');

const XLM = { code: 'XLM' };
const USDC = { code: 'USDC', issuer: config.USDC_ISSUER };

function fail(msg) {
  throw new Error(msg);
}
function assert(cond, msg) {
  if (!cond) fail(msg);
}

function main() { return runProofs(); }

async function runProofs() {
  const env = parseEnvFile(ENV_PATH);
  const roles = {};
  for (const role of ['MERCHANT1', 'MERCHANT2', 'PAYER1', 'PAYER2']) {
    const secret = env[`${role}_SECRET`];
    if (!secret) fail(`.env is missing ${role}_SECRET - run "npm run setup" first`);
    const { Keypair } = require('@stellar/stellar-sdk');
    const kp = Keypair.fromSecret(secret);
    roles[role] = { publicKey: kp.publicKey(), secret };
  }

  const store = new Store(STORE_PATH);
  const results = [];

  console.log('== SettleFlow Step 2: LIVE proof run (Stellar TESTNET) ==');
  console.log(`  Horizon: ${config.HORIZON_URL}`);

  // Baseline cursors so only payments made during this run are ingested.
  for (const role of ['MERCHANT1', 'MERCHANT2']) {
    const wallet = roles[role].publicKey;
    store.addWallet(wallet);
    const cursor = await latestPagingToken(wallet);
    store.setCursor(wallet, cursor);
    console.log(`  Baseline cursor for ${role}: ${cursor}`);
  }

  // -- helpers -----------------------------------------------------------

  async function send({ payer, to, amount, memo, asset = XLM }) {
    const acct = await getAccount(config.HORIZON_URL, roles[payer].publicKey);
    if (!acct) fail(`payer ${payer} is not funded`);
    const { xdr, hash } = buildPaymentTx({
      secret: roles[payer].secret,
      destination: to,
      asset,
      amount,
      memo,
      sequence: acct.sequence,
    });
    await submitTx(config.HORIZON_URL, xdr);
    const tx = await waitForTx(config.HORIZON_URL, hash);
    return { hash, ledger: tx.ledger, createdAt: tx.created_at };
  }

  // Scan (with retries while Horizon indexes) until check() passes or tries run out.
  async function scanUntil(check, label, tries = 6) {
    let lastSummary = null;
    for (let i = 0; i < tries; i++) {
      lastSummary = await scanWallets(store, { horizonUrl: config.HORIZON_URL, logger: null });
      const outcome = check();
      if (outcome === true) return lastSummary;
      if (i < tries - 1) {
        console.log(`    (${label}: not satisfied yet, re-scanning ${i + 2}/${tries}...)`);
        await sleep(4000);
      }
    }
    fail(`${label}: condition not met after ${tries} scans`);
  }

  async function newInvoice({ merchant, amount, asset = XLM, customer }) {
    return createInvoice(store, {
      customer: customer || `Proof ${merchant}`,
      amount,
      asset: asset.code,
      dueDate: '2026-12-31',
      receivingWallet: roles[merchant].publicKey,
    }, { usdcIssuer: config.USDC_ISSUER });
  }

  function invoiceByMemo(memo) {
    return store.getInvoiceByMemo(memo) || fail(`invoice ${memo} missing from store`);
  }

  function record(id, title, expected, txs, ok, detail) {
    results.push({ id, title, expected, ok, txHashes: txs.map((t) => t.hash), detail });
    console.log(`  CASE ${id} [${ok ? 'PASS' : 'FAIL'}] ${title}`);
    if (detail) console.log(`    ${detail}`);
    for (const t of txs) console.log(`    tx ${t.hash} (ledger ${t.ledger})`);
  }

  async function runCase(id, title, fn) {
    const txs = [];
    try {
      const detail = await fn(txs);
      record(id, title, detail.expected, txs, true, detail.actual);
    } catch (err) {
      record(id, title, '-', txs, false, err.message);
    }
  }

  // -- cases -------------------------------------------------------------

  // Case 1: exact
  await runCase(1, 'exact payment -> PAID', async (txs) => {
    const inv = await newInvoice({ merchant: 'MERCHANT1', amount: '5', customer: 'Exact Co' });
    txs.push(await send({ payer: 'PAYER1', to: roles.MERCHANT1.publicKey, amount: '5', memo: inv.memoCode }));
    await scanUntil(() => invoiceByMemo(inv.memoCode).status === 'PAID', 'case1');
    const after = invoiceByMemo(inv.memoCode);
    assert(after.status === 'PAID', `expected PAID got ${after.status}`);
    assert(after.receivedAmount === '5.0', `expected received 5.0 got ${after.receivedAmount}`);
    assert(after.payments.length === 1, 'expected exactly 1 payment');
    return { expected: 'PAID', actual: `status=${after.status} received=${after.receivedAmount} payments=1` };
  });

  // Case 2: partial x2 from different payers, then completion
  await runCase(2, 'partial x2 different payers accumulate -> PARTIAL -> PAID', async (txs) => {
    const inv = await newInvoice({ merchant: 'MERCHANT1', amount: '8', customer: 'Partial Co' });
    txs.push(await send({ payer: 'PAYER1', to: roles.MERCHANT1.publicKey, amount: '3', memo: inv.memoCode }));
    txs.push(await send({ payer: 'PAYER2', to: roles.MERCHANT1.publicKey, amount: '4', memo: inv.memoCode }));
    await scanUntil(() => invoiceByMemo(inv.memoCode).status === 'PARTIAL', 'case2-partial');
    let after = invoiceByMemo(inv.memoCode);
    assert(after.status === 'PARTIAL', `expected PARTIAL got ${after.status}`);
    assert(after.receivedAmount === '7.0', `expected received 7.0 got ${after.receivedAmount}`);
    assert(after.payments.length === 2, `expected 2 payments got ${after.payments.length}`);
    assert(new Set(after.payments.map((p) => p.from)).size === 2, 'expected payments from 2 different payers');

    txs.push(await send({ payer: 'PAYER1', to: roles.MERCHANT1.publicKey, amount: '1', memo: inv.memoCode }));
    await scanUntil(() => invoiceByMemo(inv.memoCode).status === 'PAID', 'case2-paid');
    after = invoiceByMemo(inv.memoCode);
    assert(after.status === 'PAID', `expected PAID got ${after.status}`);
    assert(after.receivedAmount === '8.0', `expected received 8.0 got ${after.receivedAmount}`);
    return { expected: 'PARTIAL(7/8) then PAID(8/8)', actual: `status=${after.status} received=${after.receivedAmount} payments=3 payers=2` };
  });

  // Case 3: under
  await runCase(3, 'under-payment -> PARTIAL', async (txs) => {
    const inv = await newInvoice({ merchant: 'MERCHANT1', amount: '10', customer: 'Under Co' });
    txs.push(await send({ payer: 'PAYER1', to: roles.MERCHANT1.publicKey, amount: '9.9999999', memo: inv.memoCode }));
    await scanUntil(() => invoiceByMemo(inv.memoCode).status === 'PARTIAL', 'case3');
    const after = invoiceByMemo(inv.memoCode);
    assert(after.status === 'PARTIAL', `expected PARTIAL got ${after.status}`);
    assert(after.receivedAmount === '9.9999999', `expected 9.9999999 got ${after.receivedAmount}`);
    return { expected: 'PARTIAL', actual: `status=${after.status} received=${after.receivedAmount} of 10.0` };
  });

  // Case 4: over
  await runCase(4, 'over-payment -> OVERPAID', async (txs) => {
    const inv = await newInvoice({ merchant: 'MERCHANT2', amount: '2', customer: 'Over Co' });
    txs.push(await send({ payer: 'PAYER2', to: roles.MERCHANT2.publicKey, amount: '2.0000001', memo: inv.memoCode }));
    await scanUntil(() => invoiceByMemo(inv.memoCode).status === 'OVERPAID', 'case4');
    const after = invoiceByMemo(inv.memoCode);
    assert(after.status === 'OVERPAID', `expected OVERPAID got ${after.status}`);
    assert(after.receivedAmount === '2.0000001', `expected 2.0000001 got ${after.receivedAmount}`);
    return { expected: 'OVERPAID', actual: `status=${after.status} received=${after.receivedAmount} of 2.0` };
  });

  // Case 5: duplicate tx counted once (live re-observation from Horizon)
  await runCase(5, 'duplicate tx re-observed from Horizon -> counted once', async (txs) => {
    const inv = await newInvoice({ merchant: 'MERCHANT1', amount: '6', customer: 'Dup Co' });
    const wallet = roles.MERCHANT1.publicKey;
    const cursorBefore = store.getCursor(wallet);

    txs.push(await send({ payer: 'PAYER1', to: wallet, amount: '3', memo: inv.memoCode }));
    await scanUntil(() => invoiceByMemo(inv.memoCode).status === 'PARTIAL', 'case5-first');
    const afterFirst = invoiceByMemo(inv.memoCode);
    assert(afterFirst.receivedAmount === '3.0', `expected 3.0 got ${afterFirst.receivedAmount}`);
    assert(afterFirst.payments.length === 1, 'expected 1 payment after first scan');

    // Snapshot ALL invoice statuses, then rewind the cursor so the watcher
    // re-fetches the SAME transaction from Horizon, and scan again.
    const snapshot = store.listInvoices().map((i) => [i.memoCode, i.status, i.receivedAmount, i.payments.length]);
    store.setCursor(wallet, cursorBefore);
    let summary = null;
    for (let i = 0; i < 6; i++) {
      summary = await scanWallets(store, { horizonUrl: config.HORIZON_URL, logger: null });
      if (summary.duplicates >= 1) break;
      await sleep(4000);
    }
    assert(summary.duplicates >= 1, 'expected the re-observed tx to be counted as duplicate');

    const afterReplay = store.listInvoices().map((i) => [i.memoCode, i.status, i.receivedAmount, i.payments.length]);
    assert(JSON.stringify(snapshot) === JSON.stringify(afterReplay), 'invoice state changed after duplicate re-observation');
    const after = invoiceByMemo(inv.memoCode);
    assert(after.receivedAmount === '3.0' && after.payments.length === 1 && after.status === 'PARTIAL',
      `duplicate was double-counted: received=${after.receivedAmount} payments=${after.payments.length}`);
    return {
      expected: 'state unchanged, tx counted once',
      actual: `status=${after.status} received=${after.receivedAmount} payments=1 duplicates_skipped=${summary.duplicates}`,
    };
  });

  // Case 6: wrong memo
  await runCase(6, 'wrong memo -> UNMATCHED, invoice UNPAID', async (txs) => {
    const inv = await newInvoice({ merchant: 'MERCHANT1', amount: '7', customer: 'WrongMemo Co' });
    txs.push(await send({
      payer: 'PAYER1', to: roles.MERCHANT1.publicKey, amount: '7',
      memo: 'SF-NOPE99', // deliberately wrong
    }));
    await scanUntil(() => store.listUnmatchedTxIds().includes(txs[0].hash), 'case6');
    const after = invoiceByMemo(inv.memoCode);
    assert(after.status === 'UNPAID', `expected UNPAID got ${after.status}`);
    assert(after.payments.length === 0, 'payment must not attach to the invoice');
    assert(store.listUnmatchedTxIds().includes(txs[0].hash), 'tx must be listed as unmatched');
    return { expected: 'UNMATCHED / UNPAID', actual: `status=${after.status} unmatchedTx=${txs[0].hash.slice(0, 8)}…` };
  });

  // Case 7: multi-wallet
  await runCase(7, 'multi-wallet: right memo to wrong wallet -> UNMATCHED; right memo to right wallet -> PAID', async (txs) => {
    const invA = await newInvoice({ merchant: 'MERCHANT1', amount: '4', customer: 'WalletA Co' });
    const invB = await newInvoice({ merchant: 'MERCHANT2', amount: '4', customer: 'WalletB Co' });

    // invA's memo, but paid to merchant2's wallet.
    txs.push(await send({ payer: 'PAYER2', to: roles.MERCHANT2.publicKey, amount: '4', memo: invA.memoCode }));
    await scanUntil(() => store.listUnmatchedTxIds().includes(txs[0].hash), 'case7-wrongwallet');
    assert(invoiceByMemo(invA.memoCode).status === 'UNPAID', 'invA must stay UNPAID');
    assert(invoiceByMemo(invB.memoCode).status === 'UNPAID', 'invB must still be UNPAID');

    // invB's memo, paid to merchant2's wallet - correct.
    txs.push(await send({ payer: 'PAYER2', to: roles.MERCHANT2.publicKey, amount: '4', memo: invB.memoCode }));
    await scanUntil(() => invoiceByMemo(invB.memoCode).status === 'PAID', 'case7-rightwallet');
    assert(invoiceByMemo(invB.memoCode).status === 'PAID', 'invB must be PAID');
    assert(invoiceByMemo(invA.memoCode).status === 'UNPAID', 'invA must STILL be UNPAID');
    return {
      expected: 'A UNPAID, B PAID, 1 UNMATCHED',
      actual: `invA=${invoiceByMemo(invA.memoCode).status} invB=${invoiceByMemo(invB.memoCode).status} unmatchedTx=${txs[0].hash.slice(0, 8)}…`,
    };
  });

  // -- record ------------------------------------------------------------
  const passed = results.filter((r) => r.ok).length;
  const proofRecord = {
    runAt: new Date().toISOString(),
    network: 'TESTNET',
    horizon: config.HORIZON_URL,
    assetUsed: 'XLM (native)',
    note: 'USDC trustlines established; Circle testnet USDC faucet unavailable at run time, so live payments were made in XLM. USDC+issuer matching is covered by offline unit tests. See README for the honest labelling.',
    cases: results,
    passed,
    failed: results.length - passed,
  };
  fs.mkdirSync(path.dirname(PROOFS_PATH), { recursive: true });
  fs.writeFileSync(PROOFS_PATH, JSON.stringify(proofRecord, null, 2));

  console.log(`\n== Proof run: ${passed}/${results.length} cases passed ==`);
  console.log(`Wrote ${PROOFS_PATH}`);
  process.exitCode = passed === results.length ? 0 : 1;
}

// Latest paging token for a wallet's payments, or 'now' if there are none.
async function latestPagingToken(wallet) {
  const url = `${config.HORIZON_URL}/accounts/${wallet}/payments?order=desc&limit=1`;
  const res = await fetch(url, { headers: { Accept: 'application/hal+json' } });
  if (!res.ok) throw new Error(`cannot read payments cursor for ${wallet}: ${res.status}`);
  const body = await res.json();
  const recs = body._embedded?.records || [];
  return recs.length > 0 ? String(recs[0].paging_token) : 'now';
}

main().catch((err) => {
  console.error(`proof run failed: ${err.message}`);
  process.exit(1);
});
