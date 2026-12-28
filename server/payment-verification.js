'use strict';
// Independent Stellar Horizon verification run before payment attestation.
// Classic payments are checked against the transaction and payment operation;
// CCTP payments are checked against the persisted Stellar mint transaction.
// Any unavailable or mismatched field throws, so callers never attest on a
// partial check.

const sdk = require('@stellar/stellar-sdk');
const { toStroops } = require('./money');
const { assetsEqual } = require('./engine');
const { paymentKeys } = require('./payment-identity');
const { parseCctpMessage, CCTP } = require('./crosschain');

const CLASSIC_OP_TYPES = new Set(['payment', 'path_payment_strict_send', 'path_payment_strict_receive']);
const TX_HASH_RE = /^[0-9a-f]{64}$/i;
const BURN_TX_RE = /^0x[0-9a-f]{64}$/i;
const DEFAULT_HORIZON_URL = 'https://horizon-testnet.stellar.org';

function assetLabel(asset) {
  if (!asset || !asset.code) return 'missing-asset';
  return asset.code === 'XLM' ? 'XLM' : `${asset.code}:${asset.issuer || 'missing-issuer'}`;
}

function normalizeMemo(tx) {
  if (!tx) return '';
  if (typeof tx.memo === 'string') return tx.memo;
  if (tx.memo && typeof tx.memo === 'object') return String(tx.memo.value ?? '');
  return '';
}

function operationAsset(op) {
  if (!op) return null;
  if (op.asset_type === 'native') return { code: 'XLM' };
  if (op.asset_type && String(op.asset_type).startsWith('credit_') && op.asset_code) {
    return { code: op.asset_code, issuer: op.asset_issuer };
  }
  return null;
}

function sameAmount(a, b) {
  try {
    return toStroops(a) === toStroops(b);
  } catch {
    return false;
  }
}

function parseAmount(value, label) {
  try {
    const stroops = toStroops(value);
    if (stroops <= 0n) throw new Error('must be greater than zero');
    return stroops;
  } catch (err) {
    throw new Error(`${label} is invalid: ${err.message}`);
  }
}

async function fetchJson(fetchFn, url) {
  let res;
  try {
    res = await fetchFn(url, { headers: { Accept: 'application/hal+json' } });
  } catch (err) {
    throw new Error(`Horizon request failed: ${err && err.message ? err.message : err}`);
  }
  if (!res || !res.ok) {
    const status = res && res.status !== undefined ? res.status : 'no response';
    const body = res && typeof res.text === 'function' ? await res.text().catch(() => '') : '';
    throw new Error(`Horizon ${status} for ${url}: ${String(body).slice(0, 160)}`);
  }
  return res.json();
}

function horizonBase(horizonUrl) {
  return String(horizonUrl || DEFAULT_HORIZON_URL).replace(/\/$/, '');
}

async function fetchTransaction(fetchFn, horizonUrl, txHash) {
  const base = horizonBase(horizonUrl);
  const tx = await fetchJson(fetchFn, `${base}/transactions/${encodeURIComponent(txHash)}`);
  if (!tx || String(tx.hash || '').toLowerCase() !== txHash.toLowerCase()) {
    throw new Error(`Horizon transaction hash mismatch for ${txHash}`);
  }
  if (tx.successful !== true) {
    throw new Error(`transaction ${txHash} failed on Stellar`);
  }
  const ledger = Number(tx.ledger);
  if (!Number.isSafeInteger(ledger) || ledger <= 0) {
    throw new Error(`transaction ${txHash} has no valid Horizon ledger`);
  }
  return { tx, ledger };
}

async function fetchOperations(fetchFn, horizonUrl, txHash) {
  const base = horizonBase(horizonUrl);
  const url = `${base}/transactions/${encodeURIComponent(txHash)}/operations?order=asc&limit=200`;
  const page = await fetchJson(fetchFn, url);
  const records = page && page._embedded && Array.isArray(page._embedded.records)
    ? page._embedded.records
    : [];
  return records;
}

