'use strict';
// Live CCTP V2 cross-chain invoice proof run:
// Base Sepolia USDC burn (depositForBurnWithHook, domain 27, CctpForwarder) ->
// Circle iris-api-sandbox attestation -> Stellar CctpForwarder.mint_and_forward.
// Three real cases: exact -> PAID, partial -> PARTIAL, wrong memo -> UNMATCHED.
// Secrets are read from .env only, used in memory, and never printed.
// Writes proofs/crosschain.json with real transaction hashes.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { StrKey } = require('@stellar/stellar-sdk');
const config = require('../server/config');
const { Store } = require('../server/store');
const { createInvoice } = require('../server/invoices');
const { fromStroops } = require('../server/money');
const cc = require('../server/crosschain');
const evm = require('./lib/cctp-evm');
const { parseEnvFile } = require('./lib/wallets');

const ENV_PATH = path.join(process.cwd(), '.env');
const PROOF_PATH = path.join(process.cwd(), 'proofs', 'crosschain.json');
const TX_RE = /^(0x)?[0-9a-f]{64}$/;

function fail(msg) { throw new Error(msg); }
function assert(cond, msg) { if (!cond) fail(msg); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function requireEnv(env, key) {
  const v = env[key];
  if (!v) fail(`.env is missing ${key}`);
  return v;
}

async function main() {
  const env = parseEnvFile(ENV_PATH);
  const privateKey = requireEnv(env, 'BASE_SEPOLIA_PRIVATE_KEY');
  const expectedEvmAddress = env.BASE_SEPOLIA_ADDRESS;
  const merchantSecret = requireEnv(env, 'MERCHANT1_SECRET');
  const merchantPublic = requireEnv(env, 'MERCHANT1_PUBLIC');
  if (!StrKey.isValidEd25519PublicKey(merchantPublic)) fail('MERCHANT1_PUBLIC is not a valid Stellar G address');
  const merchantFromSecret = require('@stellar/stellar-sdk').Keypair.fromSecret(merchantSecret).publicKey();
  if (merchantFromSecret !== merchantPublic) fail('MERCHANT1_SECRET does not match MERCHANT1_PUBLIC');

  const { account, publicClient, walletClient } = evm.createBaseClients({ privateKey, rpcUrl: env.BASE_SEPOLIA_RPC_URL });
  if (expectedEvmAddress && account.address.toLowerCase() !== expectedEvmAddress.toLowerCase()) {
    fail('BASE_SEPOLIA_PRIVATE_KEY does not match BASE_SEPOLIA_ADDRESS');
  }

  const ethBalance = await evm.getEthBalance(publicClient, account.address);
  const usdcBalance = await evm.getUsdcBalance(publicClient, account.address);
  const feed = await evm.getFastFeeQuote();
  const forwarderBytes32 = cc.contractStrkeyToBytes32(config.CCTP_FORWARDER_CONTRACT_ID);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-cctp-live-'));
  const store = new Store(path.join(tmp, 'store.json'));
  const cases = [];
  let approvalTxHash = null;
  let failed = 0;

  console.log('== SettleFlow CCTP V2 live cross-chain proof (Base Sepolia -> Stellar testnet) ==');
  console.log(`  EVM address: ${account.address}`);
  console.log(`  Base Sepolia ETH: ${ethBalance} wei, USDC: ${usdcBalance} (6dp units)`);
  console.log(`  Merchant (hook forwardRecipient): ${merchantPublic}`);
  console.log(`  CctpForwarder: ${config.CCTP_FORWARDER_CONTRACT_ID}`);
  console.log(`  Fast fee quote: minimumFee=${feed.minimumFee} bps, maxFee formula 120%`);

  try {
    if (usdcBalance < 2_700_000n) fail(`insufficient Base Sepolia USDC: ${usdcBalance} < 2700000`);
    if (ethBalance === 0n) fail('Base Sepolia ETH balance is zero');
    const approval = await evm.approveUsdc({ publicClient, walletClient, amount: 10_000_000n });
    approvalTxHash = approval.txHash;
    console.log(`  USDC approve tx: ${approvalTxHash} (block ${approval.blockNumber})`);

    async function newInvoice(amount, customer) {
      return createInvoice(store, {
        customer,
        amount,
        asset: 'USDC',
        dueDate: '2026-12-31',
        receivingWallet: merchantPublic,
      }, { usdcIssuer: config.USDC_ISSUER });
    }

    async function processBurn(burnTxHash) {
      return cc.processCrosschainBurn(store, {
        burnTxHash,
        irisUrl: config.CROSSCHAIN_IRIS_URL,
        forwarderContractId: config.CCTP_FORWARDER_CONTRACT_ID,
        usdcIssuer: config.USDC_ISSUER,
        rpcUrl: config.SOROBAN_RPC_URL,
        relayerSecret: merchantSecret,
        timeoutMs: 240000,
        intervalMs: 5000,
        logger: (msg) => console.log(`    ${msg}`),
      });
    }

    async function runCase(index, kind, fn) {
      try {
        const rec = await fn(index, kind);
        assert(TX_RE.test(rec.burnTxHash), `bad burnTxHash ${rec.burnTxHash}`);
        assert(TX_RE.test(rec.mintTxHash), `bad mintTxHash ${rec.mintTxHash}`);
        cases.push({ index, kind, ok: true, ...rec });
        console.log(`  CASE ${index} [${kind}] PASS burn=${rec.burnTxHash} mint=${rec.mintTxHash} status=${rec.status}`);
      } catch (err) {
        failed += 1;
        cases.push({ index, kind, ok: false, error: err.message });
        console.log(`  CASE ${index} [${kind}] FAIL ${err.message}`);
      }
    }

    // Case 0: exact PAID. Burn 1.0 USDC; invoice equals expected net after fast fee.
    await runCase(0, 'exact -> PAID', async (index, kind) => {
      const burnAmount = 1_000_000n;
      const { protocolFee: expectedFee, maxFee } = evm.calculateFastFee(burnAmount, feed.minimumFee);
      const netExpected = burnAmount - expectedFee;
      assert(netExpected > 0n, 'expected fee consumes whole burn');
      assert(maxFee < burnAmount, 'maxFee must be below amount');
      const invoiceAmount = fromStroops(netExpected * 10n);
      const inv = await newInvoice(invoiceAmount, 'CCTP Exact Co');
      const hookData = cc.buildHookData({ forwardRecipient: merchantPublic, memo: inv.memoCode });
      assert(hookData.length === 97, `expected 97-byte hook, got ${hookData.length}`);
      const burn = await evm.burnUsdcWithHook({
        publicClient, walletClient, amount: burnAmount, forwarderBytes32, hookData, maxFee,
      });
      console.log(`    burned ${burnAmount} units (burn tx ${burn.txHash}); waiting for attestation + mint...`);
      const result = await processBurn(burn.txHash);
      const after = store.getInvoiceByMemo(inv.memoCode);
      assert(result.status === 'PAID', `expected PAID got ${result.status}`);
      assert(after.status === 'PAID', `store expected PAID got ${after.status}`);
      assert(after.receivedAmount === after.amount, `received ${after.receivedAmount} != ${after.amount}`);
      assert(after.payments.length === 1 && after.payments[0].txId === burn.txHash, 'payment txId must be the burn hash');
      assert(result.feeExecutedCanonical === String(expectedFee),
        `feeExecuted ${result.feeExecutedCanonical} != expected ${expectedFee}`);
      const dup = await processBurn(burn.txHash);
      assert(dup.duplicate === true && dup.status === 'PAID', 'duplicate burn must be a no-op');
      assert(store.getInvoiceByMemo(inv.memoCode).payments.length === 1, 'duplicate credited twice');
      return {
        memoCode: inv.memoCode,
        invoiceAmount,
        burnAmountCanonical: burnAmount.toString(),
        maxFeeCanonical: maxFee.toString(),
        feeExecutedCanonical: result.feeExecutedCanonical,
        netCanonical: result.netCanonical,
        creditedAmount: result.amount,
        forwardRecipient: result.forwardRecipient,
        hookLength: hookData.length,
        burnTxHash: burn.txHash,
        burnBlock: burn.blockNumber,
        mintTxHash: result.mintTxHash,
        mintLedger: result.mintLedger,
        expected: 'PAID',
        status: result.status,
        exactlyOnceDuplicate: { duplicate: dup.duplicate, status: dup.status, storedPayments: after.payments.length },
      };
    });

    // Case 1: partial payment -> PARTIAL. Invoice 0.7 USDC, burn 0.5 USDC.
    await runCase(1, 'partial -> PARTIAL', async () => {
      const invoiceAmount = '0.7';
      const burnAmount = 500_000n;
      const { maxFee } = evm.calculateFastFee(burnAmount, feed.minimumFee);
      const inv = await newInvoice(invoiceAmount, 'CCTP Partial Co');
      const hookData = cc.buildHookData({ forwardRecipient: merchantPublic, memo: inv.memoCode });
      const burn = await evm.burnUsdcWithHook({
        publicClient, walletClient, amount: burnAmount, forwarderBytes32, hookData, maxFee,
      });
      const result = await processBurn(burn.txHash);
      const after = store.getInvoiceByMemo(inv.memoCode);
      assert(result.status === 'PARTIAL', `expected PARTIAL got ${result.status}`);
      assert(after.status === 'PARTIAL', `store expected PARTIAL got ${after.status}`);
      assert(after.receivedAmount === result.amount, `received ${after.receivedAmount} != ${result.amount}`);
      assert(after.payments.length === 1 && after.payments[0].txId === burn.txHash, 'partial txId mismatch');
      const dup = await processBurn(burn.txHash);
      assert(dup.duplicate === true && dup.status === 'PARTIAL', 'duplicate partial must be a no-op');
      assert(store.getInvoiceByMemo(inv.memoCode).receivedAmount === result.amount, 'duplicate partial credited twice');
      return {
        memoCode: inv.memoCode,
        invoiceAmount: after.amount,
        burnAmountCanonical: burnAmount.toString(),
        maxFeeCanonical: maxFee.toString(),
        feeExecutedCanonical: result.feeExecutedCanonical,
        netCanonical: result.netCanonical,
        creditedAmount: result.amount,
        forwardRecipient: result.forwardRecipient,
        burnTxHash: burn.txHash,
        burnBlock: burn.blockNumber,
        mintTxHash: result.mintTxHash,
        mintLedger: result.mintLedger,
        expected: 'PARTIAL',
        status: result.status,
        exactlyOnceDuplicate: { duplicate: dup.duplicate, status: dup.status },
      };
    });

    // Case 2: wrong memo -> UNMATCHED. Invoice memo differs from hook trailing memo.
    await runCase(2, 'wrong memo -> UNMATCHED', async () => {
      const invoiceAmount = '0.6';
      const burnAmount = 200_000n;
      const { maxFee } = evm.calculateFastFee(burnAmount, feed.minimumFee);
      const inv = await newInvoice(invoiceAmount, 'CCTP Wrong Memo Co');
      const wrongMemo = 'SF-WRNG99';
      assert(wrongMemo !== inv.memoCode, 'wrong memo must differ from invoice memo');
      const hookData = cc.buildHookData({ forwardRecipient: merchantPublic, memo: wrongMemo });
      const burn = await evm.burnUsdcWithHook({
        publicClient, walletClient, amount: burnAmount, forwarderBytes32, hookData, maxFee,
      });
      const result = await processBurn(burn.txHash);
      const after = store.getInvoiceByMemo(inv.memoCode);
      assert(result.status === 'UNMATCHED', `expected UNMATCHED got ${result.status}`);
      assert(after.status === 'UNPAID' && after.payments.length === 0, 'wrong memo must not credit invoice');
      assert(store.listUnmatchedTxIds().includes(burn.txHash), 'wrong memo burn must be stored as unmatched');
      assert(result.memo === wrongMemo, `parsed memo ${result.memo} != ${wrongMemo}`);
      const dup = await processBurn(burn.txHash);
      assert(dup.duplicate === true && dup.status === 'UNMATCHED', 'duplicate unmatched must be a no-op');
      assert(store.listPayments().filter((p) => p.txId === burn.txHash).length === 1, 'unmatched stored twice');
      return {
        memoCode: inv.memoCode,
        sentWrongMemo: wrongMemo,
        invoiceAmount: after.amount,
        burnAmountCanonical: burnAmount.toString(),
        maxFeeCanonical: maxFee.toString(),
        feeExecutedCanonical: result.feeExecutedCanonical,
        netCanonical: result.netCanonical,
        creditedAmount: result.amount,
        forwardRecipient: result.forwardRecipient,
        burnTxHash: burn.txHash,
        burnBlock: burn.blockNumber,
        mintTxHash: result.mintTxHash,
        mintLedger: result.mintLedger,
        expected: 'UNMATCHED',
        status: result.status,
        invoiceStatusUnchanged: after.status,
        exactlyOnceDuplicate: { duplicate: dup.duplicate, status: dup.status },
      };
    });
  } catch (err) {
    failed += 1;
    cases.push({ ok: false, fatal: err.message });
    console.log(`  FATAL: ${err.message}`);
  } finally {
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
      feature: 'CCTP V2 cross-chain invoices (Base Sepolia USDC -> Stellar testnet USDC)',
      method: 'POST depositForBurnWithHook(domain 27, mintRecipient=destinationCaller=CctpForwarder, hook=24 zero magic + version 0 + len + merchant G strkey + trailing SF-XXXXXX memo), then Circle iris-api-sandbox /v2/messages/6 attestation, raw CCTP V2 message + hook memo parse, Stellar CctpForwarder.mint_and_forward(message, attestation), and deterministic reconciliation keyed exactly-once by Base burn tx hash',
      label: 'Base Sepolia testnet USDC (burned) -> Stellar testnet USDC (minted); testnet only',
      fastFeeMinimumBps: feed.minimumFee,
      approvalTxHash,
      caseCount: 3,
      passed: cases.filter((c) => c.ok).length,
      failed,
      allPassed: failed === 0 && cases.length === 3 && cases.every((c) => c.ok),
      cases,
    };
    fs.mkdirSync(path.dirname(PROOF_PATH), { recursive: true });
    fs.writeFileSync(PROOF_PATH, `${JSON.stringify(proof, null, 2)}\n`);
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log(`  proof written: ${PROOF_PATH}`);
    console.log(`  result: ${proof.passed}/${proof.caseCount} passed, allPassed=${proof.allPassed}`);
    if (!proof.allPassed) process.exitCode = 1;
  }
}

main().catch(async (err) => {
  console.error(`FATAL: ${err.message}`);
  process.exitCode = 1;
});
