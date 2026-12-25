'use strict';
// CCTP V2 cross-chain invoice payments: Base Sepolia USDC -> Stellar testnet.
//
// The payer burns USDC on Base Sepolia with depositForBurnWithHook, setting
// both mintRecipient and destinationCaller to Stellar's CctpForwarder. Hook
// data carries the merchant G strkey and a trailing SF-XXXXXX invoice memo.
// This module parses the raw V2 message/attestation from Circle's sandbox
// Iris API, invokes CctpForwarder.mint_and_forward on Stellar, and feeds the
// resulting payment into the existing deterministic matching engine.
//
// The Base Sepolia burn transaction hash is the canonical payment txId, so
// re-processing the same burn is a no-op (exactly-once crediting).

const sdk = require('@stellar/stellar-sdk');
const { StrKey } = sdk;
const { reconcile, applyReconciliation } = require('./engine');
const { fromStroops } = require('./money');

const CCTP = {
  sourceDomain: 6, // Base Sepolia
  destinationDomain: 27, // Stellar testnet
  baseSepoliaChainId: 84532,
  baseSepoliaChainIdHex: '0x14a34',
  irisUrl: 'https://iris-api-sandbox.circle.com',
  forwarderContractId: 'CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ',
  // Stellar destination TokenMessengerMinter: CCTP message `recipient`.
  tokenMessengerMinterContractId: 'CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP',
  tokenMessengerV2: '0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA',
  baseSepoliaUsdc: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
  fastFinalityThreshold: 1000,
};

const MEMO_RE = /^SF-[A-Z2-9]{6}$/;
const BURN_HASH_RE = /^0x[0-9a-f]{64}$/;

const OFFSET = {
  header: 148,
  burnToken: 152,
  mintRecipient: 184,
  amount: 216,
  messageSender: 248,
  maxFee: 280,
  feeExecuted: 312,
  expirationBlock: 344,
  hookData: 376,
};

function stripHex(value, label = 'hex') {
  if (typeof value !== 'string') throw new Error(`${label} must be a 0x-prefixed hex string`);
  const trimmed = value.trim();
  const raw = trimmed.startsWith('0x') || trimmed.startsWith('0X') ? trimmed.slice(2) : trimmed;
  if (raw.length === 0 || raw.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(raw)) {
    throw new Error(`${label} is not valid hex`);
  }
  return raw;
}

function hexToBuffer(value, label) {
  return Buffer.from(stripHex(value, label), 'hex');
}

function toBuffer(value, label = 'data') {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (typeof value === 'string') return hexToBuffer(value, label);
  throw new Error(`${label} must be a Buffer, Uint8Array or hex string`);
}

function bytes32Hex(buf) {
  return `0x${buf.toString('hex')}`;
}

function readU256(buf, offset) {
  return BigInt(`0x${buf.subarray(offset, offset + 32).toString('hex')}`);
}

function isValidForwardRecipient(strkey) {
  if (typeof strkey !== 'string') return false;
  return StrKey.isValidEd25519PublicKey(strkey)
    || StrKey.isValidMed25519PublicKey(strkey)
    || StrKey.isValidContract(strkey);
}

// Stellar contract strkey (C...) -> raw 32-byte payload as 0x-prefixed hex.
// Circle's CCTP Stellar docs use this exact representation for mintRecipient
// and destinationCaller on the source chain.
function contractStrkeyToBytes32(strkey) {
  if (!StrKey.isValidContract(strkey)) {
    throw new Error(`invalid Stellar contract strkey: ${strkey}`);
  }
  return `0x${Buffer.from(StrKey.decodeContract(strkey)).toString('hex')}`;
}