function isConfirmedManualResolution(store, invoice, payment, op) {
  if (!payment || !payment.manualResolutionId || typeof store.getResolution !== 'function') return false;
  const resolution = store.getResolution(payment.manualResolutionId);
  if (!resolution || resolution.status !== 'CONFIRMED') return false;
  if (String(resolution.invoiceMemoCode || '').toUpperCase() !== String(invoice.memoCode || '').toUpperCase()) {
    return false;
  }
  if ((resolution.tenantId || 'default') !== (invoice.tenantId || 'default')) return false;
  if (resolution.to !== invoice.receivingWallet) return false;
  if (String(resolution.txId || '').toLowerCase() !== String(payment.txId || '').toLowerCase()) return false;
  if (resolution.originalMemo !== undefined && String(resolution.originalMemo) !== String(payment.memo ?? '')) {
    return false;
  }
  if (resolution.operationId && String(resolution.operationId) !== String(op.id ?? '')) return false;
  if (resolution.pagingToken && String(resolution.pagingToken) !== String(op.paging_token ?? op.id ?? '')) {
    return false;
  }
  const resolutionKeys = new Set(
    Array.isArray(resolution.paymentKeys) && resolution.paymentKeys.length
      ? resolution.paymentKeys
      : [resolution.paymentKey].filter(Boolean)
  );
  const keys = paymentKeys(payment);
  if (resolutionKeys.size > 0 && keys.length > 0 && !keys.some((k) => resolutionKeys.has(k))) {
    return false;
  }
  return true;
}

function checkMemo({ store, invoice, payment, op, onchainMemo }) {
  const paymentMemo = payment.memo === undefined || payment.memo === null ? '' : String(payment.memo);
  if (onchainMemo !== paymentMemo) {
    throw new Error(`memo mismatch: Horizon memo "${onchainMemo}" does not match payment memo "${paymentMemo}"`);
  }
  if (paymentMemo === String(invoice.memoCode ?? '')) return false;
  if (!isConfirmedManualResolution(store, invoice, payment, op)) {
    throw new Error(`memo mismatch: Horizon memo "${onchainMemo}" does not match invoice memo "${invoice.memoCode ?? ''}"`);
  }
  return true;
}

function checkCommonPaymentFields({ invoice, payment }) {
  if (payment.to !== undefined && payment.to !== null && payment.to !== ''
    && payment.to !== invoice.receivingWallet) {
    throw new Error(`stored payment recipient mismatch: ${payment.to} does not match invoice wallet ${invoice.receivingWallet}`);
  }
  if (!payment.asset || !assetsEqual(payment.asset, invoice.asset)) {
    throw new Error(`stored payment asset mismatch: ${assetLabel(payment.asset)} does not match invoice asset ${assetLabel(invoice.asset)}`);
  }
  return parseAmount(payment.amount, 'payment amount');
}

function selectClassicOperations(ops, payment, txHash) {
  if (payment.operationId !== undefined && payment.operationId !== null && String(payment.operationId) !== '') {
    const wanted = String(payment.operationId);
    const op = ops.find((o) => String(o.id) === wanted);
    if (!op) throw new Error(`operation ${wanted} not found in transaction ${txHash}`);
    return [op];
  }
  if (payment.pagingToken !== undefined && payment.pagingToken !== null && String(payment.pagingToken) !== '') {
    const wanted = String(payment.pagingToken);
    const op = ops.find((o) => String(o.id) === wanted || String(o.paging_token) === wanted);
    if (!op) throw new Error(`operation ${wanted} not found in transaction ${txHash}`);
    return [op];
  }
  const classic = ops.filter((o) => CLASSIC_OP_TYPES.has(o.type));
  if (classic.length === 0) throw new Error(`transaction ${txHash} contains no Stellar payment operation`);
  return classic;
}

