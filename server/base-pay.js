'use strict';
// Phase 4: pay a Stellar-testnet USDC invoice from a Base Sepolia browser
// wallet through Circle CCTP V2.
//
// The server builds the exact, fee-aware burn plan and calldata; the browser
// wallet only approves USDC and sends the burn. Reuses server/crosschain.js
// for the forwarder hook bytes, fee math, Circle attestation polling and
// Stellar mint_and_forward processing.

const { encodeFunctionData, parseAbi, erc20Abi } = require('viem');
const cc = require('./crosschain');
const { toStroops, fromStroops, parsePositiveAmount } = require('./money');

const { CCTP } = cc;

const BASE_SEPOLIA = {
  chainId: CCTP.baseSepoliaChainId,
  chainIdHex: CCTP.baseSepoliaChainIdHex,
  name: 'Base Sepolia',
  rpcUrls: ['https://sepolia.base.org'],
  blockExplorerUrls: ['https://sepolia.basescan.org'],
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
};

const TOKEN_MESSENGER_V2_ABI = parseAbi([
  'function depositForBurnWithHook(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient, address burnToken, bytes32 destinationCaller, uint256 maxFee, uint32 minFinalityThreshold, bytes hookData) returns (uint64)',
]);

function basePayError(statusCode, code, message) {
  return Object.assign(new Error(message), { statusCode, code });
}

// 6-decimal canonical USDC units <-> decimal display string.
function canonicalToDecimal(canonical) {
  if (typeof canonical !== 'bigint' || canonical < 0n) {
    throw basePayError(500, 'INVALID_AMOUNT', 'canonical amount must be a non-negative BigInt');
  }
  return fromStroops(canonical * 10n);
}

function basePaymentTarget(invoice, amount) {
  if (!invoice || typeof invoice !== 'object') {
    throw basePayError(400, 'INVALID_INVOICE', 'invoice is required');
  }
  if (!invoice.asset || invoice.asset.code !== 'USDC') {
    throw basePayError(400, 'UNSUPPORTED_ASSET',
      'Base Sepolia USDC payments are only supported for USDC invoices');
  }
  const total = toStroops(invoice.amount);
  const received = toStroops(String(invoice.receivedAmount ?? '0'));
  const invoiceRemainingStroops = total - received;
  if (invoiceRemainingStroops <= 0n || invoice.toleranceApplied) {
    throw basePayError(409, 'ALREADY_SETTLED',
      `invoice is already settled (status ${invoice.status}) - nothing left to pay`);
  }
  let targetStroops = invoiceRemainingStroops;
  if (amount !== undefined && amount !== null) {
    try {
      targetStroops = parsePositiveAmount(amount).stroops;
    } catch (err) {
      throw basePayError(400, 'INVALID_AMOUNT', err.message);
    }
  }
  // Base Sepolia USDC has 6 decimals while Stellar USDC has 7 decimals.
  // A target with a non-zero 7th decimal cannot be matched exactly.
  if (targetStroops % 10n !== 0n) {
    throw basePayError(400, 'UNSUPPORTED_PRECISION',
      'Base Sepolia USDC has 6 decimals, so this payment amount cannot be paid exactly from Base');
  }
  return {
    remainingStroops: targetStroops,
    invoiceRemainingStroops,
    targetCanonical: targetStroops / 10n,
    remaining: fromStroops(targetStroops),
    invoiceRemaining: fromStroops(invoiceRemainingStroops),
  };
}

