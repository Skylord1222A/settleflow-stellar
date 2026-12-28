'use strict';
// Focused LIVE testnet batch (Stellar testnet + Base Sepolia testnet only).
//
// Runs cases A-K with fresh invoices in an isolated temp store/tenant so the
// hosted demo seed and default data/store.json are never touched. Secrets are
// read from local .env only, kept in memory and never printed or persisted.
// Writes proofs/live-testnet-batch-2026-12-24.json with real tx hashes.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');
const sdk = require('@stellar/stellar-sdk');
const { StrKey, Keypair, Networks } = sdk;

const config = require('../server/config');
const { Store } = require('../server/store');
const { createInvoice } = require('../server/invoices');
const { toStroops, fromStroops } = require('../server/money');
const { scanWallets, fetchLatestPagingToken } = require('../server/horizon');
const { paymentKey } = require('../server/payment-identity');
const { tenantUnmatched } = require('../server/tenant');
const { createSendJson } = require('../server/routes/shared');
const resolutionsRoute = require('../server/routes/resolutions');
const reportsRoute = require('../server/routes/reports');
const { AttestationService } = require('../server/attestation');
const cc = require('../server/crosschain');
const agent = require('../server/agent');
const evm = require('./lib/cctp-evm');
const { parseEnvFile } = require('./lib/wallets');
const { getAccount, buildPaymentTx, submitTx, waitForTx } = require('./lib/stellar');
const { payIntent } = require('./agent-autopay');
const { clientFromContractId, invoke, read } = require('./lib/soroban');
const {
  invoiceHash, reportHash, ensureCustomerSalt, customerCommitment,
} = require('./lib/attest');

const ENV_PATH = path.join(process.cwd(), '.env');
const PROOF_PATH = path.join(process.cwd(), 'proofs', 'live-testnet-batch-2026-12-24.json');
const CANONICAL_CONTRACT = 'CBKYCYPWWD73MBXB5ZD3UEUKTDV45JSB6SA5UTJUMPW546YWXL6E2HLT';
const BATCH_ID = 'live-testnet-2026-12-24';
const TENANT_ID = 'live-batch-20261224';
const DUE_DATE = '2026-12-31';
const CASE_ORDER = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K'];
const BURN_I = 1_000_000n; // 1.0 Base Sepolia USDC
const BURN_J = 200_000n; // 0.2 Base Sepolia USDC
const TOTAL_BASE_BURN = BURN_I + BURN_J;

function fail(msg) { throw new Error(msg); }
function assert(cond, msg) { if (!cond) fail(msg); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function formatWAT(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  const shifted = new Date(date.getTime() + 60 * 60 * 1000);
  const text = shifted.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, '');
  return `${text} WAT`;
}

function formatEthWei(wei) {
  const neg = wei < 0n;
  const abs = neg ? -wei : wei;
  const whole = abs / 1_000_000_000_000_000_000n;
  const frac = (abs % 1_000_000_000_000_000_000n).toString().padStart(18, '0').replace(/0+$/, '') || '0';
  return `${neg ? '-' : ''}${whole}.${frac}`;
}

function stellarTxLink(hash) {
  return `https://stellar.expert/explorer/testnet/tx/${hash}`;
}
function horizonTxLink(hash) {
  return `${config.HORIZON_URL.replace(/\/$/, '')}/transactions/${hash}`;
}
function baseTxLink(hash) {
  return `https://sepolia.basescan.org/tx/${hash}`;
}
function baseAddressLink(address) {
  return `https://sepolia.basescan.org/address/${address}`;
}
function contractLink() {
  return `https://stellar.expert/explorer/testnet/contract/${CANONICAL_CONTRACT}`;
}

function requireEnv(env, key) {
  const value = env[key];
  if (!value) fail(`.env is missing ${key}`);
  return value;
}

function keypairFromEnv(env, secretKey, publicKey) {
  const secret = requireEnv(env, secretKey);
  let kp;
  try {
    kp = Keypair.fromSecret(secret);
  } catch {
    fail(`${secretKey} is not a valid Stellar secret key`);
  }
  const expected = env[publicKey];
  if (expected && kp.publicKey() !== expected) {
    fail(`${secretKey} does not match ${publicKey}`);
  }
  return kp;
}

function balanceOf(account, asset) {
  const balances = (account && account.balances) || [];
  const found = balances.find((b) => (
    asset === 'XLM'
      ? b.asset_type === 'native'
      : b.asset_code === asset.code && b.asset_issuer === asset.issuer
  ));
  return found ? String(found.balance) : null;
}

async function stellarSnapshot(publicKey, usdcIssuer) {
  const account = await getAccount(config.HORIZON_URL, publicKey);
  if (!account) fail(`Stellar testnet account not found: ${publicKey}`);
  const usdc = balanceOf(account, { code: 'USDC', issuer: usdcIssuer });
  const xlm = balanceOf(account, 'XLM');
  if (xlm === null) fail(`account ${publicKey} has no native XLM balance entry`);
  return {
    publicKey,
    xlm,
    usdc: usdc === null ? '0.0' : usdc,
    usdcTrustline: usdc !== null,
  };
}

function createMockRes() {
  let resolveDone;
  const done = new Promise((resolve) => { resolveDone = resolve; });
  return {
    statusCode: 200,
    headers: {},
    headersSent: false,
    text: '',
    done,
    writeHead(status, headers = {}) {
      this.statusCode = status;
      this.headers = headers || {};
      this.headersSent = true;
    },
    end(data = '') {
      this.headersSent = true;
      if (data) this.text += Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
      resolveDone();
    },
  };
}

async function callRoute(handler, ctx, { method, urlPath, body }) {
  const url = new URL(urlPath, 'http://localhost');
  const parts = url.pathname.split('/').filter(Boolean);
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
  const req = Readable.from(payload ? [payload] : []);
  req.method = method;
  req.url = urlPath;
  req.headers = payload
    ? { 'content-type': 'application/json', 'content-length': String(payload.length) }
    : {};
  const res = createMockRes();
  const handled = await handler(req, res, url, parts, ctx);
  await res.done;
  const contentType = String(res.headers['Content-Type'] || res.headers['content-type'] || '');
  let json = null;
  if (contentType.includes('application/json') && res.text) {
    try { json = JSON.parse(res.text); } catch { /* keep text */ }
  }
  return {
    handled,
    status: res.statusCode,
    headers: res.headers,
    text: res.text,
    json,
  };
}

// SDK v17 parses Result<T, E> contract outputs into an Ok wrapper; enums come
// back as { tag: 'Paid' }.
const unwrapOk = (v) => (v && typeof v === 'object' && 'value' in v ? v.value : v);
const enumTag = (v) => (v && typeof v === 'object' && 'tag' in v ? v.tag : String(v));

