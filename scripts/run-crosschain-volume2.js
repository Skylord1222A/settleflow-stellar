'use strict';
// Live Volume 2 cross-chain: 20 CCTP V2 cases Base Sepolia -> Stellar testnet.
// Burns USDC with depositForBurnWithHook (domain 27, CctpForwarder), fetches
// Circle iris-api-sandbox attestations, invokes Stellar mint_and_forward, and
// verifies mixed PAID / PARTIAL / OVERPAID / UNMATCHED outcomes exactly-once.
// Secrets come from .env only, stay in memory, and are never printed.
// Writes proofs/crosschain2.json with real burn + mint transaction hashes.

const fs = require('fs');
const os = require('os');
const path = require('path');
const sdk = require('@stellar/stellar-sdk');
const config = require('../server/config');
const { Store } = require('../server/store');
const { createInvoice } = require('../server/invoices');
const { fromStroops } = require('../server/money');
const cc = require('../server/crosschain');
const evm = require('./lib/cctp-evm');
const { parseEnvFile } = require('./lib/wallets');

const ENV_PATH = path.join(process.cwd(), '.env');
const PROOF_PATH = path.join(process.cwd(), 'proofs', 'crosschain2.json');
const COUNTS = { exact: 8, partial: 4, over: 4, 'wrong-memo': 4 };
const KIND_ORDER = ['exact', 'partial', 'over', 'wrong-memo'];

function planCrosschainCases() {
  const cases = [];
  let index = 0;
  const exactUnits = [50_000n, 55_000n, 60_000n, 65_000n, 70_000n, 75_000n, 80_000n, 85_000n];
  const partialUnits = [60_000n, 70_000n, 80_000n, 90_000n];
  const overUnits = [80_000n, 90_000n, 100_000n, 110_000n];
  const wrongUnits = [50_000n, 55_000n, 60_000n, 65_000n];
  const groups = {
    exact: exactUnits,
    partial: partialUnits,
    over: overUnits,
    'wrong-memo': wrongUnits,
  };
  for (const kind of KIND_ORDER) {
    for (const burnUnits of groups[kind]) {
      const expected = { exact: 'PAID', partial: 'PARTIAL', over: 'OVERPAID', 'wrong-memo': 'UNMATCHED' }[kind];
      const invoiceAmount = kind === 'exact' ? null : kind === 'partial' ? '0.2' : kind === 'over' ? '0.05' : '0.5';
      cases.push({
        index,
        kind,
        burnUnits,
        invoiceAmount,
        expected,
        wrongMemo: kind === 'wrong-memo'
          ? `SF-WRONG${String.fromCharCode(65 + (index % 26))}`
          : null,
      });
      index += 1;
    }
  }
  return cases;
}

function planSummary(cases) {
  const kindCounts = {};
  const statusCounts = {};
  let totalUnits = 0n;
  for (const c of cases) {
    kindCounts[c.kind] = (kindCounts[c.kind] || 0) + 1;
    statusCounts[c.expected] = (statusCounts[c.expected] || 0) + 1;
    totalUnits += c.burnUnits;
  }
  return {
    caseCount: cases.length,
    kindCounts,
    statusCounts,
    totalBurnUnits: totalUnits.toString(),
    totalBurnUsdc: `${totalUnits / 1_000_000n}.${String(totalUnits % 1_000_000n).padStart(6, '0')}`,
  };
}

function requireEnv(env, key) {
  const v = env[key];
  if (!v) throw new Error(`.env is missing ${key}`);
  return v;
}

function assert(cond, msg) { if (!cond) throw new Error(msg); }