async function verifyClassicPayment({ store, invoice, payment, horizonUrl, fetchFn, now }) {
  const txHash = String(payment.txId || '');
  if (!TX_HASH_RE.test(txHash)) {
    throw new Error(`invalid Stellar transaction hash: ${txHash || 'missing'}`);
  }
  const { tx, ledger } = await fetchTransaction(fetchFn, horizonUrl, txHash);
  const onchainMemo = normalizeMemo(tx);
  const paymentMemo = payment.memo === undefined || payment.memo === null ? '' : String(payment.memo);
  if (onchainMemo !== paymentMemo) {
    throw new Error(`memo mismatch: Horizon transaction memo "${onchainMemo}" does not match payment memo "${paymentMemo}"`);
  }
  const paymentStroops = checkCommonPaymentFields({ invoice, payment });
  const ops = await fetchOperations(fetchFn, horizonUrl, txHash);
  const candidates = selectClassicOperations(ops, payment, txHash);
  let lastError = null;
  for (const op of candidates) {
    try {
      const manual = checkMemo({ store, invoice, payment, op, onchainMemo });
      if (op.transaction_successful === false) {
        throw new Error(`operation ${op.id || 'unknown'} failed on Stellar`);
      }
      if (op.transaction_hash && String(op.transaction_hash).toLowerCase() !== txHash.toLowerCase()) {
        throw new Error(`operation ${op.id || 'unknown'} belongs to a different transaction`);
      }
      if (!CLASSIC_OP_TYPES.has(op.type)) {
        throw new Error(`operation ${op.id || 'unknown'} is not a Stellar payment operation`);
      }
      const onchainAsset = operationAsset(op);
      if (!assetsEqual(onchainAsset, invoice.asset)) {
        throw new Error(`asset mismatch: operation asset ${assetLabel(onchainAsset)} does not match invoice asset ${assetLabel(invoice.asset)}`);
      }
      if (op.to !== invoice.receivingWallet) {
        throw new Error(`recipient mismatch: operation paid ${op.to || 'missing'}, expected invoice wallet ${invoice.receivingWallet}`);
      }
      const opStroops = parseAmount(op.amount, 'operation amount');
      if (opStroops !== paymentStroops) {
        throw new Error(`amount mismatch: operation amount ${op.amount} does not match payment amount ${payment.amount}`);
      }
      const checkedAt = now();
      return {
        status: 'VERIFIED',
        txHash,
        ledger,
        operationId: String(op.id ?? op.paging_token ?? ''),
        checkedFields: {
          successful: true,
          recipient: true,
          asset: true,
          amount: true,
          memo: true,
        },
        expected: {
          recipient: invoice.receivingWallet,
          asset: assetLabel(invoice.asset),
          amount: String(payment.amount),
          memo: paymentMemo,
          invoiceMemo: String(invoice.memoCode ?? ''),
          manualResolution: manual,
          crosschain: false,
          memoSource: 'transaction',
        },
        checkedAt,
      };
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error(`transaction ${txHash} did not match payment`);
}

function decodeScVal(param) {
  if (!param || typeof param.value !== 'string') return null;
  try {
    return sdk.xdr.ScVal.fromXDR(param.value, 'base64');
  } catch {
    return null;
  }
}

function scvalBytes(sc) {
  if (!sc) return null;
  const raw = sc.bytes;
  if (!raw) return null;
  try {
    if (typeof raw === 'function') return Buffer.from(raw());
    if (raw.value) return Buffer.from(raw.value);
    if (Buffer.isBuffer(raw) || raw instanceof Uint8Array) return Buffer.from(raw);
  } catch {
    return null;
  }
  return null;
}

function scvalSymbol(sc) {
  if (!sc) return null;
  const raw = sc.sym;
  if (!raw) return null;
  try {
    if (typeof raw === 'function') return String(raw());
    if (raw.bytes) return Buffer.from(raw.bytes).toString('utf8');
    if (raw.value) return Buffer.from(raw.value).toString('utf8');
    return String(raw);
  } catch {
    return null;
  }
}

function scvalContractAddress(sc) {
  if (!sc || !sc.address) return null;
  const address = sc.address;
  try {
    const cid = typeof address === 'function' ? address().contractId() : address.contractId;
    const raw = cid && (cid.value || (typeof cid === 'function' ? cid() : cid));
    if (!raw) return null;
    return sdk.StrKey.encodeContract(Buffer.from(raw));
  } catch {
    return null;
  }
}

function parseCctpInvoke(op) {
  const params = Array.isArray(op.parameters) ? op.parameters : [];
  let functionName = null;
  let forwarder = null;
  const messages = [];
  for (const param of params) {
    const sc = decodeScVal(param);
    if (!sc) continue;
    if (!functionName) {
      const sym = scvalSymbol(sc);
      if (sym) functionName = sym;
    }
    if (!forwarder) {
      const contract = scvalContractAddress(sc);
      if (contract) forwarder = contract;
    }
    if (param.type === 'Bytes') {
      const bytes = scvalBytes(sc);
      if (!bytes) continue;
      try {
        const parsed = parseCctpMessage(bytes);
        if (parsed && parsed.hook) messages.push(parsed);
      } catch {
        // Circle's attestation bytes are also a Bytes parameter, not a message.
      }
    }
  }
  return { functionName, forwarder, messages };
}

function selectCctpOperations(ops, payment, txHash) {
  const matches = [];
  if (payment.operationId !== undefined && payment.operationId !== null && String(payment.operationId) !== '') {
    const wanted = String(payment.operationId);
    const op = ops.find((o) => String(o.id) === wanted);
    if (!op) throw new Error(`operation ${wanted} not found in transaction ${txHash}`);
    matches.push(op);
  } else if (payment.pagingToken !== undefined && payment.pagingToken !== null && String(payment.pagingToken) !== '') {
    const wanted = String(payment.pagingToken);
    const op = ops.find((o) => String(o.id) === wanted || String(o.paging_token) === wanted);
    if (!op) throw new Error(`operation ${wanted} not found in transaction ${txHash}`);
    matches.push(op);
  } else {
    for (const op of ops) {
      if (op.type === 'invoke_host_function') matches.push(op);
    }
  }
  if (matches.length === 0) throw new Error(`transaction ${txHash} contains no Stellar contract mint operation`);
  return matches;
}

function matchingBalanceChange(op, invoice, payment) {
  const changes = Array.isArray(op.asset_balance_changes) ? op.asset_balance_changes : [];
  const toRecipient = changes.filter((c) => c && c.to === invoice.receivingWallet);
  if (toRecipient.length === 0) {
    throw new Error(`recipient mismatch: Stellar mint did not deliver to invoice wallet ${invoice.receivingWallet}`);
  }
  const usdcChange = toRecipient.find((c) => (
    c.asset_type !== 'native'
    && c.asset_code === 'USDC'
    && c.asset_issuer === invoice.asset.issuer
  ));
  if (!usdcChange) {
    const actual = toRecipient[0];
    const actualAsset = actual.asset_type === 'native'
      ? { code: 'XLM' }
      : { code: actual.asset_code, issuer: actual.asset_issuer };
    throw new Error(`asset mismatch: Stellar mint delivered ${assetLabel(actualAsset)} to recipient, expected ${assetLabel(invoice.asset)}`);
  }
  if (!sameAmount(usdcChange.amount, payment.amount)) {
    throw new Error(`amount mismatch: Stellar mint delivered ${usdcChange.amount} to recipient, expected payment amount ${payment.amount}`);
  }
  return usdcChange;
}

async function verifyCctpPayment({ store, invoice, payment, horizonUrl, fetchFn, now }) {
  if (!invoice.asset || invoice.asset.code !== 'USDC' || !invoice.asset.issuer) {
    throw new Error(`invoice asset ${assetLabel(invoice.asset)} is not eligible for CCTP USDC verification`);
  }
  const paymentStroops = checkCommonPaymentFields({ invoice, payment });
  const burnTxHash = String(payment.txId || '');
  const record = typeof store.getCrosschain === 'function' ? store.getCrosschain(burnTxHash) : null;
  if (!record) throw new Error(`cross-chain recovery record missing for burn ${burnTxHash}`);
  if (record.status !== 'minted' && record.status !== 'complete') {
    throw new Error(`Stellar mint is not confirmed for burn ${burnTxHash}`);
  }
  const mintTxHash = String(record.mintTxHash || '');
  if (!TX_HASH_RE.test(mintTxHash)) {
    throw new Error(`cross-chain record has no valid Stellar mint transaction hash for burn ${burnTxHash}`);
  }
  if (record.memo !== undefined && String(record.memo) !== String(payment.memo ?? '')) {
    throw new Error(`stored cross-chain memo mismatch for burn ${burnTxHash}`);
  }
  if (record.forwardRecipient !== undefined && record.forwardRecipient !== invoice.receivingWallet) {
    throw new Error(`stored cross-chain recipient mismatch for burn ${burnTxHash}`);
  }
  if (record.amount !== undefined && !sameAmount(record.amount, payment.amount)) {
    throw new Error(`stored cross-chain amount mismatch for burn ${burnTxHash}`);
  }

  const { ledger } = await fetchTransaction(fetchFn, horizonUrl, mintTxHash);
  if (record.mintLedger !== undefined && record.mintLedger !== null
    && Number(record.mintLedger) !== ledger) {
    throw new Error(`Stellar mint ledger mismatch for burn ${burnTxHash}`);
  }
  const ops = await fetchOperations(fetchFn, horizonUrl, mintTxHash);
  const candidates = selectCctpOperations(ops, payment, mintTxHash);
  const expectedForwarder = CCTP.forwarderContractId;
  const paymentMemo = payment.memo === undefined || payment.memo === null ? '' : String(payment.memo);
  let lastError = null;

  for (const op of candidates) {
    try {
      if (op.transaction_successful === false) {
        throw new Error(`operation ${op.id || 'unknown'} failed on Stellar`);
      }
      if (op.transaction_hash && String(op.transaction_hash).toLowerCase() !== mintTxHash.toLowerCase()) {
        throw new Error(`operation ${op.id || 'unknown'} belongs to a different transaction`);
      }
      if (op.type !== 'invoke_host_function') {
        throw new Error(`operation ${op.id || 'unknown'} is not a Stellar contract mint`);
      }
      const parsed = parseCctpInvoke(op);
      if (parsed.functionName !== 'mint_and_forward') {
        throw new Error(`Stellar mint operation did not call mint_and_forward`);
      }
      if (!parsed.forwarder || parsed.forwarder !== expectedForwarder) {
        throw new Error(`Stellar mint operation did not target the CctpForwarder contract`);
      }
      if (parsed.messages.length === 0) {
        throw new Error(`Stellar mint operation has no decodable CCTP forward message`);
      }
      const message = parsed.messages.find((m) => m.hook && m.hook.memo === paymentMemo) || parsed.messages[0];
      if (!message.hook) throw new Error('CCTP forward message has no valid hook');
      if (message.hook.memo !== paymentMemo) {
        throw new Error(`memo mismatch: CCTP hook memo "${message.hook.memo || ''}" does not match payment memo "${paymentMemo}"`);
      }
      if (message.hook.forwardRecipient !== invoice.receivingWallet) {
        throw new Error(`recipient mismatch: CCTP forward recipient ${message.hook.forwardRecipient || 'missing'} does not match invoice wallet ${invoice.receivingWallet}`);
      }
      if (message.feeExecuted > message.amount) {
        throw new Error('amount mismatch: CCTP fee exceeds burn amount');
      }
      const netStroops = (message.amount - message.feeExecuted) * 10n;
      if (netStroops <= 0n || netStroops !== paymentStroops) {
        throw new Error(`amount mismatch: CCTP forward amount does not match payment amount ${payment.amount}`);
      }
      const balanceChange = matchingBalanceChange(op, invoice, payment);
      const manual = checkMemo({ store, invoice, payment, op, onchainMemo: paymentMemo });
      const checkedAt = now();
      return {
        status: 'VERIFIED',
        txHash: mintTxHash,
        ledger,
        operationId: String(op.id ?? op.paging_token ?? ''),
        checkedFields: {
          successful: true,
          recipient: true,
          asset: true,
          amount: true,
          memo: true,
        },
        expected: {
          recipient: invoice.receivingWallet,
          asset: assetLabel(invoice.asset),
          amount: String(payment.amount),
          memo: paymentMemo,
          invoiceMemo: String(invoice.memoCode ?? ''),
          manualResolution: manual,
          crosschain: true,
          memoSource: 'cctp_hook',
          paymentTxId: burnTxHash,
          deliveredAmount: balanceChange.amount,
        },
        checkedAt,
      };
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error(`Stellar mint transaction ${mintTxHash} did not match payment`);
}

async function verifyPaymentOnHorizon({
  store,
  invoice,
  payment,
  horizonUrl = DEFAULT_HORIZON_URL,
  fetchImpl = null,
  now = () => new Date().toISOString(),
} = {}) {
  if (!store) throw new Error('payment verification requires a store');
  if (!invoice) throw new Error('payment verification requires an invoice');
  if (!payment) throw new Error('payment verification requires a payment');
  const fetchFn = fetchImpl || fetch;
  if (BURN_TX_RE.test(String(payment.txId || ''))) {
    return verifyCctpPayment({ store, invoice, payment, horizonUrl, fetchFn, now });
  }
  return verifyClassicPayment({ store, invoice, payment, horizonUrl, fetchFn, now });
}

module.exports = {
  verifyPaymentOnHorizon,
  assetLabel,
  normalizeMemo,
};