function buildBasePaymentPlan({
  invoice,
  amount,
  feeQuote,
  forwarderContractId = CCTP.forwarderContractId,
  usdcToken = CCTP.baseSepoliaUsdc,
  tokenMessengerV2 = CCTP.tokenMessengerV2,
} = {}) {
  const target = basePaymentTarget(invoice, amount);
  const rawFee = feeQuote && feeQuote.minimumFee;
  const minimumFee = typeof rawFee === 'number' ? rawFee : Number.NaN;
  if (!Number.isFinite(minimumFee) || minimumFee < 0 || minimumFee >= 10000) {
    throw basePayError(502, 'INVALID_FEE_QUOTE', `invalid CCTP fast fee quote: ${rawFee}`);
  }
  const thresholdValue = Number(feeQuote && feeQuote.finalityThreshold);
  const finalityThreshold = Number.isFinite(thresholdValue)
    ? thresholdValue
    : CCTP.fastFinalityThreshold;

  const burnAmountCanonical = cc.grossUpBurnAmount(target.targetCanonical, minimumFee);
  const { protocolFee, maxFee } = cc.calculateFastFee(burnAmountCanonical, minimumFee);
  if (maxFee >= burnAmountCanonical) {
    throw basePayError(502, 'FEE_TOO_HIGH', 'CCTP fast-transfer fee leaves no net amount for the invoice');
  }
  const netCanonical = burnAmountCanonical - protocolFee;
  if (netCanonical !== target.targetCanonical) {
    throw basePayError(500, 'PLAN_MISMATCH', 'fee gross-up did not produce the exact invoice net amount');
  }

  const hookData = cc.buildHookData({
    forwardRecipient: invoice.receivingWallet,
    memo: invoice.memoCode,
  });
  const forwarderBytes32 = cc.contractStrkeyToBytes32(forwarderContractId);

  const approveData = encodeFunctionData({
    abi: erc20Abi,
    functionName: 'approve',
    args: [tokenMessengerV2, burnAmountCanonical],
  });
  const burnData = encodeFunctionData({
    abi: TOKEN_MESSENGER_V2_ABI,
    functionName: 'depositForBurnWithHook',
    args: [
      burnAmountCanonical,
      CCTP.destinationDomain,
      forwarderBytes32,
      usdcToken,
      forwarderBytes32,
      maxFee,
      finalityThreshold,
      `0x${hookData.toString('hex')}`,
    ],
  });

  return {
    network: 'BASE_SEPOLIA',
    chainId: BASE_SEPOLIA.chainId,
    chainIdHex: BASE_SEPOLIA.chainIdHex,
    chainName: BASE_SEPOLIA.name,
    rpcUrl: BASE_SEPOLIA.rpcUrls[0],
    blockExplorerUrl: BASE_SEPOLIA.blockExplorerUrls[0],
    sourceDomain: CCTP.sourceDomain,
    destinationDomain: CCTP.destinationDomain,
    memo: invoice.memoCode,
    receivingWallet: invoice.receivingWallet,
    forwarderContractId,
    forwarderBytes32,
    tokenMessengerV2,
    usdcToken,
    minFinalityThreshold: finalityThreshold,
    fee: {
      minimumFee,
      protocolFeeCanonical: protocolFee.toString(),
      maxFeeCanonical: maxFee.toString(),
      protocolFee: canonicalToDecimal(protocolFee),
      maxFee: canonicalToDecimal(maxFee),
    },
    remaining: target.remaining,
    invoiceRemaining: target.invoiceRemaining,
    targetCanonical: target.targetCanonical.toString(),
    target: canonicalToDecimal(target.targetCanonical),
    burnAmountCanonical: burnAmountCanonical.toString(),
    burnAmount: canonicalToDecimal(burnAmountCanonical),
    netCanonical: netCanonical.toString(),
    net: canonicalToDecimal(netCanonical),
    hookData: `0x${hookData.toString('hex')}`,
    calls: {
      approve: { to: usdcToken, data: approveData, value: '0x0' },
      burn: { to: tokenMessengerV2, data: burnData, value: '0x0' },
    },
  };
}

async function prepareBasePayment({
  invoice,
  amount,
  irisUrl = CCTP.irisUrl,
  forwarderContractId = CCTP.forwarderContractId,
  usdcToken = CCTP.baseSepoliaUsdc,
  tokenMessengerV2 = CCTP.tokenMessengerV2,
  fetchImpl = fetch,
} = {}) {
  // Validate the invoice and selected amount before any outbound fee-quote request.
  basePaymentTarget(invoice, amount);
  const feeQuote = await cc.getFastFeeQuote({
    irisUrl,
    sourceDomain: CCTP.sourceDomain,
    destinationDomain: CCTP.destinationDomain,
    fetchImpl,
  });
  return buildBasePaymentPlan({
    invoice,
    amount,
    feeQuote,
    forwarderContractId,
    usdcToken,
    tokenMessengerV2,
  });
}

async function processBasePayment(store, {
  invoice,
  burnTxHash,
  usdcIssuer,
  ...deps
} = {}) {
  if (!invoice || typeof invoice !== 'object') {
    throw basePayError(400, 'INVALID_INVOICE', 'invoice is required');
  }
  if (!invoice.asset || invoice.asset.code !== 'USDC') {
    throw basePayError(400, 'UNSUPPORTED_ASSET',
      'Base Sepolia USDC payments are only supported for USDC invoices');
  }
  const txId = cc.normalizeBurnTxHash(burnTxHash);
  if (!txId) {
    throw basePayError(400, 'INVALID_BURN_HASH', 'burnTxHash must be a 32-byte 0x-prefixed transaction hash');
  }
  return cc.processCrosschainBurn(store, {
    burnTxHash: txId,
    usdcIssuer,
    expectedMemo: invoice.memoCode,
    expectedRecipient: invoice.receivingWallet,
    ...deps,
  });
}

module.exports = {
  BASE_SEPOLIA,
  TOKEN_MESSENGER_V2_ABI,
  canonicalToDecimal,
  basePaymentTarget,
  buildBasePaymentPlan,
  prepareBasePayment,
  processBasePayment,
};