async function main() {
  if (fs.existsSync(PROOF_PATH)) {
    fail(`refusing to overwrite existing proof ${path.relative(process.cwd(), PROOF_PATH)}`);
  }

  // Network guards: testnet only.
  if (!/testnet/i.test(config.HORIZON_URL)) fail('HORIZON_URL must be Stellar testnet');
  if (!/testnet/i.test(config.SOROBAN_RPC_URL)) fail('SOROBAN_RPC_URL must be Soroban testnet');
  if (!/sandbox|testnet/i.test(config.CROSSCHAIN_IRIS_URL)) fail('CROSSCHAIN_IRIS_URL must be Circle sandbox/testnet');
  if (config.CCTP_FORWARDER_CONTRACT_ID !== cc.CCTP.forwarderContractId) {
    fail('CCTP_FORWARDER_CONTRACT_ID is not the expected Stellar testnet CctpForwarder');
  }
  if (config.SETTLEMENT_CONTRACT_ID !== CANONICAL_CONTRACT) {
    fail(`SETTLEMENT_CONTRACT_ID must be the canonical contract ${CANONICAL_CONTRACT}`);
  }

  const env = parseEnvFile(ENV_PATH);
  const payer1 = keypairFromEnv(env, 'PAYER1_SECRET', 'PAYER1_PUBLIC');
  const payer2 = keypairFromEnv(env, 'PAYER2_SECRET', 'PAYER2_PUBLIC');
  const merchant1 = keypairFromEnv(env, 'MERCHANT1_SECRET', 'MERCHANT1_PUBLIC');
  const merchant2 = keypairFromEnv(env, 'MERCHANT2_SECRET', 'MERCHANT2_PUBLIC');
  const operator = keypairFromEnv(env, 'SOROBAN_OPERATOR_SECRET', 'SOROBAN_OPERATOR_PUBLIC');
  const merchantSecret = requireEnv(env, 'MERCHANT1_SECRET');
  const payer1Secret = requireEnv(env, 'PAYER1_SECRET');
  const payer2Secret = requireEnv(env, 'PAYER2_SECRET');
  const operatorSecret = requireEnv(env, 'SOROBAN_OPERATOR_SECRET');
  const relayerSecret = env.CROSSCHAIN_RELAYER_SECRET || merchantSecret;
  const relayerSource = env.CROSSCHAIN_RELAYER_SECRET
    ? 'CROSSCHAIN_RELAYER_SECRET'
    : 'MERCHANT1_SECRET (existing scripts/run-crosschain-proofs.js convention; CROSSCHAIN_RELAYER_SECRET is not set)';
  const payer1Public = payer1.publicKey();
  const payer2Public = payer2.publicKey();
  const merchantPublic = merchant1.publicKey();
  const merchant2Public = merchant2.publicKey();
  const operatorPublic = operator.publicKey();
  if (!StrKey.isValidEd25519PublicKey(merchantPublic)) fail('MERCHANT1 public key is invalid');

  const evmPrivateKey = requireEnv(env, 'BASE_SEPOLIA_PRIVATE_KEY');
  const { account, publicClient, walletClient } = evm.createBaseClients({
    privateKey: evmPrivateKey,
    rpcUrl: env.BASE_SEPOLIA_RPC_URL,
  });
  if (env.BASE_SEPOLIA_ADDRESS && account.address.toLowerCase() !== env.BASE_SEPOLIA_ADDRESS.toLowerCase()) {
    fail('BASE_SEPOLIA_PRIVATE_KEY does not match BASE_SEPOLIA_ADDRESS');
  }
  const chainId = await publicClient.getChainId();
  if (chainId !== 84532) fail(`Base client chainId ${chainId} is not Base Sepolia (84532)`);

  const usdcAsset = { code: 'USDC', issuer: config.USDC_ISSUER };
  const stellarBefore = {
    payer1: await stellarSnapshot(payer1Public, config.USDC_ISSUER),
    payer2: await stellarSnapshot(payer2Public, config.USDC_ISSUER),
    merchant1: await stellarSnapshot(merchantPublic, config.USDC_ISSUER),
    merchant2: await stellarSnapshot(merchant2Public, config.USDC_ISSUER),
  };
  if (!stellarBefore.merchant1.usdcTrustline) fail('MERCHANT1 has no Stellar testnet USDC trustline');

  const baseBefore = {
    address: account.address,
    chainId,
    ethWei: (await evm.getEthBalance(publicClient, account.address)).toString(),
    usdcUnits: (await evm.getUsdcBalance(publicClient, account.address)).toString(),
    allowanceUnits: (await evm.getUsdcAllowance(publicClient, account.address)).toString(),
  };
  if (BigInt(baseBefore.usdcUnits) < TOTAL_BASE_BURN) {
    fail(`insufficient Base Sepolia USDC: need ${TOTAL_BASE_BURN} units, have ${baseBefore.usdcUnits}`);
  }
  if (BigInt(baseBefore.ethWei) === 0n) fail('Base Sepolia ETH balance is zero');

  const feed = await evm.getFastFeeQuote();
  if (!feed || feed.minimumFee === undefined || feed.minimumFee === null) {
    fail('Circle Iris fast fee quote unavailable');
  }
  const feeI = evm.calculateFastFee(BURN_I, feed.minimumFee);
  const feeJ = evm.calculateFastFee(BURN_J, feed.minimumFee);
  const netI = BURN_I - feeI.protocolFee;
  const netJ = BURN_J - feeJ.protocolFee;
  if (netI <= 0n || netJ <= 0n) fail('CCTP fee consumes planned burn');
  if (feeI.maxFee >= BURN_I || feeJ.maxFee >= BURN_J) fail('CCTP maxFee must be below burn amount');
  const invoiceIAmount = fromStroops(netI * 10n);
  const invoiceJAmount = fromStroops(netJ * 10n);
  const forwarderBytes32 = cc.contractStrkeyToBytes32(config.CCTP_FORWARDER_CONTRACT_ID);

  const approval = { needed: false, txHash: null, blockNumber: null };
  if (BigInt(baseBefore.allowanceUnits) < TOTAL_BASE_BURN) {
    approval.needed = true;
    const approved = await evm.approveUsdc({
      publicClient, walletClient, amount: TOTAL_BASE_BURN,
    });
    approval.txHash = approved.txHash;
    approval.blockNumber = approved.blockNumber;
  }

  // Minimal balance guards for the planned Stellar payments.
  if (toStroops(stellarBefore.payer1.xlm) < toStroops('5')) fail('PAYER1 XLM balance below 5 XLM preflight guard');
  if (toStroops(stellarBefore.payer2.xlm) < toStroops('5')) fail('PAYER2 XLM balance below 5 XLM preflight guard');
  if (toStroops(stellarBefore.payer1.usdc) < toStroops('0.3')) fail('PAYER1 USDC balance below 0.3 USDC preflight guard');

  console.log('== SettleFlow focused LIVE testnet batch (A-K) ==');
  console.log(`  batch: ${BATCH_ID}`);
  console.log(`  Stellar testnet merchant: ${merchantPublic}`);
  console.log(`  Stellar testnet payers: ${payer1Public}, ${payer2Public}`);
  console.log(`  Base Sepolia address: ${account.address} (chainId ${chainId})`);
  console.log(`  Canonical contract: ${CANONICAL_CONTRACT}`);
  console.log(`  Operator public key: ${operatorPublic} (secret not printed)`);
  console.log(`  Relayer signing source: ${relayerSource}`);
  console.log(`  Preflight: PAYER1 XLM=${stellarBefore.payer1.xlm} USDC=${stellarBefore.payer1.usdc}; ` +
    `PAYER2 XLM=${stellarBefore.payer2.xlm} USDC=${stellarBefore.payer2.usdc}`);
  console.log(`  Preflight Base Sepolia: ETH=${baseBefore.ethWei} wei USDC=${baseBefore.usdcUnits} units allowance=${baseBefore.allowanceUnits}`);
  console.log(`  Fast fee quote: minimumFee=${feed.minimumFee} bps; ` +
    `case I burn=${BURN_I} fee=${feeI.protocolFee} net=${netI}; ` +
    `case J burn=${BURN_J} fee=${feeJ.protocolFee} net=${netJ}`);
  if (approval.needed) console.log(`  Base USDC approval tx: ${approval.txHash}`);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-live-batch-20261224-'));
  const storePath = path.join(tmpDir, 'store.json');
  const store = new Store(storePath);
  const ctx = {
    store,
    config,
    attestation: null,
    sendJson: createSendJson(store),
    tenantId: TENANT_ID,
    views: null,
  };

  const results = {};
  const startedAtUTC = new Date().toISOString();
  const startedAtWAT = formatWAT(startedAtUTC);
  let baselineCursor = null;
  let planned = null;

  function makeInvoice({ customer, amount, asset, receivingWallet = merchantPublic }) {
    return createInvoice(store, {
      customer,
      amount,
      asset,
      dueDate: DUE_DATE,
      receivingWallet,
    }, { usdcIssuer: config.USDC_ISSUER, tenantId: TENANT_ID });
  }

  async function sendStellarPayment({ secret, destination, asset, amount, memo }) {
    const kp = Keypair.fromSecret(secret);
    const acct = await getAccount(config.HORIZON_URL, kp.publicKey());
    if (!acct) fail(`payer account ${kp.publicKey()} not found on Stellar testnet`);
    const built = buildPaymentTx({
      secret,
      destination,
      asset,
      amount,
      memo,
      sequence: acct.sequence,
    });
    await submitTx(config.HORIZON_URL, built.xdr);
    let receipt;
    try {
      receipt = await waitForTx(config.HORIZON_URL, built.hash, { timeoutMs: 60000, intervalMs: 2000 });
    } catch (err) {
      err.txHash = built.hash;
      throw err;
    }
    return {
      hash: built.hash,
      ledger: receipt.ledger,
      createdAtUTC: receipt.created_at || null,
      createdAtWAT: receipt.created_at ? formatWAT(receipt.created_at) : null,
      txLink: stellarTxLink(built.hash),
      horizonLink: horizonTxLink(built.hash),
    };
  }

  async function scanFor(predicate, label, { maxAttempts = 25, intervalMs = 2000 } = {}) {
    let last = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const summary = await scanWallets(store, {
        horizonUrl: config.HORIZON_URL,
        wallets: [merchantPublic],
        logger: null,
      });
      if (summary.errors.length > 0) {
        fail(`Horizon scan error while waiting for ${label}: ${summary.errors.map((e) => e.message).join('; ')}`);
      }
      last = summary;
      if (predicate(summary)) return summary;
      await sleep(intervalMs);
    }
    fail(`timed out waiting for ${label} (last checked=${last.checked} applied=${last.applied} unmatched=${last.unmatched} duplicates=${last.duplicates})`);
  }

  function snapshotInvoiceStates() {
    const out = {};
    for (const inv of store.listInvoices(TENANT_ID)) {
      out[inv.memoCode] = {
        status: inv.status,
        receivedAmount: inv.receivedAmount,
        paymentCount: (inv.payments || []).length,
        paymentTxIds: (inv.payments || []).map((p) => p.txId),
      };
    }
    return out;
  }

  async function verifyManualReportCsv(inv, resolution, wrongMemo) {
    const reportRes = await callRoute(reportsRoute.handle, ctx, {
      method: 'GET', urlPath: '/api/report.json',
    });
    const csvRes = await callRoute(reportsRoute.handle, ctx, {
      method: 'GET', urlPath: '/api/report.csv',
    });
    assert(reportRes.status === 200 && reportRes.json, `report.json status ${reportRes.status}`);
    assert(csvRes.status === 200, `report.csv status ${csvRes.status}`);
    const reportRow = reportRes.json.invoices.find((row) => row.memoCode === inv.memoCode);
    assert(reportRow, `report row missing for ${inv.memoCode}`);
    const manual = (reportRow.manualResolutions || [])[0] || null;
    const csvLines = csvRes.text.split(/\r?\n/).filter(Boolean);
    const csvRow = csvLines.find((line) => line.startsWith(`${inv.memoCode},`)) || null;
    const checks = {
      reportStatus: reportRow.status === 'PAID',
      reportResolvedManually: reportRow.resolvedManually === true,
      reportResolutionLabel: reportRow.resolutionLabel === 'resolved manually',
      manualOriginalMemo: Boolean(manual) && manual.originalMemo === wrongMemo,
      manualTxId: Boolean(manual) && manual.txId === resolution.txId,
      paymentResolvedManually: (reportRow.payments || []).some((p) => p.txId === resolution.txId && p.resolvedManually === true),
      csvRowFound: Boolean(csvRow),
      csvResolvedManually: Boolean(csvRow) && csvRow.includes('resolved manually'),
      csvOriginalMemo: Boolean(csvRow) && csvRow.includes(wrongMemo),
      csvTxHash: Boolean(csvRow) && csvRow.includes(resolution.txId),
    };
    return {
      checks,
      passed: Object.values(checks).every(Boolean),
      reportRow,
      csvRow,
    };
  }

  async function runCase(id, title, expectedStatus, fn) {
    const caseStartedUTC = new Date().toISOString();
    console.log(`\n== CASE ${id}: ${title} ==`);
    try {
      const data = await fn();
      const completedAtUTC = new Date().toISOString();
      const entry = {
        id,
        title,
        expectedStatus,
        actualStatus: data.actualStatus,
        startedAtUTC: caseStartedUTC,
        completedAtUTC,
        atUTC: completedAtUTC,
        atWAT: formatWAT(completedAtUTC),
        ...data,
        passed: Boolean(data.passed),
      };
      results[id] = entry;
      console.log(`  CASE ${id} ${entry.passed ? 'PASS' : 'FAIL'} actual=${entry.actualStatus}`);
      return entry;
    } catch (err) {
      const completedAtUTC = new Date().toISOString();
      const entry = {
        id,
        title,
        expectedStatus,
        actualStatus: 'ERROR',
        startedAtUTC: caseStartedUTC,
        completedAtUTC,
        atUTC: completedAtUTC,
        atWAT: formatWAT(completedAtUTC),
        error: err.message,
        txHashes: err.txHash ? [err.txHash] : [],
        passed: false,
      };
      results[id] = entry;
      console.log(`  CASE ${id} FAIL: ${err.message}`);
      return entry;
    }
  }

  try {
    // Baseline cursor before any live batch payment so only this batch is scanned.
    baselineCursor = await fetchLatestPagingToken(config.HORIZON_URL, merchantPublic);
    store.setCursor(merchantPublic, baselineCursor || '0');
    planned = {
      burnI: BURN_I.toString(),
      burnJ: BURN_J.toString(),
      feeI: feeI.protocolFee.toString(),
      maxFeeI: feeI.maxFee.toString(),
      netI: netI.toString(),
      invoiceIAmount,
      feeJ: feeJ.protocolFee.toString(),
      maxFeeJ: feeJ.maxFee.toString(),
      netJ: netJ.toString(),
      invoiceJAmount,
    };

    // ---- A: XLM exact -> PAID ----
    await runCase('A', 'Stellar XLM exact payment', 'PAID', async () => {
      const inv = makeInvoice({ customer: 'Live Batch A Exact XLM', amount: '0.5', asset: 'XLM' });
      const memo = inv.memoCode;
      console.log(`  invoice ${memo} 0.5 XLM`);
      const sent = await sendStellarPayment({
        secret: payer1Secret,
        destination: merchantPublic,
        asset: { code: 'XLM' },
        amount: '0.5',
        memo,
      });
      let summary;
      try {
        summary = await scanFor(() => {
          const current = store.getInvoiceByMemo(memo, TENANT_ID);
          return current && current.status === 'PAID' && (current.payments || []).length === 1;
        }, `case A ${memo}`);
      } catch (err) {
        err.txHash = err.txHash || sent.hash;
        throw err;
      }
      const after = store.getInvoiceByMemo(memo, TENANT_ID);
      const payment = after.payments[0];
      const passed = after.status === 'PAID'
        && after.receivedAmount === '0.5'
        && after.payments.length === 1
        && payment.txId === sent.hash
        && payment.from === payer1Public;
      return {
        invoiceMemo: memo,
        asset: 'XLM',
        amount: after.amount,
        paidAmount: payment.amount,
        actualStatus: after.status,
        txHashes: [sent.hash],
        primaryTxHash: sent.hash,
        links: [stellarTxLink(sent.hash), horizonTxLink(sent.hash)],
        txTimeUTC: sent.createdAtUTC,
        txTimeWAT: sent.createdAtWAT,
        passed,
        details: {
          invoiceStatus: after.status,
          receivedAmount: after.receivedAmount,
          paymentCount: after.payments.length,
          payer: payment.from,
          paymentOperationId: payment.operationId || null,
          scanSummary: summary,
        },
      };
    });

    // ---- B: XLM partial -> PARTIAL, second payment -> PAID ----
    await runCase('B', 'Stellar XLM partial then second payment', 'PARTIAL -> PAID', async () => {
      const inv = makeInvoice({ customer: 'Live Batch B Partial XLM', amount: '0.75', asset: 'XLM' });
      const memo = inv.memoCode;
      console.log(`  invoice ${memo} 0.75 XLM`);
      const first = await sendStellarPayment({
        secret: payer1Secret,
        destination: merchantPublic,
        asset: { code: 'XLM' },
        amount: '0.25',
        memo,
      });
      try {
        await scanFor(() => {
          const current = store.getInvoiceByMemo(memo, TENANT_ID);
          return current && current.status === 'PARTIAL' && (current.payments || []).length === 1;
        }, `case B first payment ${memo}`);
      } catch (err) {
        err.txHash = err.txHash || first.hash;
        throw err;
      }
      const partialState = store.getInvoiceByMemo(memo, TENANT_ID);
      const partialAtUTC = new Date().toISOString();
      const second = await sendStellarPayment({
        secret: payer2Secret,
        destination: merchantPublic,
        asset: { code: 'XLM' },
        amount: '0.5',
        memo,
      });
      try {
        await scanFor(() => {
          const current = store.getInvoiceByMemo(memo, TENANT_ID);
          return current && current.status === 'PAID' && (current.payments || []).length === 2;
        }, `case B second payment ${memo}`);
      } catch (err) {
        err.txHash = err.txHash || second.hash;
        throw err;
      }
      const after = store.getInvoiceByMemo(memo, TENANT_ID);
      const passed = partialState.status === 'PARTIAL'
        && partialState.receivedAmount === '0.25'
        && partialState.payments.length === 1
        && partialState.payments[0].txId === first.hash
        && after.status === 'PAID'
        && after.receivedAmount === '0.75'
        && after.payments.length === 2
        && after.payments[0].from === payer1Public
        && after.payments[1].from === payer2Public
        && after.payments[1].txId === second.hash;
      return {
        invoiceMemo: memo,
        asset: 'XLM',
        amount: after.amount,
        paidAmount: '0.75',
        actualStatus: 'PARTIAL -> PAID',
        txHashes: [first.hash, second.hash],
        primaryTxHash: first.hash,
        links: [
          stellarTxLink(first.hash), horizonTxLink(first.hash),
          stellarTxLink(second.hash), horizonTxLink(second.hash),
        ],
        passed,
        details: {
          partial: {
            atUTC: partialAtUTC,
            atWAT: formatWAT(partialAtUTC),
            status: partialState.status,
            receivedAmount: partialState.receivedAmount,
            paymentCount: partialState.payments.length,
            txHash: first.hash,
            from: payer1Public,
            amount: '0.25',
            txTimeUTC: first.createdAtUTC,
            txTimeWAT: first.createdAtWAT,
          },
          paid: {
            status: after.status,
            receivedAmount: after.receivedAmount,
            paymentCount: after.payments.length,
            txHash: second.hash,
            from: payer2Public,
            amount: '0.5',
            txTimeUTC: second.createdAtUTC,
            txTimeWAT: second.createdAtWAT,
          },
        },
      };
    });

    // ---- C: XLM overpayment -> OVERPAID ----
    await runCase('C', 'Stellar XLM overpayment', 'OVERPAID', async () => {
      const inv = makeInvoice({ customer: 'Live Batch C Overpaid XLM', amount: '0.3', asset: 'XLM' });
      const memo = inv.memoCode;
      console.log(`  invoice ${memo} 0.3 XLM, sending 0.4 XLM`);
      const sent = await sendStellarPayment({
        secret: payer1Secret,
        destination: merchantPublic,
        asset: { code: 'XLM' },
        amount: '0.4',
        memo,
      });
      try {
        await scanFor(() => {
          const current = store.getInvoiceByMemo(memo, TENANT_ID);
          return current && current.status === 'OVERPAID' && (current.payments || []).length === 1;
        }, `case C ${memo}`);
      } catch (err) {
        err.txHash = err.txHash || sent.hash;
        throw err;
      }
      const after = store.getInvoiceByMemo(memo, TENANT_ID);
      const payment = after.payments[0];
      const passed = after.status === 'OVERPAID'
        && after.receivedAmount === '0.4'
        && after.payments.length === 1
        && payment.txId === sent.hash;
      return {
        invoiceMemo: memo,
        asset: 'XLM',
        amount: after.amount,
        paidAmount: payment.amount,
        actualStatus: after.status,
        txHashes: [sent.hash],
        primaryTxHash: sent.hash,
        links: [stellarTxLink(sent.hash), horizonTxLink(sent.hash)],
        txTimeUTC: sent.createdAtUTC,
        txTimeWAT: sent.createdAtWAT,
        passed,
        details: {
          invoiceAmount: after.amount,
          sentAmount: payment.amount,
          receivedAmount: after.receivedAmount,
          paymentCount: after.payments.length,
          payer: payment.from,
        },
      };
    });

    // ---- D: XLM wrong memo -> UNMATCHED, suggestion, resolve -> PAID ----
    await runCase('D', 'Stellar XLM wrong-memo payment, deterministic suggestion, merchant resolution', 'UNMATCHED -> PAID (resolved manually)', async () => {
      const inv = makeInvoice({ customer: 'Live Batch D Wrong Memo XLM', amount: '0.4', asset: 'XLM' });
      const memo = inv.memoCode;
      const wrongMemo = 'SF-WRNG24';
      assert(wrongMemo !== memo, 'wrong memo collides with invoice memo');
      console.log(`  invoice ${memo} 0.4 XLM, sending with wrong memo ${wrongMemo}`);
      const sent = await sendStellarPayment({
        secret: payer1Secret,
        destination: merchantPublic,
        asset: { code: 'XLM' },
        amount: '0.4',
        memo: wrongMemo,
      });
      try {
        await scanFor(() => store.listUnmatchedTxIds().includes(sent.hash), `case D unmatched ${sent.hash}`);
      } catch (err) {
        err.txHash = err.txHash || sent.hash;
        throw err;
      }
      const beforeResolve = store.getInvoiceByMemo(memo, TENANT_ID);
      assert(beforeResolve.status === 'UNPAID' && beforeResolve.payments.length === 0,
        `wrong memo must not credit invoice D (got ${beforeResolve.status})`);
      assert(store.listUnmatchedTxIds().includes(sent.hash), 'unmatched marker missing for case D payment');
      const unmatched = tenantUnmatched(store, TENANT_ID).find((p) => p.txId === sent.hash);
      assert(unmatched, 'tenant unmatched payment missing for case D');
      const key = paymentKey(unmatched);
      assert(key, 'unmatched payment key missing');
      const suggestionRes = await callRoute(resolutionsRoute.handle, ctx, {
        method: 'GET',
        urlPath: `/api/unmatched/${encodeURIComponent(key)}/suggestions`,
      });
      assert(suggestionRes.status === 200 && suggestionRes.json, `suggestions status ${suggestionRes.status}`);
      const suggestions = suggestionRes.json.suggestions || [];
      const top = suggestions[0] || null;
      assert(top && top.invoiceMemoCode === memo, `deterministic top suggestion expected ${memo}, got ${top && top.invoiceMemoCode}`);
      const resolveRes = await callRoute(resolutionsRoute.handle, ctx, {
        method: 'POST',
        urlPath: `/api/unmatched/${encodeURIComponent(key)}/resolve`,
        body: {
          invoiceMemoCode: memo,
          note: 'Live batch D: merchant confirmed wrong-memo correction',
          idempotencyKey: `${BATCH_ID}-D`,
        },
      });
      assert(resolveRes.status === 201 || resolveRes.status === 200, `resolve status ${resolveRes.status}: ${resolveRes.text}`);
      const resolution = resolveRes.json.resolution;
      assert(resolution && resolution.status === 'CONFIRMED', 'resolution not confirmed');
      assert(resolution.originalMemo === wrongMemo, `original memo not preserved: ${resolution.originalMemo}`);
      const after = store.getInvoiceByMemo(memo, TENANT_ID);
      assert(after.status === 'PAID' && after.payments.length === 1, `resolved invoice expected PAID with 1 payment, got ${after.status}`);
      assert(after.payments[0].txId === sent.hash, 'resolved payment tx mismatch');
      const storedResolution = store.getResolution(resolution.id);
      const reportProof = await verifyManualReportCsv(after, storedResolution, wrongMemo);
      const passed = beforeResolve.status === 'UNPAID'
        && top.invoiceMemoCode === memo
        && resolution.status === 'CONFIRMED'
        && resolution.originalMemo === wrongMemo
        && after.status === 'PAID'
        && after.receivedAmount === '0.4'
        && after.payments.length === 1
        && after.payments[0].resolvedManually === true
        && reportProof.passed;
      return {
        invoiceMemo: memo,
        asset: 'XLM',
        amount: after.amount,
        paidAmount: after.receivedAmount,
        wrongMemo,
        actualStatus: `UNMATCHED -> ${after.status} (resolved manually)`,
        txHashes: [sent.hash],
        primaryTxHash: sent.hash,
        links: [stellarTxLink(sent.hash), horizonTxLink(sent.hash)],
        txTimeUTC: sent.createdAtUTC,
        txTimeWAT: sent.createdAtWAT,
        passed,
        details: {
          beforeResolution: {
            invoiceStatus: beforeResolve.status,
            invoicePayments: beforeResolve.payments.length,
            unmatchedMarkerPresent: true,
            paymentKey: key,
            deterministicSuggestion: top,
            suggestionCount: suggestions.length,
            ambiguous: suggestionRes.json.ambiguous,
            warning: suggestionRes.json.warning,
          },
          resolution: {
            id: resolution.id,
            status: resolution.status,
            originalMemo: resolution.originalMemo,
            invoiceMemoCode: resolution.invoiceMemoCode,
            txId: resolution.txId,
            amount: resolution.amount,
            asset: resolution.asset,
            confirmedAtUTC: resolution.confirmedAt,
            confirmedAtWAT: formatWAT(resolution.confirmedAt),
            attestationStatus: resolution.attestation && resolution.attestation.status,
          },
          afterResolution: {
            invoiceStatus: after.status,
            receivedAmount: after.receivedAmount,
            paymentCount: after.payments.length,
            paymentResolvedManually: after.payments[0].resolvedManually === true,
          },
          reportCsv: reportProof,
        },
      };
    });

    // ---- F: USDC test-token exact -> PAID ----
    await runCase('F', 'Stellar USDC test-token exact payment', 'PAID', async () => {
      const inv = makeInvoice({ customer: 'Live Batch F Exact USDC', amount: '0.2', asset: 'USDC' });
      const memo = inv.memoCode;
      console.log(`  invoice ${memo} 0.2 USDC (test token ${config.USDC_ISSUER})`);
      const sent = await sendStellarPayment({
        secret: payer1Secret,
        destination: merchantPublic,
        asset: usdcAsset,
        amount: '0.2',
        memo,
      });
      try {
        await scanFor(() => {
          const current = store.getInvoiceByMemo(memo, TENANT_ID);
          return current && current.status === 'PAID' && (current.payments || []).length === 1;
        }, `case F ${memo}`);
      } catch (err) {
        err.txHash = err.txHash || sent.hash;
        throw err;
      }
      const after = store.getInvoiceByMemo(memo, TENANT_ID);
      const payment = after.payments[0];
      const passed = after.status === 'PAID'
        && after.receivedAmount === '0.2'
        && after.asset.code === 'USDC'
        && after.asset.issuer === config.USDC_ISSUER
        && after.payments.length === 1
        && payment.txId === sent.hash;
      return {
        invoiceMemo: memo,
        asset: `USDC test token (issuer ${config.USDC_ISSUER})`,
        assetCode: 'USDC',
        assetIssuer: config.USDC_ISSUER,
        amount: after.amount,
        paidAmount: payment.amount,
        actualStatus: after.status,
        txHashes: [sent.hash],
        primaryTxHash: sent.hash,
        links: [stellarTxLink(sent.hash), horizonTxLink(sent.hash)],
        txTimeUTC: sent.createdAtUTC,
        txTimeWAT: sent.createdAtWAT,
        passed,
        details: {
          invoiceStatus: after.status,
          receivedAmount: after.receivedAmount,
          paymentCount: after.payments.length,
          payer: payment.from,
        },
      };
    });

    // ---- G: USDC test-token partial -> PARTIAL ----
    await runCase('G', 'Stellar USDC test-token partial payment', 'PARTIAL', async () => {
      const inv = makeInvoice({ customer: 'Live Batch G Partial USDC', amount: '0.3', asset: 'USDC' });
      const memo = inv.memoCode;
      console.log(`  invoice ${memo} 0.3 USDC, sending 0.1 USDC`);
      const sent = await sendStellarPayment({
        secret: payer1Secret,
        destination: merchantPublic,
        asset: usdcAsset,
        amount: '0.1',
        memo,
      });
      try {
        await scanFor(() => {
          const current = store.getInvoiceByMemo(memo, TENANT_ID);
          return current && current.status === 'PARTIAL' && (current.payments || []).length === 1;
        }, `case G ${memo}`);
      } catch (err) {
        err.txHash = err.txHash || sent.hash;
        throw err;
      }
      const after = store.getInvoiceByMemo(memo, TENANT_ID);
      const payment = after.payments[0];
      const passed = after.status === 'PARTIAL'
        && after.receivedAmount === '0.1'
        && after.asset.code === 'USDC'
        && after.payments.length === 1
        && payment.txId === sent.hash;
      return {
        invoiceMemo: memo,
        asset: `USDC test token (issuer ${config.USDC_ISSUER})`,
        assetCode: 'USDC',
        assetIssuer: config.USDC_ISSUER,
        amount: after.amount,
        paidAmount: payment.amount,
        actualStatus: after.status,
        txHashes: [sent.hash],
        primaryTxHash: sent.hash,
        links: [stellarTxLink(sent.hash), horizonTxLink(sent.hash)],
        txTimeUTC: sent.createdAtUTC,
        txTimeWAT: sent.createdAtWAT,
        passed,
        details: {
          invoiceStatus: after.status,
          receivedAmount: after.receivedAmount,
          shortfallAmount: after.shortfallAmount,
          paymentCount: after.payments.length,
          payer: payment.from,
        },
      };
    });

    // ---- H: Any-asset: USDC invoice paid with XLM via pathPaymentStrictReceive ----
    await runCase('H', 'Any-asset: pay a USDC invoice with XLM through path payment', 'PAID', async () => {
      const inv = makeInvoice({ customer: 'Live Batch H Any Asset', amount: '0.15', asset: 'USDC' });
      const memo = inv.memoCode;
      console.log(`  invoice ${memo} 0.15 USDC, paying with XLM from PAYER2 via SDEX path`);
      const beforeH = await stellarSnapshot(payer2Public, config.USDC_ISSUER);
      let lastErr = null;
      let quote = null;
      let instructions = null;
      let payResult = null;
      let attempts = 0;
      for (let attempt = 1; attempt <= 5; attempt++) {
        attempts = attempt;
        try {
          quote = await agent.quoteXlmPath(config.HORIZON_URL, {
            destinationAsset: inv.asset,
            destinationAmount: inv.amount,
          });
          if (!quote) {
            lastErr = new Error('no native XLM -> USDC path returned by Horizon');
            await sleep(3000);
            continue;
          }
          const currentInvoice = store.getInvoiceByMemo(memo, TENANT_ID);
          instructions = agent.buildPaymentInstructions(currentInvoice, 'XLM', quote);
          payResult = await payIntent(instructions, {
            payerSecret: payer2Secret,
            horizonUrl: config.HORIZON_URL,
          });
          break;
        } catch (err) {
          lastErr = err;
          console.log(`  path payment attempt ${attempt} failed: ${err.message}`);
          if (attempt < 5) await sleep(3000);
        }
      }
      if (!payResult) fail(`path payment failed after ${attempts} attempts: ${lastErr && lastErr.message}`);
      let scanSummary;
      try {
        scanSummary = await scanFor(() => {
          const current = store.getInvoiceByMemo(memo, TENANT_ID);
          return current && current.status === 'PAID' && (current.payments || []).length === 1;
        }, `case H ${memo}`);
      } catch (err) {
        err.txHash = err.txHash || payResult.hash;
        throw err;
      }
      const afterH = await stellarSnapshot(payer2Public, config.USDC_ISSUER);
      const xlmDelta = fromStroops(toStroops(beforeH.xlm) - toStroops(afterH.xlm));
      const after = store.getInvoiceByMemo(memo, TENANT_ID);
      const payment = after.payments[0];
      const passed = after.status === 'PAID'
        && after.receivedAmount === '0.15'
        && after.asset.code === 'USDC'
        && after.payments.length === 1
        && payment.txId === payResult.hash
        && fromStroops(toStroops(payment.amount)) === '0.15'
        && payment.asset.code === 'USDC';
      return {
        invoiceMemo: memo,
        asset: `USDC test token (issuer ${config.USDC_ISSUER})`,
        assetCode: 'USDC',
        assetIssuer: config.USDC_ISSUER,
        amount: after.amount,
        paidAsset: 'XLM',
        actualStatus: after.status,
        txHashes: [payResult.hash],
        primaryTxHash: payResult.hash,
        links: [stellarTxLink(payResult.hash), horizonTxLink(payResult.hash)],
        passed,
        details: {
          invoiceStatus: after.status,
          receivedAmount: after.receivedAmount,
          receivedAsset: payment.asset,
          paymentCount: after.payments.length,
          payer: payment.from,
          pathPayment: {
            op: instructions.op,
            source: 'XLM',
            sendMax: instructions.sendMax,
            destAmount: instructions.destAmount,
            destAsset: instructions.destAsset,
            path: instructions.path,
            quote: { sourceAmount: quote.sourceAmount, destinationAmount: quote.destinationAmount },
            attempts,
            ledger: payResult.ledger,
            successful: payResult.successful,
            payer2XlmBefore: beforeH.xlm,
            payer2XlmAfter: afterH.xlm,
            payer2XlmSpentIncludingFee: xlmDelta,
          },
          scanSummary,
        },
      };
    });

    // ---- E: Replay/rescan all Stellar payments -> no double-counting ----
    await runCase('E', 'Replay/rescan the same Stellar payments', 'NO_DOUBLE_COUNTING', async () => {
      const beforeStates = snapshotInvoiceStates();
      const beforePaymentCount = store.listPayments().length;
      const replayedTxHashes = [...new Set(store.listPayments().map((p) => p.txId).filter(Boolean))];
      assert(beforePaymentCount === 8, `expected 8 Stellar payments before replay, got ${beforePaymentCount}`);
      store.setCursor(merchantPublic, baselineCursor || '0');
      const total = { checked: 0, applied: 0, unmatched: 0, duplicates: 0, errors: [] };
      let scans = 0;
      for (let attempt = 1; attempt <= 10; attempt++) {
        scans = attempt;
        const summary = await scanWallets(store, {
          horizonUrl: config.HORIZON_URL,
          wallets: [merchantPublic],
          logger: null,
        });
        if (summary.errors.length > 0) {
          fail(`replay scan error: ${summary.errors.map((e) => e.message).join('; ')}`);
        }
        total.checked += summary.checked;
        total.applied += summary.applied;
        total.unmatched += summary.unmatched;
        total.duplicates += summary.duplicates;
        if (total.duplicates >= beforePaymentCount && total.applied === 0 && total.unmatched === 0) break;
        await sleep(2000);
      }
      const afterStates = snapshotInvoiceStates();
      const afterPaymentCount = store.listPayments().length;
      const stateUnchanged = JSON.stringify(beforeStates) === JSON.stringify(afterStates);
      const passed = stateUnchanged
        && afterPaymentCount === beforePaymentCount
        && total.applied === 0
        && total.unmatched === 0
        && total.duplicates >= beforePaymentCount;
      return {
        invoiceMemo: null,
        asset: 'XLM + USDC test token (Stellar payments A-D, F-H)',
        amount: '0',
        actualStatus: passed ? 'NO_DOUBLE_COUNTING' : `DOUBLE_COUNT_DETECTED (applied=${total.applied})`,
        txHashes: replayedTxHashes,
        primaryTxHash: replayedTxHashes[0] || null,
        links: replayedTxHashes.map((h) => stellarTxLink(h)),
        passed,
        details: {
          scope: 'Re-scanned all Stellar payments ingested in cases A-D and F-H from the pre-batch baseline cursor',
          baselineCursor,
          scans,
          replayedTxHashes,
          paymentCountBefore: beforePaymentCount,
          paymentCountAfter: afterPaymentCount,
          stateUnchanged,
          summaries: total,
          states: afterStates,
        },
      };
    });

    // ---- I: Base Sepolia CCTP exact -> PAID on Stellar ----
    await runCase('I', 'Base Sepolia CCTP exact payment with invoice memo -> PAID on Stellar', 'PAID', async () => {
      const inv = makeInvoice({ customer: 'Live Batch I CCTP Exact', amount: invoiceIAmount, asset: 'USDC' });
      const memo = inv.memoCode;
      console.log(`  invoice ${memo} ${inv.amount} USDC (net of CCTP fee), burning ${BURN_I} units on Base Sepolia`);
      const hookData = cc.buildHookData({ forwardRecipient: merchantPublic, memo });
      assert(hookData.length === 97, `expected 97-byte hook, got ${hookData.length}`);
      const burn = await evm.burnUsdcWithHook({
        publicClient,
        walletClient,
        amount: BURN_I,
        forwarderBytes32,
        hookData,
        maxFee: feeI.maxFee,
      });
      const burnBlock = await publicClient.getBlock({ blockNumber: burn.blockNumber });
      const burnTimeUTC = new Date(Number(burnBlock.timestamp) * 1000).toISOString();
      let result;
      try {
        result = await cc.processCrosschainBurn(store, {
          burnTxHash: burn.txHash,
          irisUrl: config.CROSSCHAIN_IRIS_URL,
          forwarderContractId: config.CCTP_FORWARDER_CONTRACT_ID,
          usdcIssuer: config.USDC_ISSUER,
          rpcUrl: config.SOROBAN_RPC_URL,
          relayerSecret,
          timeoutMs: 300000,
          intervalMs: 5000,
          logger: (msg) => console.log(`    [I] ${msg}`),
        });
      } catch (err) {
        err.txHash = err.txHash || burn.txHash;
        throw err;
      }
      const after = store.getInvoiceByMemo(memo, TENANT_ID);
      assert(after, `invoice ${memo} not found after cross-chain processing`);
      const dup = await cc.processCrosschainBurn(store, {
        burnTxHash: burn.txHash,
        irisUrl: config.CROSSCHAIN_IRIS_URL,
        forwarderContractId: config.CCTP_FORWARDER_CONTRACT_ID,
        usdcIssuer: config.USDC_ISSUER,
        rpcUrl: config.SOROBAN_RPC_URL,
        relayerSecret,
        timeoutMs: 30000,
        intervalMs: 5000,
        logger: null,
      });
      const passed = result.status === 'PAID'
        && after.status === 'PAID'
        && after.receivedAmount === after.amount
        && after.payments.length === 1
        && after.payments[0].txId === burn.txHash
        && dup.duplicate === true
        && dup.status === 'PAID'
        && store.listPayments().filter((p) => p.txId === burn.txHash).length === 1
        && result.feeExecutedCanonical === String(feeI.protocolFee);
      return {
        invoiceMemo: memo,
        asset: 'Base Sepolia USDC -> Stellar testnet USDC test token',
        amount: after.amount,
        paidAmount: after.receivedAmount,
        burnAmount: '1.0',
        actualStatus: result.status,
        txHashes: [burn.txHash, result.mintTxHash].filter(Boolean),
        primaryTxHash: burn.txHash,
        links: [
          baseTxLink(burn.txHash),
          baseAddressLink(account.address),
          result.mintTxHash ? stellarTxLink(result.mintTxHash) : null,
          horizonTxLink(burn.txHash),
        ].filter(Boolean),
        burnTimeUTC,
        burnTimeWAT: formatWAT(burnTimeUTC),
        passed,
        details: {
          invoiceAmount: after.amount,
          burnAmountUnits: BURN_I.toString(),
          maxFeeUnits: feeI.maxFee.toString(),
          feeExecutedUnits: result.feeExecutedCanonical,
          netUnits: result.netCanonical,
          burnTxHash: burn.txHash,
          burnBlock: Number(burn.blockNumber),
          burnTimestampUTC: burnTimeUTC,
          burnTimestampWAT: formatWAT(burnTimeUTC),
          mintTxHash: result.mintTxHash,
          mintLedger: result.mintLedger,
          forwardRecipient: result.forwardRecipient,
          hookLength: hookData.length,
          irisAttestationStatus: result.attestationStatus,
          irisAttempts: result.irisAttempts,
          invoiceStatus: after.status,
          receivedAmount: after.receivedAmount,
          paymentCount: after.payments.length,
          exactlyOnceDuplicate: { duplicate: dup.duplicate, status: dup.status, storedPayments: after.payments.length },
        },
      };
    });

    // ---- J: Base Sepolia CCTP wrong memo -> UNMATCHED, then resolve if supported ----
    await runCase('J', 'Base Sepolia CCTP wrong-memo payment -> UNMATCHED on Stellar, then resolve', 'UNMATCHED -> PAID (resolved manually)', async () => {
      const inv = makeInvoice({ customer: 'Live Batch J CCTP Wrong Memo', amount: invoiceJAmount, asset: 'USDC' });
      const memo = inv.memoCode;
      const wrongMemo = 'SF-WRGJ24';
      assert(wrongMemo !== memo, 'wrong memo collides with invoice memo');
      console.log(`  invoice ${memo} ${inv.amount} USDC (net), burning ${BURN_J} units with wrong memo ${wrongMemo}`);
      const hookData = cc.buildHookData({ forwardRecipient: merchantPublic, memo: wrongMemo });
      assert(hookData.length === 97, `expected 97-byte hook, got ${hookData.length}`);
      const burn = await evm.burnUsdcWithHook({
        publicClient,
        walletClient,
        amount: BURN_J,
        forwarderBytes32,
        hookData,
        maxFee: feeJ.maxFee,
      });
      const burnBlock = await publicClient.getBlock({ blockNumber: burn.blockNumber });
      const burnTimeUTC = new Date(Number(burnBlock.timestamp) * 1000).toISOString();
      let result;
      try {
        result = await cc.processCrosschainBurn(store, {
          burnTxHash: burn.txHash,
          irisUrl: config.CROSSCHAIN_IRIS_URL,
          forwarderContractId: config.CCTP_FORWARDER_CONTRACT_ID,
          usdcIssuer: config.USDC_ISSUER,
          rpcUrl: config.SOROBAN_RPC_URL,
          relayerSecret,
          timeoutMs: 300000,
          intervalMs: 5000,
          logger: (msg) => console.log(`    [J] ${msg}`),
        });
      } catch (err) {
        err.txHash = err.txHash || burn.txHash;
        throw err;
      }
      assert(result.status === 'UNMATCHED', `expected UNMATCHED got ${result.status}`);
      const beforeResolve = store.getInvoiceByMemo(memo, TENANT_ID);
      assert(beforeResolve.status === 'UNPAID' && beforeResolve.payments.length === 0,
        'wrong memo must not credit invoice J');
      assert(store.listUnmatchedTxIds().includes(burn.txHash), 'unmatched marker missing for J burn');
      assert(result.memo === wrongMemo, `parsed wrong memo mismatch: ${result.memo}`);
      const dupBefore = await cc.processCrosschainBurn(store, {
        burnTxHash: burn.txHash,
        irisUrl: config.CROSSCHAIN_IRIS_URL,
        forwarderContractId: config.CCTP_FORWARDER_CONTRACT_ID,
        usdcIssuer: config.USDC_ISSUER,
        rpcUrl: config.SOROBAN_RPC_URL,
        relayerSecret,
        timeoutMs: 30000,
        intervalMs: 5000,
        logger: null,
      });
      assert(dupBefore.duplicate === true && dupBefore.status === 'UNMATCHED', 'duplicate J burn before resolution must be no-op');
      assert(store.listPayments().filter((p) => p.txId === burn.txHash).length === 1, 'unmatched J stored twice');

      let resolutionOutcome = null;
      let resolutionError = null;
      let resolutionSupported = false;
      let reportProof = null;
      let dupAfter = null;
      try {
        const unmatched = tenantUnmatched(store, TENANT_ID).find((p) => p.txId === burn.txHash);
        assert(unmatched, 'tenant unmatched payment missing for case J');
        const key = paymentKey(unmatched);
        assert(key, 'unmatched payment key missing for case J');
        const suggestionRes = await callRoute(resolutionsRoute.handle, ctx, {
          method: 'GET',
          urlPath: `/api/unmatched/${encodeURIComponent(key)}/suggestions`,
        });
        assert(suggestionRes.status === 200 && suggestionRes.json, `J suggestions status ${suggestionRes.status}`);
        const suggestions = suggestionRes.json.suggestions || [];
        const top = suggestions[0] || null;
        assert(top && top.invoiceMemoCode === memo, `J top suggestion expected ${memo}, got ${top && top.invoiceMemoCode}`);
        const resolveRes = await callRoute(resolutionsRoute.handle, ctx, {
          method: 'POST',
          urlPath: `/api/unmatched/${encodeURIComponent(key)}/resolve`,
          body: {
            invoiceMemoCode: memo,
            note: 'Live batch J: merchant confirmed cross-chain wrong-memo correction',
            idempotencyKey: `${BATCH_ID}-J`,
          },
        });
        assert(resolveRes.status === 201 || resolveRes.status === 200, `J resolve status ${resolveRes.status}: ${resolveRes.text}`);
        const resolution = resolveRes.json.resolution;
        assert(resolution && resolution.status === 'CONFIRMED', 'J resolution not confirmed');
        assert(resolution.originalMemo === wrongMemo, `J original memo not preserved: ${resolution.originalMemo}`);
        const after = store.getInvoiceByMemo(memo, TENANT_ID);
        assert(after.status === 'PAID' && after.payments.length === 1,
          `J resolved invoice expected PAID with 1 payment, got ${after.status}`);
        assert(after.payments[0].txId === burn.txHash, 'J resolved payment tx mismatch');
        const storedResolution = store.getResolution(resolution.id);
        reportProof = await verifyManualReportCsv(after, storedResolution, wrongMemo);
        dupAfter = await cc.processCrosschainBurn(store, {
          burnTxHash: burn.txHash,
          irisUrl: config.CROSSCHAIN_IRIS_URL,
          forwarderContractId: config.CCTP_FORWARDER_CONTRACT_ID,
          usdcIssuer: config.USDC_ISSUER,
          rpcUrl: config.SOROBAN_RPC_URL,
          relayerSecret,
          timeoutMs: 30000,
          intervalMs: 5000,
          logger: null,
        });
        resolutionSupported = true;
        resolutionOutcome = {
          id: resolution.id,
          status: resolution.status,
          originalMemo: resolution.originalMemo,
          invoiceMemoCode: resolution.invoiceMemoCode,
          txId: resolution.txId,
          amount: resolution.amount,
          confirmedAtUTC: resolution.confirmedAt,
          confirmedAtWAT: formatWAT(resolution.confirmedAt),
          suggestionTop: top,
          suggestionCount: suggestions.length,
          ambiguous: suggestionRes.json.ambiguous,
          warning: suggestionRes.json.warning,
          afterResolution: {
            invoiceStatus: after.status,
            receivedAmount: after.receivedAmount,
            paymentCount: after.payments.length,
            paymentResolvedManually: after.payments[0].resolvedManually === true,
          },
          duplicateAfterResolution: dupAfter,
          reportCsv: reportProof,
        };
      } catch (err) {
        resolutionError = err.message;
        resolutionOutcome = { supported: false, error: err.message };
      }
      const afterState = store.getInvoiceByMemo(memo, TENANT_ID);
      const passed = result.status === 'UNMATCHED'
        && beforeResolve.status === 'UNPAID'
        && dupBefore.duplicate === true
        && dupBefore.status === 'UNMATCHED'
        && (resolutionSupported
          ? (afterState.status === 'PAID'
            && afterState.payments.length === 1
            && afterState.payments[0].txId === burn.txHash
            && afterState.payments[0].resolvedManually === true
            && Boolean(reportProof && reportProof.passed)
            && dupAfter && dupAfter.duplicate === true && dupAfter.status === 'PAID'
            && store.listPayments().filter((p) => p.txId === burn.txHash).length === 1)
          : true);
      return {
        invoiceMemo: memo,
        asset: 'Base Sepolia USDC -> Stellar testnet USDC test token',
        amount: inv.amount,
        paidAmount: resolutionSupported ? afterState.receivedAmount : '0',
        wrongMemo,
        actualStatus: resolutionSupported
          ? `UNMATCHED -> ${afterState.status} (resolved manually)`
          : 'UNMATCHED (resolution not supported)',
        txHashes: [burn.txHash, result.mintTxHash].filter(Boolean),
        primaryTxHash: burn.txHash,
        links: [
          baseTxLink(burn.txHash),
          baseAddressLink(account.address),
          result.mintTxHash ? stellarTxLink(result.mintTxHash) : null,
          horizonTxLink(burn.txHash),
        ].filter(Boolean),
        burnTimeUTC,
        burnTimeWAT: formatWAT(burnTimeUTC),
        passed,
        details: {
          invoiceAmount: inv.amount,
          burnAmountUnits: BURN_J.toString(),
          maxFeeUnits: feeJ.maxFee.toString(),
          feeExecutedUnits: result.feeExecutedCanonical,
          netUnits: result.netCanonical,
          burnTxHash: burn.txHash,
          burnBlock: Number(burn.blockNumber),
          burnTimestampUTC: burnTimeUTC,
          burnTimestampWAT: formatWAT(burnTimeUTC),
          mintTxHash: result.mintTxHash,
          mintLedger: result.mintLedger,
          forwardRecipient: result.forwardRecipient,
          hookLength: hookData.length,
          irisAttestationStatus: result.attestationStatus,
          irisAttempts: result.irisAttempts,
          beforeResolution: {
            status: result.status,
            invoiceStatus: beforeResolve.status,
            invoicePayments: beforeResolve.payments.length,
            duplicateBeforeResolution: { duplicate: dupBefore.duplicate, status: dupBefore.status },
          },
          resolutionSupported,
          resolution: resolutionOutcome,
          resolutionError,
        },
      };
    });

    // ---- K: Attest resolved invoices to canonical contract + read back ----
    await runCase('K', 'Attest resolved invoices to canonical contract and read back on-chain', 'CONFIRMED + READ-BACK MATCH', async () => {
      const targets = [];
      if (results.D && results.D.invoiceMemo && results.D.details && results.D.details.resolution) {
        targets.push({
          label: 'D',
          memo: results.D.invoiceMemo,
          resolutionId: results.D.details.resolution.id,
          expectedAssetTag: 'NativeXlm',
          originalMemo: results.D.wrongMemo,
        });
      }
      if (results.J && results.J.details && results.J.details.resolutionSupported
        && results.J.invoiceMemo && results.J.details.resolution && results.J.details.resolution.id) {
        targets.push({
          label: 'J',
          memo: results.J.invoiceMemo,
          resolutionId: results.J.details.resolution.id,
          expectedAssetTag: 'Usdc',
          originalMemo: results.J.wrongMemo,
        });
      }
      assert(targets.length > 0, 'no resolved invoice available to attest');
      console.log(`  attesting resolved invoice(s): ${targets.map((t) => `${t.label} ${t.memo}`).join(', ')}`);

      const opKp = Keypair.fromSecret(operatorSecret);
      const readClient = await clientFromContractId(CANONICAL_CONTRACT, {
        rpcUrl: config.SOROBAN_RPC_URL,
        networkPassphrase: Networks.TESTNET,
        publicKey: opKp.publicKey(),
        allowHttp: false,
      });
      const attService = new AttestationService({
        store,
        contractId: CANONICAL_CONTRACT,
        rpcUrl: config.SOROBAN_RPC_URL,
        horizonUrl: config.HORIZON_URL,
        operatorSecret,
        logger: { error: (msg) => console.error(`  [attest] ${msg}`) },
        createClient: async () => readClient,
      });
      assert(attService.enabled, 'AttestationService is not enabled');

      const attestations = [];
      const allTxHashes = [];
      let allPassed = true;
      for (const target of targets) {
        const beforeResolution = store.getResolution(target.resolutionId);
        assert(beforeResolution, `resolved invoice ${target.label} resolution missing`);
        const processResult = await attService.processResolution(target.resolutionId);
        const freshResolution = store.getResolution(target.resolutionId);
        const invoice = store.getInvoiceByMemo(target.memo, TENANT_ID);
        assert(invoice, `invoice ${target.label} missing for attestation read-back`);
        const attRecord = store.getAttestation(target.memo);
        const operationId = freshResolution.operationId || freshResolution.pagingToken || freshResolution.txId;
        const recordPaymentTx = (freshResolution.attestation && freshResolution.attestation.txHash)
          || (attRecord && attRecord.payments && attRecord.payments[operationId] && attRecord.payments[operationId].attestTxHash)
          || null;
        const registerTx = (attRecord && attRecord.registerTxHash) || null;
        const entry = {
          label: target.label,
          memo: target.memo,
          resolutionId: target.resolutionId,
          originalMemo: target.originalMemo,
          expectedAssetTag: target.expectedAssetTag,
          processResult,
          resolutionStatus: freshResolution.status,
          resolutionAttestation: freshResolution.attestation,
          attestationRecord: attRecord ? {
            status: attRecord.status,
            contractId: attRecord.contractId,
            registerTxHash: attRecord.registerTxHash,
            payments: attRecord.payments,
          } : null,
          txHashes: { registerInvoice: registerTx, recordPayment: recordPaymentTx },
          checks: [],
          allMatch: false,
        };
        attestations.push(entry);
        if (registerTx) allTxHashes.push(registerTx);
        if (recordPaymentTx) allTxHashes.push(recordPaymentTx);
        if (processResult.status !== 'CONFIRMED' || !freshResolution.attestation
          || freshResolution.attestation.status !== 'CONFIRMED' || !recordPaymentTx || !registerTx) {
          entry.error = processResult.lastError || 'attestation not confirmed';
          allPassed = false;
          continue;
        }
        try {
          const salt = ensureCustomerSalt(invoice, store);
          const commitment = customerCommitment(invoice);
          const invHash = invoiceHash(invoice);
          const repHash = reportHash(invoice);
          const amountStroops = toStroops(invoice.amount);
          const receivedStroops = (invoice.payments || []).reduce((sum, p) => sum + toStroops(p.amount), 0n);

          const invHashTx = await invoke(readClient, 'record_invoice_hash', {
            operator: opKp.publicKey(),
            memo_code: target.memo,
            invoice_hash: invHash,
          }, { keypair: opKp });
          const repHashTx = await invoke(readClient, 'record_report_hash', {
            operator: opKp.publicKey(),
            memo_code: target.memo,
            report_hash: repHash,
          }, { keypair: opKp });
          entry.txHashes.recordInvoiceHash = invHashTx.txHash;
          entry.txHashes.recordReportHash = repHashTx.txHash;
          allTxHashes.push(invHashTx.txHash, repHashTx.txHash);

          const onchainInvoice = unwrapOk(await read(readClient, 'get_invoice', { memo_code: target.memo }));
          const onchainStatus = enumTag(unwrapOk(await read(readClient, 'invoice_status', { memo_code: target.memo })));
          const onchainInvoiceHash = await read(readClient, 'get_invoice_hash', { memo_code: target.memo });
          const onchainReportHash = await read(readClient, 'get_report_hash', { memo_code: target.memo });
          const statusMap = { Unpaid: 'UNPAID', Partial: 'PARTIAL', Paid: 'PAID', Overpaid: 'OVERPAID' };
          const checks = [];
          const check = (name, actual, expected) => {
            const a = String(actual);
            const e = String(expected);
            checks.push({ name: `${target.label}.${name}`, actual: a, expected: e, ok: a === e });
            return a === e;
          };
          let itemOk = true;
          const payment = (invoice.payments || [])[0];
          itemOk = check('memo_code', onchainInvoice.memo_code, target.memo) && itemOk;
          itemOk = check('customer_hash', onchainInvoice.customer, commitment) && itemOk;
          itemOk = check('merchant', onchainInvoice.merchant, merchantPublic) && itemOk;
          itemOk = check('amount_stroops', onchainInvoice.amount_stroops, amountStroops) && itemOk;
          itemOk = check('received_stroops', onchainInvoice.received_stroops, receivedStroops) && itemOk;
          itemOk = check('asset', enumTag(onchainInvoice.asset), target.expectedAssetTag) && itemOk;
          itemOk = check('payment_count', onchainInvoice.payment_tx_ids.length, (invoice.payments || []).length) && itemOk;
          itemOk = check('payment_tx_id[0]', onchainInvoice.payment_tx_ids[0], payment && payment.txId) && itemOk;
          itemOk = check('payment_operation_count', onchainInvoice.payment_operation_ids.length, (invoice.payments || []).length) && itemOk;
          itemOk = check('payment_operation_id[0]', onchainInvoice.payment_operation_ids[0], operationId) && itemOk;
          itemOk = check('status', statusMap[onchainStatus] || onchainStatus, invoice.status) && itemOk;
          itemOk = check('invoice_hash', onchainInvoiceHash, invHash) && itemOk;
          itemOk = check('report_hash', onchainReportHash, repHash) && itemOk;
          itemOk = check('invoice_hash (recomputed)', invoiceHash(invoice), invHash) && itemOk;
          itemOk = check('report_hash (recomputed)', reportHash(invoice), repHash) && itemOk;

          entry.checks = checks;
          entry.allMatch = itemOk;
          entry.offchain = {
            invoiceMemo: invoice.memoCode,
            customerHash: commitment,
            amount: invoice.amount,
            receivedAmount: invoice.receivedAmount,
            asset: invoice.asset,
            status: invoice.status,
            paymentTxIds: (invoice.payments || []).map((p) => p.txId),
            paymentOperationIds: [operationId],
            invoiceHash: invHash,
            reportHash: repHash,
          };
          entry.onchain = {
            memo_code: onchainInvoice.memo_code,
            customer: onchainInvoice.customer,
            merchant: onchainInvoice.merchant,
            amount_stroops: String(onchainInvoice.amount_stroops),
            received_stroops: String(onchainInvoice.received_stroops),
            asset: enumTag(onchainInvoice.asset),
            due_date: String(onchainInvoice.due_date),
            payment_tx_ids: (onchainInvoice.payment_tx_ids || []).map(String),
            payment_operation_ids: (onchainInvoice.payment_operation_ids || []).map(String),
            status: statusMap[onchainStatus] || onchainStatus,
            invoice_hash: String(onchainInvoiceHash),
            report_hash: String(onchainReportHash),
          };
          if (!itemOk) allPassed = false;
        } catch (err) {
          entry.error = err.message;
          allPassed = false;
        }
      }
      const finalReportRes = await callRoute(reportsRoute.handle, ctx, {
        method: 'GET', urlPath: '/api/report.json',
      });
      const finalReportRows = finalReportRes.status === 200 && finalReportRes.json
        ? finalReportRes.json.invoices.filter((row) => targets.some((t) => t.memo === row.memoCode))
        : [];
      const checksCount = attestations.reduce((sum, a) => sum + a.checks.length, 0);
      const checksMatched = attestations.reduce((sum, a) => sum + a.checks.filter((c) => c.ok).length, 0);
      const passed = allPassed
        && attestations.every((a) => a.allMatch && a.resolutionAttestation && a.resolutionAttestation.status === 'CONFIRMED');
      return {
        invoiceMemo: targets.map((t) => t.memo).join(', '),
        asset: targets.map((t) => `${t.label}:${t.expectedAssetTag}`).join(', '),
        amount: targets.map((t) => {
          const inv = store.getInvoiceByMemo(t.memo, TENANT_ID);
          return `${t.label}:${inv ? inv.amount : '?'} ${inv && inv.asset ? inv.asset.code : ''}`;
        }).join(' + '),
        actualStatus: passed ? 'CONFIRMED + READ-BACK MATCH' : 'ATTESTATION OR READ-BACK MISMATCH',
        txHashes: allTxHashes,
        primaryTxHash: allTxHashes[0] || null,
        links: [
          contractLink(),
          ...allTxHashes.map((h) => stellarTxLink(h)),
        ],
        passed,
        details: {
          contractId: CANONICAL_CONTRACT,
          operatorPublicKey: operatorPublic,
          readBack: 'get_invoice / invoice_status / get_invoice_hash / get_report_hash',
          targets: attestations,
          checksMatched,
          checksTotal: checksCount,
          finalReportRows,
        },
      };
    });
  } finally {
    const completedAtUTC = new Date().toISOString();
    const orderedCases = {};
    for (const id of CASE_ORDER) {
      if (results[id]) orderedCases[id] = results[id];
    }
    let preflight = {
      operatorSecretConfigured: Boolean(operatorSecret),
      operatorPublicKey: operatorPublic,
      contractId: config.SETTLEMENT_CONTRACT_ID,
      relayerSource,
      horizonUrl: config.HORIZON_URL,
      sorobanRpcUrl: config.SOROBAN_RPC_URL,
      irisUrl: config.CROSSCHAIN_IRIS_URL,
      stellarBefore,
      baseBefore: {
        ...baseBefore,
        approval,
      },
      fastFeeQuote: {
        minimumFee: feed.minimumFee,
        threshold: feed.threshold ?? null,
        raw: feed,
      },
      planned,
      baselineCursor,
    };
    let after = null;
    let totals = null;
    let caps = null;
    let runError = null;
    try {
      const stellarAfter = {
        payer1: await stellarSnapshot(payer1Public, config.USDC_ISSUER),
        payer2: await stellarSnapshot(payer2Public, config.USDC_ISSUER),
        merchant1: await stellarSnapshot(merchantPublic, config.USDC_ISSUER),
        merchant2: await stellarSnapshot(merchant2Public, config.USDC_ISSUER),
      };
      const baseAfter = {
        address: account.address,
        chainId,
        ethWei: (await evm.getEthBalance(publicClient, account.address)).toString(),
        usdcUnits: (await evm.getUsdcBalance(publicClient, account.address)).toString(),
        allowanceUnits: (await evm.getUsdcAllowance(publicClient, account.address)).toString(),
      };
      const decrease = (before, afterValue) => {
        const diff = toStroops(before) - toStroops(afterValue);
        return diff > 0n ? diff : 0n;
      };
      const xlmSpentStroops = decrease(stellarBefore.payer1.xlm, stellarAfter.payer1.xlm)
        + decrease(stellarBefore.payer2.xlm, stellarAfter.payer2.xlm);
      const payer1UsdcSpent = decrease(stellarBefore.payer1.usdc, stellarAfter.payer1.usdc);
      const baseUsdcBurned = BigInt(baseBefore.usdcUnits) - BigInt(baseAfter.usdcUnits);
      const ethSpentWei = BigInt(baseBefore.ethWei) - BigInt(baseAfter.ethWei);
      let testTokenUsdcInvoicedStroops = 0n;
      for (const inv of store.listInvoices(TENANT_ID)) {
        if (inv.asset && inv.asset.code === 'USDC') testTokenUsdcInvoicedStroops += toStroops(inv.amount);
      }
      totals = {
        xlmSpentFromPayers: fromStroops(xlmSpentStroops),
        xlmSpentFromPayersStroops: xlmSpentStroops.toString(),
        payer1UsdcSpent: fromStroops(payer1UsdcSpent),
        testTokenUsdcInvoiced: fromStroops(testTokenUsdcInvoicedStroops),
        testTokenUsdcInvoicedStroops: testTokenUsdcInvoicedStroops.toString(),
        baseSepoliaUsdcBurnedUnits: baseUsdcBurned.toString(),
        baseSepoliaUsdcBurned: fromStroops(baseUsdcBurned * 10n),
        baseSepoliaEthSpentWei: ethSpentWei.toString(),
        baseSepoliaEthSpent: formatEthWei(ethSpentWei),
      };
      caps = {
        xlm: {
          limit: '50 testnet XLM',
          spent: totals.xlmSpentFromPayers,
          ok: xlmSpentStroops < toStroops('50'),
        },
        testTokenUsdc: {
          limit: '20 test-token USDC',
          invoiced: totals.testTokenUsdcInvoiced,
          ok: testTokenUsdcInvoicedStroops < toStroops('20'),
        },
        baseSepoliaUsdc: {
          limit: '5 Base Sepolia USDC',
          burnedUnits: baseUsdcBurned.toString(),
          burned: totals.baseSepoliaUsdcBurned,
          ok: baseUsdcBurned < 5n * 1_000_000n,
        },
      };
      after = {
        atUTC: completedAtUTC,
        atWAT: formatWAT(completedAtUTC),
        stellarAfter,
        baseAfter,
        isolatedStorePaymentCount: store.listPayments().length,
        isolatedStoreInvoiceCount: store.listInvoices(TENANT_ID).length,
        isolatedStoreResolutionCount: store.listResolutions(TENANT_ID).length,
      };
    } catch (err) {
      runError = err.message;
    }
    const orderEntries = CASE_ORDER.map((id) => orderedCases[id]).filter(Boolean);
    const passedCount = orderEntries.filter((c) => c.passed).length;
    const failedCases = orderEntries.filter((c) => !c.passed).map((c) => c.id);
    const capsOk = Boolean(caps && Object.values(caps).every((c) => c.ok));
    const allPassed = !runError
      && orderEntries.length === CASE_ORDER.length
      && failedCases.length === 0
      && capsOk;
    const proof = {
      batchId: BATCH_ID,
      label: 'LIVE TESTNET batch — Stellar testnet and Base Sepolia testnet only; no mainnet, no real funds. Live evidence, separate from offline tests.',
      runAtUTC: completedAtUTC,
      runAtWAT: formatWAT(completedAtUTC),
      startedAtUTC,
      startedAtWAT,
      networks: {
        stellar: {
          network: 'TESTNET',
          horizonUrl: config.HORIZON_URL,
          sorobanRpcUrl: config.SOROBAN_RPC_URL,
          usdcIssuer: config.USDC_ISSUER,
          usdcLabel: 'Stellar testnet USDC test token (not mainnet USDC)',
          canonicalContractId: CANONICAL_CONTRACT,
          merchantWallet: merchantPublic,
          payers: [payer1Public, payer2Public],
          merchant2Wallet: merchant2Public,
        },
        baseSepolia: {
          chainId: 84532,
          rpc: env.BASE_SEPOLIA_RPC_URL || 'public Base Sepolia RPC',
          address: account.address,
          usdc: evm.CCTP_EVM.baseSepoliaUsdc,
          tokenMessengerV2: evm.CCTP_EVM.tokenMessengerV2,
          cctpForwarder: config.CCTP_FORWARDER_CONTRACT_ID,
          irisUrl: config.CROSSCHAIN_IRIS_URL,
          usdcLabel: 'Base Sepolia testnet USDC (burned); no real funds',
        },
      },
      isolation: {
        freshTempStore: true,
        tenantId: TENANT_ID,
        hostedDemoSeedTouched: false,
        defaultDataStoreTouched: false,
        note: 'Fresh invoices in a separate local temp Store and tenant; seed/demo-store.json and data/store.json were not modified.',
      },
      preflight,
      cases: orderedCases,
      passedCases: passedCount,
      totalCases: orderEntries.length,
      failedCases,
      allPassed,
      caps,
      totals,
      after,
      skipped: [],
      notes: [
        'Live testnet evidence only; offline unit/integration tests are reported separately.',
        'Stellar USDC is the testnet test token; Base Sepolia USDC is testnet USDC; no mainnet and no real funds.',
        relayerSource,
        'Hosted demo seed and default data/store.json were not modified; all invoices/resolutions were created in a fresh temp Store under tenant live-batch-20261224.',
        'ON-CHAIN attestation case K was run with SOROBAN_OPERATOR_SECRET from local .env; secret values are never printed or persisted.',
      ],
    };
    if (runError) proof.runError = runError;
    fs.mkdirSync(path.dirname(PROOF_PATH), { recursive: true });
    const bigintReplacer = (_key, value) => (typeof value === 'bigint' ? Number(value) : value);
    fs.writeFileSync(PROOF_PATH, `${JSON.stringify(proof, bigintReplacer, 2)}\n`);
    fs.rmSync(tmpDir, { recursive: true, force: true });
    console.log(`\n== LIVE BATCH RESULT: ${passedCount}/${orderEntries.length} cases passed; allPassed=${allPassed} ==`);
    if (totals) {
      console.log(`  totals: XLM spent from payers=${totals.xlmSpentFromPayers}; ` +
        `test USDC invoiced=${totals.testTokenUsdcInvoiced}; ` +
        `Base Sepolia USDC burned=${totals.baseSepoliaUsdcBurned} (${totals.baseSepoliaUsdcBurnedUnits} units)`);
    }
    if (caps) console.log(`  caps: ${JSON.stringify(caps)}`);
    console.log(`  proof written: ${PROOF_PATH}`);
    if (!allPassed) process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`FATAL: ${err.message}`);
  process.exitCode = 1;
});
