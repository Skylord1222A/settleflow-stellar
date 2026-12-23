'use strict';
// Live Volume 2: 200 Stellar testnet USDC payments across mixed statuses.
// Sends 200 real USDC payments from PAYER1 to watched merchant wallets, then
// ingests them through the real Horizon watcher into a fresh temp store and
// asserts every status. Secrets come from .env and are never printed.
// Writes proofs/volume2.json with real transaction hashes.

const fs = require('fs');
const os = require('os');
const path = require('path');
const sdk = require('@stellar/stellar-sdk');
const config = require('../server/config');
const { Store } = require('../server/store');
const { createInvoice } = require('../server/invoices');
const { fromStroops, toStroops } = require('../server/money');
const { scanWallets } = require('../server/horizon');
const { parseEnvFile } = require('./lib/wallets');

const { Account, Asset, BASE_FEE, Keypair, Memo, Networks, Operation, TransactionBuilder } = sdk;
const ENV_PATH = path.join(process.cwd(), '.env');
const PROOF_PATH = path.join(process.cwd(), 'proofs', 'volume2.json');
const SEED = 20261224;
const HORIZON_URL = config.HORIZON_URL;

const COUNTS = {
  exact: 80,
  'multi-wallet': 20,
  partial: 40,
  over: 30,
  'wrong-memo': 30,
};

const KIND_ORDER = ['exact', 'multi-wallet', 'partial', 'over', 'wrong-memo'];

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function makeRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Deterministic 0.05-0.09 USDC payment amounts in stroops (500_000-900_000).
function planCases(seed = SEED) {
  const rng = makeRng(seed);
  const cases = [];
  let index = 0;
  for (const kind of KIND_ORDER) {
    const count = COUNTS[kind];
    for (let i = 0; i < count; i++) {
      const stroops = 500_000n + BigInt(Math.floor(rng() * 400_001));
      cases.push({
        index,
        kind,
        merchant: kind === 'multi-wallet' ? 'MERCHANT2' : 'MERCHANT1',
        amount: fromStroops(stroops),
        amountStroops: stroops,
        expected: {
          exact: 'PAID',
          'multi-wallet': 'PAID',
          partial: 'PARTIAL',
          over: 'OVERPAID',
          'wrong-memo': 'UNMATCHED',
        }[kind],
      });
      index += 1;
    }
  }
  return cases;
}

function planSummary(cases) {
  const kindCounts = {};
  const statusCounts = {};
  let totalStroops = 0n;
  for (const c of cases) {
    kindCounts[c.kind] = (kindCounts[c.kind] || 0) + 1;
    statusCounts[c.expected] = (statusCounts[c.expected] || 0) + 1;
    totalStroops += c.amountStroops;
  }
  return {
    caseCount: cases.length,
    kindCounts,
    statusCounts,
    totalUsdc: fromStroops(totalStroops),
    totalStroops,
  };
}

function balanceOf(account, asset) {
  const bal = (account.balances || []).find((b) => (
    asset === 'XLM'
      ? b.asset_type === 'native'
      : b.asset_code === asset.code && b.asset_issuer === asset.issuer
  ));
  return bal ? String(bal.balance) : '0';
}

async function fetchLatestCursor(horizonUrl, wallet) {
  const url = new URL(`${horizonUrl.replace(/\/$/, '')}/accounts/${wallet}/payments`);
  url.searchParams.set('order', 'desc');
  url.searchParams.set('limit', '1');
  url.searchParams.set('join', 'transactions');
  const res = await fetch(url, { headers: { Accept: 'application/hal+json' } });
  if (!res.ok) throw new Error(`Horizon cursor fetch ${res.status} for ${wallet}`);
  const page = await res.json();
  const first = page._embedded?.records?.[0];
  return first?.paging_token || null;
}