// Hook layout:
//   0..23  magic (24 zero bytes)
//   24..27 uint32 BE version (0)
//   28..31 uint32 BE length L of forwardRecipient
//   32..   forwardRecipient UTF-8 strkey, then optional integrator payload.
// SettleFlow appends the invoice memo SF-XXXXXX as the trailing payload.
function buildHookData({ forwardRecipient, memo } = {}) {
  if (!isValidForwardRecipient(forwardRecipient)) {
    throw new Error(`invalid forwardRecipient: ${forwardRecipient}`);
  }
  const memoText = memo === undefined || memo === null ? '' : String(memo);
  if (memoText && !MEMO_RE.test(memoText)) {
    throw new Error(`memo must match SF-XXXXXX, got: ${memoText}`);
  }
  const recipient = Buffer.from(forwardRecipient, 'utf8');
  const memoBytes = Buffer.from(memoText, 'utf8');
  const hook = Buffer.alloc(32 + recipient.length + memoBytes.length);
  hook.writeUInt32BE(0, 24);
  hook.writeUInt32BE(recipient.length, 28);
  recipient.copy(hook, 32);
  memoBytes.copy(hook, 32 + recipient.length);
  return hook;
}

function parseHookData(input) {
  const buf = toBuffer(input, 'hookData');
  if (buf.length < 32) throw new Error('hookData too short');
  for (let i = 0; i < 24; i++) {
    if (buf[i] !== 0) throw new Error('hookData magic must be 24 zero bytes');
  }
  const version = buf.readUInt32BE(24);
  if (version !== 0) throw new Error(`unsupported hookData version: ${version}`);
  const length = buf.readUInt32BE(28);
  if (length === 0 || 32 + length > buf.length) {
    throw new Error('hookData forwardRecipient length is out of bounds');
  }
  const forwardRecipient = buf.subarray(32, 32 + length).toString('utf8');
  if (!isValidForwardRecipient(forwardRecipient)) {
    throw new Error(`hookData forwardRecipient is not a Stellar strkey: ${forwardRecipient}`);
  }
  const extra = buf.subarray(32 + length);
  const extraText = extra.toString('utf8');
  const match = /(SF-[A-Z2-9]{6})$/.exec(extraText);
  return {
    version,
    forwardRecipient,
    extra,
    extraText,
    memo: match ? match[1] : null,
  };
}

// Parse a raw CCTP V2 MessageV2 + BurnMessageV2. Address fields are read from
// raw bytes because Iris returns them as null for Stellar destinations.
function parseCctpMessage(input) {
  const buf = toBuffer(input, 'message');
  if (buf.length < OFFSET.hookData) {
    throw new Error(`CCTP message too short: ${buf.length} bytes`);
  }
  const version = buf.readUInt32BE(0);
  const sourceDomain = buf.readUInt32BE(4);
  const destinationDomain = buf.readUInt32BE(8);
  const nonce = bytes32Hex(buf.subarray(12, 44));
  const sender = bytes32Hex(buf.subarray(44, 76));
  const recipient = bytes32Hex(buf.subarray(76, 108));
  const destinationCaller = bytes32Hex(buf.subarray(108, 140));
  const minFinalityThreshold = buf.readUInt32BE(140);
  const finalityThresholdExecuted = buf.readUInt32BE(144);

  const burnVersion = buf.readUInt32BE(148);
  const burnToken = bytes32Hex(buf.subarray(OFFSET.burnToken, OFFSET.burnToken + 32));
  const mintRecipient = bytes32Hex(buf.subarray(OFFSET.mintRecipient, OFFSET.mintRecipient + 32));
  const amount = readU256(buf, OFFSET.amount);
  const messageSender = bytes32Hex(buf.subarray(OFFSET.messageSender, OFFSET.messageSender + 32));
  const maxFee = readU256(buf, OFFSET.maxFee);
  const feeExecuted = readU256(buf, OFFSET.feeExecuted);
  const expirationBlock = readU256(buf, OFFSET.expirationBlock);
  const hookData = buf.subarray(OFFSET.hookData);

  let hook = null;
  let hookError = null;
  try {
    hook = parseHookData(hookData);
  } catch (err) {
    hookError = err.message;
  }

  return {
    version,
    sourceDomain,
    destinationDomain,
    nonce,
    sender,
    recipient,
    destinationCaller,
    minFinalityThreshold,
    finalityThresholdExecuted,
    burnVersion,
    burnToken,
    mintRecipient,
    amount,
    messageSender,
    maxFee,
    feeExecuted,
    expirationBlock,
    hookData,
    hook,
    hookError,
  };
}

