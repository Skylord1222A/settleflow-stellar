'use strict';
// Base Sepolia CCTP V2 burn helpers for live proof runs.
// The EVM private key is used only in memory to construct a viem account and
// is never printed, logged, or returned.

const {
  createPublicClient, createWalletClient, http, parseAbi, erc20Abi,
} = require('viem');
const { baseSepolia } = require('viem/chains');
const { privateKeyToAccount } = require('viem/accounts');

const TOKEN_MESSENGER_V2_ABI = parseAbi([
  'function depositForBurnWithHook(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient, address burnToken, bytes32 destinationCaller, uint256 maxFee, uint32 minFinalityThreshold, bytes hookData) returns (uint64)',
]);

const CCTP_EVM = {
  sourceDomain: 6,
  destinationDomain: 27,
  tokenMessengerV2: '0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA',
  baseSepoliaUsdc: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
  irisUrl: 'https://iris-api-sandbox.circle.com',
  fastFinalityThreshold: 1000,
};

function createBaseClients({ privateKey, rpcUrl } = {}) {
  if (!privateKey) throw new Error('EVM private key is required (BASE_SEPOLIA_PRIVATE_KEY)');
  const transport = rpcUrl ? http(rpcUrl) : http();
  const account = privateKeyToAccount(privateKey);
  const publicClient = createPublicClient({ chain: baseSepolia, transport });
  const walletClient = createWalletClient({ account, chain: baseSepolia, transport });
  return { account, publicClient, walletClient };
}

async function getEthBalance(publicClient, address) {
  return publicClient.getBalance({ address });
}

async function getUsdcBalance(publicClient, address) {
  return publicClient.readContract({
    address: CCTP_EVM.baseSepoliaUsdc,
    abi: erc20Abi,
    functionName: 'balanceOf',
    args: [address],
  });
}

async function getUsdcAllowance(publicClient, owner, spender = CCTP_EVM.tokenMessengerV2) {
  return publicClient.readContract({
    address: CCTP_EVM.baseSepoliaUsdc,
    abi: erc20Abi,
    functionName: 'allowance',
    args: [owner, spender],
  });
}

async function approveUsdc({ publicClient, walletClient, amount, spender = CCTP_EVM.tokenMessengerV2 }) {
  const hash = await walletClient.writeContract({
    address: CCTP_EVM.baseSepoliaUsdc,
    abi: erc20Abi,
    functionName: 'approve',
    args: [spender, amount],
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error(`USDC approve transaction ${hash} reverted`);
  return { txHash: hash, blockNumber: receipt.blockNumber };
}

async function getFastFeeQuote({ irisUrl = CCTP_EVM.irisUrl, sourceDomain = CCTP_EVM.sourceDomain, destinationDomain = CCTP_EVM.destinationDomain, fetchImpl = fetch } = {}) {
  const base = String(irisUrl).replace(/\/+$/, '');
  const res = await fetchImpl(`${base}/v2/burn/USDC/fees/${sourceDomain}/${destinationDomain}`, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`Iris fee quote ${res.status}`);
  const fees = await res.json();
  const fast = (Array.isArray(fees) ? fees : []).find((f) => Number(f.finalityThreshold) === CCTP_EVM.fastFinalityThreshold);
  if (!fast) throw new Error('Iris fee quote has no fast transfer entry');
  return { minimumFee: Number(fast.minimumFee), finalityThreshold: Number(fast.finalityThreshold) };
}

// Circle's documented maxFee formula: protocol fee at minimumFee basis points
// plus a 20% buffer. Values are 6-decimal USDC subunits.
function calculateFastFee(amount, minimumFee) {
  const feeBpsHundredths = BigInt(Math.round(Number(minimumFee) * 100));
  const protocolFee = (BigInt(amount) * feeBpsHundredths) / 1_000_000n;
  const maxFee = (protocolFee * 120n) / 100n;
  return { protocolFee, maxFee };
}

async function burnUsdcWithHook({
  publicClient,
  walletClient,
  amount,
  destinationDomain = CCTP_EVM.destinationDomain,
  forwarderBytes32,
  hookData,
  maxFee,
  minFinalityThreshold = CCTP_EVM.fastFinalityThreshold,
}) {
  if (!forwarderBytes32 || !/^0x[0-9a-fA-F]{64}$/.test(forwarderBytes32)) {
    throw new Error('forwarderBytes32 must be 32-byte hex');
  }
  if (!hookData || !hookData.length) throw new Error('hookData is required');
  const hookHex = `0x${Buffer.from(hookData).toString('hex')}`;
  const hash = await walletClient.writeContract({
    address: CCTP_EVM.tokenMessengerV2,
    abi: TOKEN_MESSENGER_V2_ABI,
    functionName: 'depositForBurnWithHook',
    args: [
      BigInt(amount),
      Number(destinationDomain),
      forwarderBytes32,
      CCTP_EVM.baseSepoliaUsdc,
      forwarderBytes32,
      BigInt(maxFee),
      Number(minFinalityThreshold),
      hookHex,
    ],
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error(`depositForBurnWithHook transaction ${hash} reverted`);
  return { txHash: hash, blockNumber: receipt.blockNumber, hookHex };
}

module.exports = {
  CCTP_EVM,
  TOKEN_MESSENGER_V2_ABI,
  createBaseClients,
  getEthBalance,
  getUsdcBalance,
  getUsdcAllowance,
  approveUsdc,
  getFastFeeQuote,
  calculateFastFee,
  burnUsdcWithHook,
};