async function submitWithRetry(server, tx, hash) {
  let lastErr;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      return await server.submitTransaction(tx);
    } catch (err) {
      lastErr = err;
      // If the tx actually landed, treat it as success.
      try {
        const existing = await server.transactions().transaction(hash).call();
        if (existing && existing.successful === true) return existing;
      } catch { /* not found yet */ }
      const status = err?.response?.status || err?.status || 0;
      if (status === 429 || status >= 500 || !status) {
        await sleep(1000 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

async function main() {
  const env = parseEnvFile(ENV_PATH);
  const payerSecret = env.PAYER1_SECRET;
  if (!payerSecret) throw new Error('.env is missing PAYER1_SECRET');
  const payerKp = Keypair.fromSecret(payerSecret);
  const payerPub = payerKp.publicKey();
  const merchant1 = env.MERCHANT1_PUBLIC;
  const merchant2 = env.MERCHANT2_PUBLIC;
  if (!merchant1 || !merchant2) throw new Error('.env is missing MERCHANT1_PUBLIC or MERCHANT2_PUBLIC');
  const usdcAsset = new Asset('USDC', config.USDC_ISSUER);
  const usdcSpec = { code: 'USDC', issuer: config.USDC_ISSUER };
  const horizon = new sdk.Horizon.Server(HORIZON_URL);

  const cases = planCases(SEED);
  const plan = planSummary(cases);
  if (cases.length !== 200) throw new Error(`expected 200 cases, got ${cases.length}`);

  console.log('== SettleFlow Volume 2: 200 live Stellar testnet USDC payments ==');
  console.log(`  Payer: ${payerPub}`);
  console.log(`  Planned: ${cases.length} payments, total ${plan.totalUsdc} USDC`);
  console.log(`  Mix: ${JSON.stringify(plan.statusCounts)}`);

  const payerAccountBefore = await horizon.loadAccount(payerPub);
  const usdcBefore = balanceOf(payerAccountBefore, usdcSpec);
  const xlmBefore = balanceOf(payerAccountBefore, 'XLM');
  console.log(`  Payer before: ${usdcBefore} USDC, ${xlmBefore} XLM`);

  // Preflight guards: stop before any transaction if balances are insufficient.
  if (toStroops(usdcBefore) < plan.totalStroops) {
    throw new Error(`insufficient PAYER1 USDC balance: need ${plan.totalUsdc} USDC, have ${usdcBefore} USDC (short ${fromStroops(plan.totalStroops - toStroops(usdcBefore))} USDC)`);
  }
  if (toStroops(xlmBefore) < toStroops('1.0000000')) {
    throw new Error(`insufficient PAYER1 XLM balance for fees/reserve: need at least 1.0 XLM, have ${xlmBefore} XLM`);
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-volume2-'));
  const store = new Store(path.join(tmp, 'store.json'));
  store.addWallet(merchant1);
  store.addWallet(merchant2);

  // Set cursors to the latest existing payment before sending so only this
  // live volume's 200 payments are ingested.
  for (const w of [merchant1, merchant2]) {
    const cursor = await fetchLatestCursor(HORIZON_URL, w);
    if (cursor) store.setCursor(w, cursor);
  }

  const run = [];
  let failed = 0;
  try {
    const account = await horizon.loadAccount(payerPub);
    // Build case metadata + invoices before sending anything.
    for (const c of cases) {
      const receivingWallet = c.merchant === 'MERCHANT2' ? merchant2 : merchant1;
      let invoice = null;
      let memo;
      if (c.kind === 'partial') {
        invoice = createInvoice(store, {
          customer: `Volume2 Partial ${c.index}`,
          amount: '0.5',
          asset: 'USDC',
          dueDate: '2026-12-31',
          receivingWallet,
        }, { usdcIssuer: config.USDC_ISSUER });
        memo = invoice.memoCode;
      } else if (c.kind === 'over') {
        invoice = createInvoice(store, {
          customer: `Volume2 Over ${c.index}`,
          amount: '0.02',
          asset: 'USDC',
          dueDate: '2026-12-31',
          receivingWallet,
        }, { usdcIssuer: config.USDC_ISSUER });
        memo = invoice.memoCode;
      } else if (c.kind === 'wrong-memo') {
        invoice = createInvoice(store, {
          customer: `Volume2 WrongMemo ${c.index}`,
          amount: '0.5',
          asset: 'USDC',
          dueDate: '2026-12-31',
          receivingWallet,
        }, { usdcIssuer: config.USDC_ISSUER });
        memo = `SF-WRG${String(c.index).padStart(3, '0')}`;
        if (memo === invoice.memoCode) throw new Error('wrong memo collided with invoice memo');
      } else {
        invoice = createInvoice(store, {
          customer: `Volume2 ${c.kind} ${c.index}`,
          amount: c.amount,
          asset: 'USDC',
          dueDate: '2026-12-31',
          receivingWallet,
        }, { usdcIssuer: config.USDC_ISSUER });
        memo = invoice.memoCode;
      }
      c.invoice = invoice;
      c.receivingWallet = receivingWallet;
      c.memo = memo;
    }

    // Send 200 real payments, one transaction per case (distinct tx hashes).
    for (const c of cases) {
      const tx = new TransactionBuilder(account, {
        fee: BASE_FEE,
        networkPassphrase: Networks.TESTNET,
      })
        .addOperation(Operation.payment({
          destination: c.receivingWallet,
          asset: usdcAsset,
          amount: c.amount,
        }))
        .addMemo(Memo.text(c.memo))
        .setTimeout(60)
        .build();
      tx.sign(payerKp);
      const expectedHash = Buffer.from(tx.hash()).toString('hex');
      const res = await submitWithRetry(horizon, tx, expectedHash);
      const txHash = res.hash || expectedHash;
      const ledger = res.ledger ?? res.ledger_attr ?? null;
      run.push({
        index: c.index,
        kind: c.kind,
        merchant: c.merchant,
        memoCode: c.invoice.memoCode,
        invoiceAmount: c.invoice.amount,
        amount: c.amount,
        memo: c.memo,
        expected: c.expected,
        txHash,
        ledger,
        invoice: c.invoice,
        case: c,
      });
      if ((c.index + 1) % 25 === 0 || c.index === cases.length - 1) {
        console.log(`  sent ${c.index + 1}/${cases.length} (last tx ${txHash.slice(0, 12)}...)`);
      }
    }

    // Ingest through the real Horizon watcher until all 200 are seen.
    console.log('  ingesting via Horizon watcher...');
    const deadline = Date.now() + 180000;
    let scans = 0;
    let summary = null;
    while (store.listPayments().length < 200 && Date.now() < deadline) {
      summary = await scanWallets(store, { horizonUrl: HORIZON_URL, logger: null });
      scans += 1;
      if (summary.errors.length > 0) {
        console.log(`  scan ${scans} errors: ${summary.errors.map((e) => e.message).join('; ')}`);
      }
      if (store.listPayments().length < 200) await sleep(1500);
    }
    const finalScan = await scanWallets(store, { horizonUrl: HORIZON_URL, logger: null });
    console.log(`  watcher scans: ${scans + 1}, stored payments: ${store.listPayments().length}`);

    // Verify each case against the persisted store.
    const actualStatusCounts = {};
    const resultCases = [];
    for (const r of run) {
      const inv = store.getInvoiceByMemo(r.memoCode);
      let actual;
      let ok;
      if (r.kind === 'wrong-memo') {
        const unmatched = store.listUnmatchedTxIds().includes(r.txHash);
        ok = unmatched
          && inv.status === 'UNPAID'
          && inv.receivedAmount === '0.0'
          && inv.payments.length === 0;
        actual = unmatched ? 'UNMATCHED' : 'MISSING';
      } else {
        ok = inv.status === r.expected
          && inv.payments.length === 1
          && inv.payments[0].txId === r.txHash
          && inv.receivedAmount === r.amount;
        actual = inv.status;
      }
      actualStatusCounts[actual] = (actualStatusCounts[actual] || 0) + 1;
      if (!ok) failed += 1;
      resultCases.push({
        index: r.index,
        kind: r.kind,
        merchant: r.merchant,
        memoCode: r.memoCode,
        invoiceAmount: r.invoiceAmount,
        amount: r.amount,
        memo: r.memo,
        expected: r.expected,
        txHash: r.txHash,
        ledger: r.ledger,
        actual,
        invoiceStatus: inv.status,
        invoiceReceived: inv.receivedAmount,
        ok,
      });
    }

    const payerAccountAfter = await horizon.loadAccount(payerPub);
    const usdcAfter = balanceOf(payerAccountAfter, usdcSpec);
    const actualSpentStroops = toStroops(usdcBefore) - toStroops(usdcAfter);
    const spentMatches = actualSpentStroops === plan.totalStroops;
    if (!spentMatches) failed += 1;
    // Re-scan must not double-credit anything.
    const storedBeforeRescan = store.listPayments().length;
    const rescanned = await scanWallets(store, { horizonUrl: HORIZON_URL, logger: null });
    const rescanNoop = store.listPayments().length === storedBeforeRescan
      && storedBeforeRescan === 200;
    if (!rescanNoop) failed += 1;

    const proof = {
      runAt: new Date().toISOString(),
      network: 'TESTNET',
      volume2: {
        summary: {
          livePayments: cases.length,
          liveStatusCounts: actualStatusCounts,
          plannedUsdc: plan.totalUsdc,
          actualUsdcSpent: fromStroops(actualSpentStroops),
          failed,
        },
      },
      live: {
        label: 'testnet USDC (test token, issuer GBBD47IF...FLA5)',
        network: 'TESTNET',
        horizon: HORIZON_URL,
        usdcIssuer: config.USDC_ISSUER,
        payer: payerPub,
        paymentCount: cases.length,
        amountRange: '0.05 - 0.09 USDC each',
        plannedTotalUsdc: plan.totalUsdc,
        actualUsdcSpent: fromStroops(actualSpentStroops),
        payerUsdcBefore: usdcBefore,
        payerUsdcAfter: usdcAfter,
        statusCounts: actualStatusCounts,
        expectedStatusCounts: plan.statusCounts,
        kindCounts: plan.kindCounts,
        allPassed: failed === 0 && resultCases.every((c) => c.ok),
        rescanNoop: {
          storedBefore: storedBeforeRescan,
          storedAfter: store.listPayments().length,
          duplicatePaymentsAdded: rescanned.duplicates,
          checked: finalScan.checked,
        },
        cases: resultCases,
      },
    };
    fs.mkdirSync(path.dirname(PROOF_PATH), { recursive: true });
    fs.writeFileSync(PROOF_PATH, `${JSON.stringify(proof, null, 2)}\n`);
    console.log(`  spent ${fromStroops(actualSpentStroops)} USDC (${usdcBefore} -> ${usdcAfter})`);
    console.log(`  status counts: ${JSON.stringify(actualStatusCounts)}`);
    console.log(`  proof written: ${PROOF_PATH}`);
    console.log(`  result: ${resultCases.filter((c) => c.ok).length}/${cases.length} passed, failed=${failed}, allPassed=${proof.live.allPassed}`);
    if (!proof.live.allPassed) process.exitCode = 1;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`FATAL: ${err.message}`);
    process.exitCode = 1;
  });
}

module.exports = { COUNTS, KIND_ORDER, SEED, planCases, planSummary };