function assertForwarderRouting(parsed, forwarderContractId = CCTP.forwarderContractId, tokenMessengerContractId = CCTP.tokenMessengerMinterContractId) {
  const forwarder = contractStrkeyToBytes32(forwarderContractId).toLowerCase();
  const tokenMessenger = contractStrkeyToBytes32(tokenMessengerContractId).toLowerCase();
  if (String(parsed.recipient).toLowerCase() !== tokenMessenger) {
    throw new Error('CCTP message recipient is not the Stellar TokenMessengerMinter');
  }
  const checks = [
    ['destinationCaller', parsed.destinationCaller],
    ['mintRecipient', parsed.mintRecipient],
  ];
  for (const [name, value] of checks) {
    if (String(value).toLowerCase() !== forwarder) {
      throw new Error(`CCTP message ${name} is not the Stellar CctpForwarder`);
    }
  }
}

// EVM user address embedded right-aligned in BurnMessageV2.messageSender.
function evmSenderAddress(bytes32) {
  const hex = String(bytes32).toLowerCase().replace(/^0x/, '');
  if (hex.length !== 64) return null;
  return `0x${hex.slice(24)}`;
}

function normalizeBurnTxHash(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  const withPrefix = trimmed.startsWith('0x') ? trimmed : `0x${trimmed}`;
  return BURN_HASH_RE.test(withPrefix) ? withPrefix : null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Circle sandbox fast-transfer fee quote. `minimumFee` is in basis points
// (1.3 bps on sandbox). Values are 6-decimal USDC subunits in calculations.
async function getFastFeeQuote({
  irisUrl = CCTP.irisUrl,
  sourceDomain = CCTP.sourceDomain,
  destinationDomain = CCTP.destinationDomain,
  fetchImpl = fetch,
} = {}) {
  const base = String(irisUrl).replace(/\/+$/, '');
  const res = await fetchImpl(`${base}/v2/burn/USDC/fees/${sourceDomain}/${destinationDomain}`, {
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) {
    throw Object.assign(new Error(`Iris fee quote ${res.status}`), { statusCode: 502 });
  }
  const fees = await res.json();
  const fast = (Array.isArray(fees) ? fees : []).find(
    (f) => Number(f.finalityThreshold) === CCTP.fastFinalityThreshold
  );
  if (!fast) {
    throw Object.assign(new Error('Iris fee quote has no fast transfer entry'), { statusCode: 502 });
  }
  const minimumFee = Number(fast.minimumFee);
  if (!Number.isFinite(minimumFee) || minimumFee < 0 || minimumFee >= 10000) {
    throw Object.assign(new Error(`Iris fee quote has invalid minimumFee: ${fast.minimumFee}`), { statusCode: 502 });
  }
  return { minimumFee, finalityThreshold: Number(fast.finalityThreshold) };
}

// Circle's documented maxFee formula: protocol fee at the minimumFee basis
// points plus a 20% buffer. Amounts are 6-decimal USDC subunits.
function calculateFastFee(amount, minimumFee) {
  const feeBpsHundredths = BigInt(Math.round(Number(minimumFee) * 100));
  const protocolFee = (BigInt(amount) * feeBpsHundredths) / 1_000_000n;
  const maxFee = (protocolFee * 120n) / 100n;
  return { protocolFee, maxFee };
}

// Smallest canonical burn amount whose net mint after the fast fee is at
// least `targetNet`. Because the per-unit net increases by 0 or 1, the
// minimal amount nets exactly `targetNet` for any fee below 100%.
function grossUpBurnAmount(targetNet, minimumFee) {
  if (typeof targetNet !== 'bigint' || targetNet <= 0n) {
    throw new Error('targetNet must be a positive BigInt');
  }
  const fee = Number(minimumFee);
  if (!Number.isFinite(fee) || fee < 0 || fee >= 10000) {
    throw new Error(`invalid fast-transfer fee: ${minimumFee}`);
  }
  const k = BigInt(Math.round(fee * 100));
  const net = (amount) => amount - (amount * k) / 1_000_000n;
  let low = targetNet;
  let high = targetNet + 1n;
  while (net(high) < targetNet) high *= 2n;
  while (low < high) {
    const mid = (low + high) / 2n;
    if (net(mid) >= targetNet) high = mid;
    else low = mid + 1n;
  }
  return low;
}

function selectCompleteMessage(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  return messages.find((m) => (
    String(m.status || '').toLowerCase() === 'complete'
    && typeof m.message === 'string' && m.message.length > 2
    && typeof m.attestation === 'string' && m.attestation.length > 2
  )) || null;
}

async function fetchIrisAttestation({
  irisUrl = CCTP.irisUrl,
  sourceDomain = CCTP.sourceDomain,
  burnTxHash,
  fetchImpl = fetch,
  timeoutMs = 240000,
  intervalMs = 5000,
  sleepImpl = sleep,
  logger = null,
} = {}) {
  const txId = normalizeBurnTxHash(burnTxHash);
  if (!txId) throw Object.assign(new Error('burnTxHash must be a 32-byte 0x-prefixed transaction hash'), { statusCode: 400 });
  const base = String(irisUrl).replace(/\/+$/, '');
  const url = `${base}/v2/messages/${sourceDomain}?transactionHash=${txId}`;
  const deadline = Date.now() + timeoutMs;
  let attempt = 0;
  for (;;) {
    attempt += 1;
    const res = await fetchImpl(url, { headers: { Accept: 'application/json' } });
    if (res.ok) {
      const body = await res.json();
      const complete = selectCompleteMessage(body);
      if (complete) return {
        message: complete.message,
        attestation: complete.attestation,
        status: complete.status,
        cctpVersion: complete.cctpVersion,
        eventNonce: complete.eventNonce,
        attempts: attempt,
      };
    } else if (res.status !== 404) {
      const detail = await res.text().catch(() => '');
      throw Object.assign(new Error(`Iris attestation ${res.status}: ${detail.slice(0, 200)}`), { statusCode: 502 });
    }
    if (Date.now() >= deadline) {
      throw Object.assign(new Error(`attestation not complete after ${attempt} attempt(s) for ${txId}`), { statusCode: 504 });
    }
    if (logger) logger(`iris pending for ${txId} (attempt ${attempt})`);
    await sleepImpl(intervalMs);
  }
}

// Invoke CctpForwarder.mint_and_forward(message, attestation) on Stellar.
// The relayer secret is used only in memory and is never returned/logged.
async function mintAndForwardStellar({
  rpcUrl = 'https://soroban-testnet.stellar.org',
  relayerSecret,
  forwarderContractId = CCTP.forwarderContractId,
  message,
  attestation,
  pollTimeoutMs = 90000,
} = {}) {
  if (!relayerSecret) throw Object.assign(new Error('Stellar relayer secret is not configured'), { statusCode: 503 });
  const messageBuf = toBuffer(message, 'message');
  const attestationBuf = toBuffer(attestation, 'attestation');
  const keypair = sdk.Keypair.fromSecret(relayerSecret);
  const server = new sdk.rpc.Server(rpcUrl, { allowHttp: false });
  const account = await server.getAccount(keypair.publicKey());

  let tx = new sdk.TransactionBuilder(account, {
    fee: sdk.BASE_FEE,
    networkPassphrase: sdk.Networks.TESTNET,
  })
    .addOperation(sdk.Operation.invokeContractFunction({
      contract: forwarderContractId,
      function: 'mint_and_forward',
      args: [
        sdk.nativeToScVal(messageBuf, { type: 'bytes' }),
        sdk.nativeToScVal(attestationBuf, { type: 'bytes' }),
      ],
    }))
    .setTimeout(60)
    .build();

  const sim = await server.simulateTransaction(tx);
  if (sdk.rpc.Api.isSimulationError(sim)) {
    throw Object.assign(new Error(`mint_and_forward simulation failed: ${String(sim.error || '').slice(0, 300)}`), { statusCode: 502 });
  }
  tx = sdk.rpc.assembleTransaction(tx, sim).build();
  tx.sign(keypair);
  const sent = await server.sendTransaction(tx);
  const txHash = sent?.hash
    || sent?.sendTransactionResponse?.hash
    || sent?.getTransactionResponse?.hash
    || sent?.getTransactionResponse?.txHash;
  if (!txHash) throw new Error('mint_and_forward submitted but no transaction hash was returned');

  const deadline = Date.now() + pollTimeoutMs;
  for (;;) {
    const resp = await server.getTransaction(txHash);
    if (resp.status === 'SUCCESS') {
      return { txHash: String(txHash), ledger: resp.ledger ?? null };
    }
    if (resp.status === 'FAILED') {
      throw Object.assign(new Error(`mint_and_forward transaction ${txHash} FAILED on Stellar`), { statusCode: 502 });
    }
    if (Date.now() >= deadline) {
      throw Object.assign(new Error(`timeout waiting for Stellar transaction ${txHash}`), { statusCode: 504 });
    }
    await sleep(2000);
  }
}

function statusForTx(store, txId) {
  if (store.listUnmatchedTxIds().includes(txId)) return { status: 'UNMATCHED', invoiceMemo: null };
  for (const inv of store.listInvoices()) {
    if ((inv.payments || []).some((p) => p.txId === txId)) {
      return { status: inv.status, invoiceMemo: inv.memoCode };
    }
  }
  return { status: 'UNMATCHED', invoiceMemo: null };
}

function readCrosschainRecord(store, txId) {
  if (typeof store.getCrosschain === 'function') return store.getCrosschain(txId);
  const map = store.data && store.data.crosschain;
  const key = String(txId).toLowerCase();
  return map && map[key] ? map[key] : null;
}

// Buyer-facing, read-only progress for one Base burn. Returns only stage
// metadata and the mint hash; never amounts, customer data or secrets.
function getCrosschainProgress(store, { burnTxHash, invoice } = {}) {
  const txId = normalizeBurnTxHash(burnTxHash);
  if (!txId) {
    throw Object.assign(new Error('burnTxHash must be a 32-byte 0x-prefixed transaction hash'), { statusCode: 400 });
  }
  const expectedMemo = invoice && invoice.memoCode ? String(invoice.memoCode).trim().toUpperCase() : '';
  const expectedRecipient = invoice && invoice.receivingWallet ? invoice.receivingWallet : '';
  const record = readCrosschainRecord(store, txId);
  const payment = store.listPayments().find((p) => p.txId === txId) || null;

  const validateOwnership = ({ memo, recipient }) => {
    if (expectedMemo && memo && String(memo).trim().toUpperCase() !== expectedMemo) {
      throw Object.assign(new Error('burn does not match this invoice'), { statusCode: 400 });
    }
    if (expectedRecipient && recipient && recipient !== expectedRecipient) {
      throw Object.assign(new Error('burn recipient does not match this invoice'), { statusCode: 400 });
    }
  };
  if (record) {
    validateOwnership({
      memo: record.memo || (record.payment && record.payment.memo) || '',
      recipient: record.forwardRecipient || (record.payment && record.payment.to) || '',
    });
  }
  if (payment) {
    validateOwnership({ memo: payment.memo || '', recipient: payment.to || '' });
  }

  const invoiceStatus = invoice ? invoice.status : null;
  const mintTxHash = record && record.mintTxHash ? record.mintTxHash : null;
  const recordStatus = record && record.status;
  if (payment || recordStatus === 'complete') {
    return {
      ok: true,
      burnTxHash: txId,
      stage: 'complete',
      progress: 'Stellar mint confirmed',
      message: 'Stellar mint confirmed; invoice update is completing.',
      mintTxHash,
      invoiceStatus,
    };
  }
  if (recordStatus === 'minted') {
    return {
      ok: true,
      burnTxHash: txId,
      stage: 'reconciling',
      progress: 'Stellar mint confirmed',
      message: 'Stellar mint confirmed; reconciling the invoice...',
      mintTxHash,
      invoiceStatus,
    };
  }
  if (recordStatus === 'pending') {
    return {
      ok: true,
      burnTxHash: txId,
      stage: 'waiting_stellar_mint',
      progress: 'Bridging / Waiting for Stellar mint...',
      message: 'Circle attestation received; waiting for the Stellar mint to confirm.',
      mintTxHash: null,
      invoiceStatus,
    };
  }
  return {
    ok: true,
    burnTxHash: txId,
    stage: 'bridging',
    progress: 'Bridging / Waiting for Stellar mint...',
    message: 'Base burn confirmed; bridging USDC with Circle and waiting for attestation.',
    mintTxHash: null,
    invoiceStatus,
  };
}

function writeCrosschainRecord(store, txId, record, save = true) {
  if (typeof store.setCrosschain === 'function') {
    return store.setCrosschain(txId, record, { save });
  }
  if (!store.data.crosschain || typeof store.data.crosschain !== 'object' || Array.isArray(store.data.crosschain)) {
    store.data.crosschain = {};
  }
  store.data.crosschain[String(txId).toLowerCase()] = record;
  if (save && typeof store.save === 'function') store.save();
  return record;
}

function deleteCrosschainRecord(store, txId, save = true) {
  if (typeof store.deleteCrosschain === 'function') {
    return store.deleteCrosschain(txId, { save });
  }
  if (store.data && store.data.crosschain) {
    delete store.data.crosschain[String(txId).toLowerCase()];
    if (save && typeof store.save === 'function') store.save();
  }
}

async function flushStore(store) {
  if (store && typeof store.flush === 'function') await store.flush();
}

function validateStoredPayment(store, payment, { memoFilter, recipientFilter, tenantId }) {
  if (memoFilter && String(payment.memo || '').toUpperCase() !== memoFilter) {
    throw Object.assign(new Error('burn does not match this invoice'), { statusCode: 400 });
  }
  if (recipientFilter && payment.to !== recipientFilter) {
    throw Object.assign(new Error('burn recipient does not match this invoice'), { statusCode: 400 });
  }
  if (tenantId && (!payment.memo || !store.getInvoiceByMemo(payment.memo, tenantId))) {
    throw Object.assign(new Error('invoice not found'), { statusCode: 404 });
  }
}

// Complete a previously persisted mint_and_forward without invoking Stellar
// again. Used after a crash between minting and saving the reconciled payment.
async function recoverCrosschainRecord(store, txId, record, { memoFilter, recipientFilter, tenantId }) {
  if (!record.payment || typeof record.payment !== 'object' || record.payment.txId !== txId) {
    throw Object.assign(new Error('persisted cross-chain recovery state is corrupt'), { statusCode: 500 });
  }
  const payment = {
    ...record.payment,
    asset: record.payment.asset && typeof record.payment.asset === 'object'
      ? { ...record.payment.asset }
      : record.payment.asset,
  };
  validateStoredPayment(store, payment, { memoFilter, recipientFilter, tenantId });

  const outcome = reconcile(store.listInvoices(), [payment]);
  const matched = outcome.applied.some((p) => p.txId === txId);
  const complete = {
    ...record,
    payment,
    status: 'complete',
    completedAt: new Date().toISOString(),
  };
  writeCrosschainRecord(store, txId, complete, false);
  applyReconciliation(store, outcome);
  await flushStore(store);
  const state = statusForTx(store, txId);

  return {
    ok: true,
    duplicate: false,
    recovered: true,
    txId,
    status: matched ? state.status : 'UNMATCHED',
    invoiceMemo: matched ? state.invoiceMemo : null,
    memo: record.memo || payment.memo,
    forwardRecipient: record.forwardRecipient || payment.to,
    amount: record.amount || payment.amount,
    burnAmountCanonical: record.burnAmountCanonical ?? null,
    feeExecutedCanonical: record.feeExecutedCanonical ?? null,
    netCanonical: record.netCanonical ?? null,
    mintTxHash: record.mintTxHash ?? null,
    mintLedger: record.mintLedger ?? null,
    attestationStatus: record.attestationStatus || 'complete',
    irisAttempts: record.irisAttempts ?? null,
  };
}

// Full pipeline for one Base Sepolia burn:
//   idempotency check -> Iris attestation -> raw message parse -> Stellar
//   mint_and_forward -> deterministic reconciliation by burn tx hash.
async function processCrosschainBurn(store, {
  burnTxHash,
  irisUrl = CCTP.irisUrl,
  sourceDomain = CCTP.sourceDomain,
  destinationDomain = CCTP.destinationDomain,
  forwarderContractId = CCTP.forwarderContractId,
  usdcIssuer,
  rpcUrl = 'https://soroban-testnet.stellar.org',
  relayerSecret,
  fetchImpl = fetch,
  mintAndForward = mintAndForwardStellar,
  timeoutMs = 240000,
  intervalMs = 5000,
  sleepImpl = sleep,
  logger = null,
  tenantId = null,
  expectedMemo = null,
  expectedRecipient = null,
} = {}) {
  const txId = normalizeBurnTxHash(burnTxHash);
  if (!txId) throw Object.assign(new Error('burnTxHash must be a 32-byte 0x-prefixed transaction hash'), { statusCode: 400 });
  if (!usdcIssuer) throw Object.assign(new Error('USDC issuer is not configured'), { statusCode: 500 });
  const memoFilter = typeof expectedMemo === 'string' && expectedMemo.trim()
    ? expectedMemo.trim().toUpperCase()
    : null;
  const recipientFilter = typeof expectedRecipient === 'string' && expectedRecipient.trim()
    ? expectedRecipient.trim()
    : null;

  // Exactly-once: the burn transaction hash is the canonical payment txId.
  const existing = store.listPayments().find((p) => p.txId === txId);
  if (existing) {
    // A duplicate must still belong to the invoice the caller is authorized for.
    validateStoredPayment(store, existing, { memoFilter, recipientFilter, tenantId });
    const state = statusForTx(store, txId);
    return {
      ok: true,
      duplicate: true,
      txId,
      status: state.status,
      invoiceMemo: state.invoiceMemo,
    };
  }

  // A previous attempt may have persisted recovery state before minting and
  // then died before saving the reconciled payment. Complete it without
  // calling mint_and_forward again.
  const persisted = readCrosschainRecord(store, txId);
  if (persisted) {
    return recoverCrosschainRecord(store, txId, persisted, {
      memoFilter, recipientFilter, tenantId,
    });
  }

  const att = await fetchIrisAttestation({
    irisUrl, sourceDomain, burnTxHash: txId, fetchImpl,
    timeoutMs, intervalMs, sleepImpl, logger,
  });
  const parsed = parseCctpMessage(att.message);
  if (parsed.sourceDomain !== sourceDomain) {
    throw Object.assign(new Error(`unexpected CCTP source domain ${parsed.sourceDomain}`), { statusCode: 400 });
  }
  if (parsed.destinationDomain !== destinationDomain) {
    throw Object.assign(new Error(`unexpected CCTP destination domain ${parsed.destinationDomain}`), { statusCode: 400 });
  }
  assertForwarderRouting(parsed, forwarderContractId);
  if (!parsed.hook) {
    throw Object.assign(new Error(`invalid CctpForwarder hook: ${parsed.hookError}`), { statusCode: 400 });
  }
  if (!parsed.hook.memo) {
    throw Object.assign(new Error('hook data has no trailing SF-XXXXXX invoice memo'), { statusCode: 400 });
  }
  if (memoFilter && parsed.hook.memo.toUpperCase() !== memoFilter) {
    throw Object.assign(new Error('burn does not match this invoice'), { statusCode: 400 });
  }
  if (recipientFilter && parsed.hook.forwardRecipient !== recipientFilter) {
    throw Object.assign(new Error('burn recipient does not match this invoice'), { statusCode: 400 });
  }
  if (tenantId && !store.getInvoiceByMemo(parsed.hook.memo, tenantId)) {
    throw Object.assign(new Error('invoice not found'), { statusCode: 404 });
  }
  if (parsed.feeExecuted > parsed.amount) {
    throw Object.assign(new Error('CCTP feeExecuted exceeds burn amount'), { statusCode: 400 });
  }
  const netCanonical = parsed.amount - parsed.feeExecuted;
  if (netCanonical <= 0n) {
    throw Object.assign(new Error('CCTP net minted amount is zero'), { statusCode: 400 });
  }
  // CCTP USDC amounts are 6-decimal subunits; Stellar USDC is 7-decimal.
  const amount = fromStroops(netCanonical * 10n);

  const payment = {
    txId,
    from: evmSenderAddress(parsed.messageSender) || 'base-sepolia',
    to: parsed.hook.forwardRecipient,
    amount,
    asset: { code: 'USDC', issuer: usdcIssuer },
    memo: parsed.hook.memo,
    ledgerCreatedAt: new Date().toISOString(),
  };
  const pendingRecord = {
    txId,
    status: 'pending',
    payment,
    memo: parsed.hook.memo,
    forwardRecipient: parsed.hook.forwardRecipient,
    amount,
    burnAmountCanonical: parsed.amount.toString(),
    feeExecutedCanonical: parsed.feeExecuted.toString(),
    netCanonical: netCanonical.toString(),
    attestationStatus: att.status || 'complete',
    irisAttempts: att.attempts ?? null,
    createdAt: new Date().toISOString(),
  };

  // Durable before minting: a crash after mint_and_forward can recover the
  // exact payment data and credit the invoice once.
  writeCrosschainRecord(store, txId, pendingRecord, true);
  try {
    await flushStore(store);
  } catch (err) {
    try {
      deleteCrosschainRecord(store, txId, true);
      await flushStore(store);
    } catch { /* preserve the original persistence error */ }
    throw Object.assign(new Error('could not persist cross-chain recovery state'), { statusCode: 503, cause: err });
  }

  let mint;
  try {
    mint = await mintAndForward({
      rpcUrl,
      relayerSecret,
      forwarderContractId,
      message: att.message,
      attestation: att.attestation,
    });
  } catch (err) {
    try {
      deleteCrosschainRecord(store, txId, true);
      await flushStore(store);
    } catch { /* preserve the original mint error */ }
    const raw = String(err && err.message ? err.message : err || '');
    if (/contract\s*,?\s*#13\b|error\s*\(\s*contract\s*,\s*#13\s*\)|\bcontract error\b.*\b13\b/i.test(raw)) {
      throw Object.assign(new Error(
        `Stellar mint failed (Contract #13): receiving wallet ${payment.to} is missing the USDC trustline for issuer ${usdcIssuer}. `
        + `Add the exact testnet USDC trustline (asset code USDC, issuer ${usdcIssuer}) to the receiving wallet, then click `
        + '"Resume interrupted payment" — do not pay again.'
      ), { statusCode: 400, code: 'NO_TRUSTLINE', cause: err });
    }
    throw err;
  }

  const mintedRecord = {
    ...pendingRecord,
    status: 'minted',
    mintTxHash: mint.txHash,
    mintLedger: mint.ledger ?? null,
    mintedAt: new Date().toISOString(),
  };
  writeCrosschainRecord(store, txId, mintedRecord, true);
  await flushStore(store);

  const outcome = reconcile(store.listInvoices(), [payment]);
  const matched = outcome.applied.some((p) => p.txId === txId);
  writeCrosschainRecord(store, txId, {
    ...mintedRecord,
    status: 'complete',
    completedAt: new Date().toISOString(),
  }, false);
  applyReconciliation(store, outcome);
  await flushStore(store);
  const state = statusForTx(store, txId);

  return {
    ok: true,
    duplicate: false,
    txId,
    status: matched ? state.status : 'UNMATCHED',
    invoiceMemo: matched ? state.invoiceMemo : null,
    memo: parsed.hook.memo,
    forwardRecipient: parsed.hook.forwardRecipient,
    amount,
    burnAmountCanonical: parsed.amount.toString(),
    feeExecutedCanonical: parsed.feeExecuted.toString(),
    netCanonical: netCanonical.toString(),
    mintTxHash: mint.txHash,
    mintLedger: mint.ledger ?? null,
    attestationStatus: att.status || 'complete',
    irisAttempts: att.attempts ?? null,
  };
}

module.exports = {
  CCTP,
  OFFSET,
  MEMO_RE,
  contractStrkeyToBytes32,
  buildHookData,
  parseHookData,
  parseCctpMessage,
  assertForwarderRouting,
  evmSenderAddress,
  normalizeBurnTxHash,
  getFastFeeQuote,
  calculateFastFee,
  grossUpBurnAmount,
  fetchIrisAttestation,
  mintAndForwardStellar,
  getCrosschainProgress,
  processCrosschainBurn,
};