async function main() {
  const env = parseEnvFile(ENV_PATH);
  const privateKey = requireEnv(env, 'BASE_SEPOLIA_PRIVATE_KEY');
  const expectedEvmAddress = env.BASE_SEPOLIA_ADDRESS;
  const merchantSecret = requireEnv(env, 'MERCHANT1_SECRET');
  const merchantPublic = requireEnv(env, 'MERCHANT1_PUBLIC');
  if (!sdk.StrKey.isValidEd25519PublicKey(merchantPublic)) throw new Error('MERCHANT1_PUBLIC is not a valid Stellar G address');
  if (sdk.Keypair.fromSecret(merchantSecret).publicKey() !== merchantPublic) {
    throw new Error('MERCHANT1_SECRET does not match MERCHANT1_PUBLIC');
  }

  const { account, publicClient, walletClient } = evm.createBaseClients({ privateKey, rpcUrl: env.BASE_SEPOLIA_RPC_URL });
  if (expectedEvmAddress && account.address.toLowerCase() !== expectedEvmAddress.toLowerCase()) {
    throw new Error('BASE_SEPOLIA_PRIVATE_KEY does not match BASE_SEPOLIA_ADDRESS');
  }

  const cases = planCrosschainCases();
  const plan = planSummary(cases);
  if (cases.length !== 20) throw new Error(`expected 20 cases, got ${cases.length}`);

  console.log('== SettleFlow Volume 2: 20 live CCTP V2 cross-chain cases (Base Sepolia -> Stellar testnet) ==');
  console.log(`  EVM address: ${account.address}`);
  console.log(`  Merchant: ${merchantPublic}`);
  console.log(`  Planned burns: ${cases.length} cases, ${plan.totalBurnUnits} units (${plan.totalBurnUsdc} USDC), mix ${JSON.stringify(plan.statusCounts)}`);

  const ethBalance = await evm.getEthBalance(publicClient, account.address);
  const usdcBalance = await evm.getUsdcBalance(publicClient, account.address);
  const allowance = await evm.getUsdcAllowance(publicClient, account.address);
  const feed = await evm.getFastFeeQuote();
  console.log(`  Base Sepolia before: ${ethBalance} wei ETH, ${usdcBalance} USDC units, allowance ${allowance}`);
  const totalUnits = BigInt(plan.totalBurnUnits);
  const minEth = 100_000_000_000_000n; // 0.0001 ETH gas guard
  if (usdcBalance < totalUnits) {
    throw new Error(`insufficient Base Sepolia USDC balance: need ${plan.totalBurnUnits} units (${plan.totalBurnUsdc} USDC), have ${usdcBalance} units (${Number(usdcBalance) / 1e6} USDC), short ${(totalUnits - usdcBalance).toString()} units`);
  }
  if (ethBalance < minEth) {
    throw new Error(`insufficient Base Sepolia ETH balance for gas: need at least ${minEth} wei (0.0001 ETH), have ${ethBalance} wei`);
  }

  const forwarderBytes32 = cc.contractStrkeyToBytes32(config.CCTP_FORWARDER_CONTRACT_ID);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-cctp2-'));
  const store = new Store(path.join(tmp, 'store.json'));
  let approvalTxHash = null;
  let failed = 0;

  console.log(`  Fast fee quote: minimumFee=${feed.minimumFee} bps, maxFee formula 120%`);
  try {
    if (allowance < totalUnits) {
      const approval = await evm.approveUsdc({ publicClient, walletClient, amount: totalUnits });
      approvalTxHash = approval.txHash;
      console.log(`  USDC approve tx: ${approvalTxHash} (block ${approval.blockNumber})`);
    } else {
      console.log('  USDC allowance already covers total planned burn');
    }

    // Build all invoices and burn metadata before sending any burn.
    for (const c of cases) {
      const { protocolFee, maxFee } = evm.calculateFastFee(c.burnUnits, feed.minimumFee);
      assert(maxFee < c.burnUnits, 'maxFee must be below burn amount');
      const net = c.burnUnits - protocolFee;
      assert(net > 0n, 'fee consumes whole burn');
      const invoiceAmount = c.kind === 'exact' ? fromStroops(net * 10n) : c.invoiceAmount;
      const invoice = createInvoice(store, {
        customer: `CCTP2 ${c.kind} ${c.index}`,
        amount: invoiceAmount,
        asset: 'USDC',
        dueDate: '2026-12-31',
        receivingWallet: merchantPublic,
      }, { usdcIssuer: config.USDC_ISSUER });
      c.invoice = invoice;
      c.expectedFee = protocolFee;
      c.expectedNet = net;
      c.expectedCredited = fromStroops(net * 10n);
      c.maxFee = maxFee;
      c.hookMemo = c.kind === 'wrong-memo' ? c.wrongMemo : invoice.memoCode;
    }

    // Burn all 20 first so Circle attestations finalize in parallel.
    for (const c of cases) {
      try {
        const hookData = cc.buildHookData({ forwardRecipient: merchantPublic, memo: c.hookMemo });
        assert(hookData.length === 97, `expected 97-byte hook, got ${hookData.length}`);
        const burn = await evm.burnUsdcWithHook({
          publicClient,
          walletClient,
          amount: c.burnUnits,
          forwarderBytes32,
          hookData,
          maxFee: c.maxFee,
        });
        c.burnTxHash = burn.txHash;
        c.burnBlock = burn.blockNumber;
        console.log(`  burned case ${c.index} [${c.kind}] ${c.burnUnits} units tx=${burn.txHash}`);
      } catch (err) {
        failed += 1;
        c.burnError = err.message;
        console.log(`  BURN FAIL case ${c.index} [${c.kind}] ${err.message}`);
      }
    }

    async function processBurn(burnTxHash) {
      return cc.processCrosschainBurn(store, {
        burnTxHash,
        irisUrl: config.CROSSCHAIN_IRIS_URL,
        forwarderContractId: config.CCTP_FORWARDER_CONTRACT_ID,
        usdcIssuer: config.USDC_ISSUER,
        rpcUrl: config.SOROBAN_RPC_URL,
        relayerSecret: merchantSecret,
        timeoutMs: 300000,
        intervalMs: 5000,
        logger: (msg) => console.log(`    ${msg}`),
      });
    }

    const results = [];
    for (const c of cases) {
      if (!c.burnTxHash) {
        results.push({
          index: c.index, kind: c.kind, ok: false, error: c.burnError || 'burn did not complete',
        });
        continue;
      }
      try {
        const result = await processBurn(c.burnTxHash);
        assert(/^(0x)?[0-9a-f]{64}$/.test(result.mintTxHash || ''), `bad mintTxHash ${result.mintTxHash}`);
        assert(result.feeExecutedCanonical === String(c.expectedFee),
          `feeExecuted ${result.feeExecutedCanonical} != expected ${c.expectedFee}`);
        assert(result.netCanonical === c.expectedNet.toString(), 'net mismatch');
        assert(result.amount === c.expectedCredited, `credited ${result.amount} != ${c.expectedCredited}`);
        const after = store.getInvoiceByMemo(c.invoice.memoCode);
        if (c.kind === 'wrong-memo') {
          assert(result.status === 'UNMATCHED', `expected UNMATCHED got ${result.status}`);
          assert(after.status === 'UNPAID' && after.payments.length === 0, 'wrong memo must not credit invoice');
          assert(store.listUnmatchedTxIds().includes(c.burnTxHash), 'wrong memo burn not stored unmatched');
          assert(result.memo === c.wrongMemo, `parsed memo ${result.memo} != ${c.wrongMemo}`);
        } else {
          assert(result.status === c.expected, `expected ${c.expected} got ${result.status}`);
          assert(after.status === c.expected, `store expected ${c.expected} got ${after.status}`);
          assert(after.receivedAmount === result.amount, `received ${after.receivedAmount} != ${result.amount}`);
          assert(after.payments.length === 1 && after.payments[0].txId === c.burnTxHash, 'payment txId must be burn hash');
          if (c.kind === 'exact') assert(after.receivedAmount === after.amount, 'exact invoice not fully paid');
        }
        const dup = await processBurn(c.burnTxHash);
        assert(dup.duplicate === true && dup.status === c.expected, `duplicate must be no-op with ${c.expected}`);
        if (c.kind === 'wrong-memo') {
          assert(store.listPayments().filter((p) => p.txId === c.burnTxHash).length === 1, 'unmatched stored twice');
        } else {
          assert(store.getInvoiceByMemo(c.invoice.memoCode).payments.length === 1, 'duplicate credited twice');
        }
        results.push({
          index: c.index,
          kind: c.kind,
          ok: true,
          expected: c.expected,
          status: result.status,
          invoiceMemo: c.invoice.memoCode,
          sentMemo: c.hookMemo,
          invoiceAmount: after.amount,
          burnAmountCanonical: c.burnUnits.toString(),
          maxFeeCanonical: c.maxFee.toString(),
          feeExecutedCanonical: result.feeExecutedCanonical,
          netCanonical: result.netCanonical,
          creditedAmount: result.amount,
          burnTxHash: c.burnTxHash,
          burnBlock: c.burnBlock,
          mintTxHash: result.mintTxHash,
          mintLedger: result.mintLedger,
          exactlyOnceDuplicate: { duplicate: dup.duplicate, status: dup.status },
          invoiceStatus: after.status,
        });
        console.log(`  CASE ${c.index} [${c.kind}] PASS burn=${c.burnTxHash} mint=${result.mintTxHash} status=${result.status}`);
      } catch (err) {
        failed += 1;
        const after = store.getInvoiceByMemo(c.invoice.memoCode);
        results.push({
          index: c.index,
          kind: c.kind,
          ok: false,
          error: err.message,
          burnTxHash: c.burnTxHash,
          burnBlock: c.burnBlock,
          status: null,
          invoiceStatus: after ? after.status : null,
        });
        console.log(`  CASE ${c.index} [${c.kind}] FAIL ${err.message}`);
      }
    }

    const proof = {
      runAt: new Date().toISOString(),
      network: 'TESTNET',
      sourceChain: 'Base Sepolia (chainId 84532, CCTP domain 6)',
      destinationChain: 'Stellar testnet (CCTP domain 27)',
      iris: config.CROSSCHAIN_IRIS_URL,
      sorobanRpc: config.SOROBAN_RPC_URL,
      evmAddress: account.address,
      merchantWallet: merchantPublic,
      forwarder: config.CCTP_FORWARDER_CONTRACT_ID,
      tokenMessengerV2: evm.CCTP_EVM.tokenMessengerV2,
      baseSepoliaUsdc: evm.CCTP_EVM.baseSepoliaUsdc,
      usdcIssuer: config.USDC_ISSUER,
      feature: 'CCTP V2 cross-chain volume (Base Sepolia USDC -> Stellar testnet USDC)',
      method: 'depositForBurnWithHook(domain 27, mintRecipient=destinationCaller=CctpForwarder, hook=24 zero magic + version 0 + len + merchant G strkey + trailing SF-XXXXXX memo) -> Circle iris-api-sandbox attestation -> Stellar CctpForwarder.mint_and_forward -> deterministic reconciliation keyed exactly-once by Base burn tx hash',
      label: 'Base Sepolia testnet USDC (burned) -> Stellar testnet USDC (minted); testnet only',
      fastFeeMinimumBps: feed.minimumFee,
      approvalTxHash,
      baseSepoliaEthWeiBefore: ethBalance.toString(),
      baseSepoliaUsdcUnitsBefore: usdcBalance.toString(),
      plannedBurnUnits: plan.totalBurnUnits,
      plannedBurnUsdc: plan.totalBurnUsdc,
      caseCount: cases.length,
      statusCounts: results.reduce((acc, r) => { acc[r.status || 'FAILED'] = (acc[r.status || 'FAILED'] || 0) + 1; return acc; }, {}),
      expectedStatusCounts: plan.statusCounts,
      passed: results.filter((r) => r.ok).length,
      failed,
      allPassed: failed === 0 && results.length === cases.length && results.every((r) => r.ok),
      cases: results,
    };
    fs.mkdirSync(path.dirname(PROOF_PATH), { recursive: true });
    fs.writeFileSync(PROOF_PATH, `${JSON.stringify(proof, null, 2)}\n`);
    console.log(`  proof written: ${PROOF_PATH}`);
    console.log(`  result: ${proof.passed}/${proof.caseCount} passed, failed=${failed}, allPassed=${proof.allPassed}`);
    if (!proof.allPassed) process.exitCode = 1;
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

module.exports = { COUNTS, KIND_ORDER, planCrosschainCases, planSummary };
