'use strict';
// Browser-wallet (Varial, formerly Freighter) payment flow for Stellar TESTNET.
//
// Builds an unsigned payment / pathPaymentStrictReceive transaction for an
// invoice (exact memo included automatically), checks the payer's testnet
// account for funds and USDC trustline before the wallet prompts, and submits
// the signed XDR through Horizon. The private token is enforced by the HTTP
// layer; this module only deals with Stellar transactions.

const {
  Account, Asset, BASE_FEE, Keypair, Memo, Networks, Operation, StrKey, TransactionBuilder,
} = require('@stellar/stellar-sdk');
const { buildPaymentInstructions, quoteXlmPath, remainingStroops } = require('./agent');
const { toStroops, fromStroops, parsePositiveAmount } = require('./money');

const TESTNET_PASSPHRASE = Networks.TESTNET;
const BASE_FEE_STROOPS = BigInt(BASE_FEE); // 100 stroops = 0.00001 XLM
const BASE_RESERVE_STROOPS = 5_000_000n; // 0.5 XLM per reserve unit

function payError(statusCode, code, message, extra = {}) {
  return Object.assign(new Error(message), { statusCode, code, ...extra });
}

function isValidPublicKey(key) {
  return typeof key === 'string' && StrKey.isValidEd25519PublicKey(key);
}

function assetFromSpec(spec) {
  if (!spec || typeof spec !== 'object') throw new Error('asset object required');
  if (spec.code === 'XLM' || !spec.issuer) return Asset.native();
  return new Asset(spec.code, spec.issuer);
}

function opAssetMatches(asset, expected) {
  if (!asset || !expected) return false;
  if (expected.code === 'XLM') {
    return typeof asset.isNative === 'function' ? asset.isNative() : false;
  }
  if (typeof asset.isNative === 'function' && asset.isNative()) return false;
  return asset.code === expected.code && asset.issuer === expected.issuer;
}

function nativeBalanceStroops(account) {
  const native = (account.balances || []).find((b) => b.asset_type === 'native');
  if (!native) return 0n;
  try { return toStroops(native.balance); } catch { return 0n; }
}

// Spendable XLM after the account's minimum reserve
// (2 base reserves + subentries + sponsoring - sponsored, 0.5 XLM each).
function availableXlmStroops(account) {
  const reserveUnits = Math.max(
    0,
    2 + Number(account.subentry_count || 0)
      + Number(account.num_sponsoring || 0)
      - Number(account.num_sponsored || 0)
  );
  const reserve = BigInt(reserveUnits) * BASE_RESERVE_STROOPS;
  const balance = nativeBalanceStroops(account);
  return balance > reserve ? balance - reserve : 0n;
}

function findTrustline(account, asset) {
  return (account.balances || []).find((b) =>
    b.asset_type !== 'native'
    && b.asset_code === asset.code
    && b.asset_issuer === asset.issuer) || null;
}

function insufficientXlm(required, available, extra = '') {
  return payError(
    400,
    'LOW_BALANCE',
    `Low XLM balance: need ${fromStroops(required)} XLM after the account reserve`
      + `${extra}, but only ${fromStroops(available)} XLM is available. `
      + 'Add testnet XLM and try again.'
  );
}

function checkSufficientFunds(account, payment) {
  const availableXlm = availableXlmStroops(account);
  if (availableXlm < BASE_FEE_STROOPS) {
    throw insufficientXlm(BASE_FEE_STROOPS, availableXlm, ' for the network fee');
  }

  if (payment.op === 'pathPaymentStrictReceive') {
    const required = toStroops(payment.sendMax) + BASE_FEE_STROOPS;
    if (availableXlm < required) {
      throw insufficientXlm(required, availableXlm, ` (up to ${payment.sendMax} XLM + fee)`);
    }
    return;
  }

  if (payment.asset.code === 'XLM') {
    const required = toStroops(payment.amount) + BASE_FEE_STROOPS;
    if (availableXlm < required) {
      throw insufficientXlm(required, availableXlm, ` (${payment.amount} XLM + fee)`);
    }
    return;
  }

  const line = findTrustline(account, payment.asset);
  if (!line) {
    throw payError(
      400,
      'NO_TRUSTLINE',
      `Your wallet has no ${payment.asset.code} trustline for issuer ${payment.asset.issuer}. `
        + `Add the testnet ${payment.asset.code} trustline in Varial (formerly Freighter), then try again.`
    );
  }
  let balance = 0n;
  try { balance = toStroops(line.balance); } catch { balance = 0n; }
  const required = toStroops(payment.amount);
  if (balance < required) {
    throw payError(
      400,
      'LOW_BALANCE',
      `Low ${payment.asset.code} balance: need ${payment.amount} ${payment.asset.code}, `
        + `but only ${fromStroops(balance)} ${payment.asset.code} is available. `
        + `Add testnet ${payment.asset.code} and try again.`
    );
  }
}

async function fetchAccount(horizonUrl, publicKey) {
  const res = await fetch(`${horizonUrl.replace(/\/$/, '')}/accounts/${encodeURIComponent(publicKey)}`, {
    headers: { Accept: 'application/hal+json' },
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw payError(502, 'HORIZON_ERROR', `Horizon account lookup failed (${res.status}): ${body.slice(0, 160)}`);
  }
  return res.json();
}

function buildUnsignedTx({ publicKey, sequence, payment }) {
  const account = new Account(publicKey, sequence);
  let builder = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: TESTNET_PASSPHRASE,
  });
  if (payment.op === 'payment') {
    builder = builder.addOperation(Operation.payment({
      destination: payment.destination,
      asset: assetFromSpec(payment.asset),
      amount: payment.amount,
    }));
  } else if (payment.op === 'pathPaymentStrictReceive') {
    builder = builder.addOperation(Operation.pathPaymentStrictReceive({
      sendAsset: assetFromSpec(payment.sendAsset),
      sendMax: payment.sendMax,
      destination: payment.destination,
      destAsset: assetFromSpec(payment.destAsset),
      destAmount: payment.destAmount,
      path: (payment.path || []).map(assetFromSpec),
    }));
  } else {
    throw payError(400, 'UNSUPPORTED_OP', `unsupported payment operation "${payment.op}"`);
  }
  return builder
    .addMemo(Memo.text(String(payment.memo)))
    .setTimeout(60)
    .build();
}

function resolvePayAmountStroops(remaining, amount) {
  if (amount === undefined || amount === null) return remaining;
  try {
    return parsePositiveAmount(amount).stroops;
  } catch (err) {
    throw payError(400, 'INVALID_AMOUNT', err.message);
  }
}

async function preparePayment({ invoice, source, publicKey, horizonUrl, amount }) {
  if (!isValidPublicKey(publicKey)) {
    throw payError(400, 'INVALID_WALLET', 'publicKey must be a valid Stellar public key (G...)');
  }
  const remaining = remainingStroops(invoice);
  if (remaining <= 0n || invoice.toleranceApplied) {
    throw payError(409, 'ALREADY_SETTLED',
      `invoice is already settled (status ${invoice.status}) - nothing left to pay`);
  }
  const payStroops = resolvePayAmountStroops(remaining, amount);
  const src = typeof source === 'string' && source.trim()
    ? source.trim().toUpperCase()
    : invoice.asset.code;
  const invAsset = invoice.asset.code;
  if (src !== invAsset && !(invAsset === 'USDC' && src === 'XLM')) {
    throw payError(400, 'UNSUPPORTED_SOURCE',
      `paying a ${invAsset} invoice with ${src} is not supported `
        + `(supported sources: ${invAsset}, or XLM for USDC invoices)`);
  }

  let quote = null;
  if (src === 'XLM' && invAsset === 'USDC') {
    quote = await quoteXlmPath(horizonUrl, {
      destinationAsset: invoice.asset,
      destinationAmount: fromStroops(payStroops),
    });
  }
  const payment = buildPaymentInstructions(invoice, src, quote, { amountStroops: payStroops });

  const account = await fetchAccount(horizonUrl, publicKey);
  if (!account) {
    throw payError(
      400,
      'ACCOUNT_NOT_FUNDED',
      `This testnet account (${publicKey}) is not funded yet. `
        + 'Fund it with Friendbot (https://friendbot.stellar.org) and try again.'
    );
  }
  checkSufficientFunds(account, payment);

  const tx = buildUnsignedTx({ publicKey, sequence: account.sequence, payment });
  return {
    network: 'TESTNET',
    networkPassphrase: TESTNET_PASSPHRASE,
    publicKey,
    sequence: account.sequence,
    fee: BASE_FEE,
    memo: payment.memo,
    op: payment.op,
    source: payment.source,
    xdr: tx.toXDR(),
    hash: Buffer.from(tx.hash()).toString('hex'),
    payment,
  };
}

function parseSignedTx(xdr) {
  if (typeof xdr !== 'string' || !xdr.trim()) {
    throw payError(400, 'INVALID_XDR', 'signed transaction XDR is required');
  }
  let tx;
  try {
    tx = TransactionBuilder.fromXDR(xdr, TESTNET_PASSPHRASE);
  } catch {
    throw payError(400, 'INVALID_XDR', 'signed transaction is not a valid Stellar testnet transaction');
  }
  if (!tx || !Array.isArray(tx.operations)) {
    throw payError(400, 'INVALID_XDR', 'signed transaction is not a valid Stellar testnet transaction');
  }
  if (!tx.signatures || tx.signatures.length === 0) {
    throw payError(400, 'UNSIGNED_TX', 'transaction is not signed - sign it in Varial (formerly Freighter) and try again');
  }
  let signedBySource = false;
  try {
    const kp = Keypair.fromPublicKey(tx.source);
    const hash = Buffer.from(tx.hash());
    signedBySource = tx.signatures.some((sig) => {
      try {
        const raw = typeof sig.signature === 'function' ? sig.signature() : sig.signature?.value;
        if (!raw) return false;
        return kp.verify(hash, Buffer.from(raw));
      } catch { return false; }
    });
  } catch { signedBySource = false; }
  if (!signedBySource) {
    throw payError(400, 'INVALID_SIGNATURE', 'transaction signature does not match its source account');
  }
  return tx;
}

function validateSignedTx(xdr, invoice, options = {}) {
  const remaining = remainingStroops(invoice);
  if (remaining <= 0n || invoice.toleranceApplied) {
    throw payError(409, 'ALREADY_SETTLED',
      `invoice is already settled (status ${invoice.status}) - nothing left to pay`);
  }
  const explicitAmount = options && options.amount !== undefined && options.amount !== null;
  const expected = explicitAmount ? resolvePayAmountStroops(remaining, options.amount) : remaining;
  const tx = parseSignedTx(xdr);
  const memo = tx.memo && tx.memo.type === 'text'
    ? Buffer.from(tx.memo.value).toString('utf8')
    : '';
  if (memo !== invoice.memoCode) {
    throw payError(400, 'MEMO_MISMATCH', 'transaction memo must be exactly the invoice memo');
  }
  if (tx.operations.length !== 1) {
    throw payError(400, 'INVALID_OPERATION', 'transaction must contain exactly one payment operation');
  }
  const op = tx.operations[0];
  if (op.destination !== invoice.receivingWallet) {
    throw payError(400, 'DESTINATION_MISMATCH', 'transaction destination must be the invoice receiving wallet');
  }

  if (op.type === 'payment') {
    if (!opAssetMatches(op.asset, invoice.asset)) {
      throw payError(400, 'ASSET_MISMATCH',
        `transaction asset must match the invoice asset (${invoice.asset.code})`);
    }
    if (toStroops(op.amount) !== expected) {
      throw payError(409, 'AMOUNT_CHANGED', explicitAmount
        ? `transaction amount does not match the requested payment amount (${fromStroops(expected)} ${invoice.asset.code})`
        : `invoice remaining amount is ${fromStroops(expected)} ${invoice.asset.code} - request new instructions and try again`);
    }
  } else if (op.type === 'pathPaymentStrictReceive') {
    if (!opAssetMatches(op.sendAsset, { code: 'XLM' })) {
      throw payError(400, 'ASSET_MISMATCH', 'path payment must send native XLM');
    }
    if (!opAssetMatches(op.destAsset, invoice.asset)) {
      throw payError(400, 'ASSET_MISMATCH',
        `path payment destination asset must match the invoice asset (${invoice.asset.code})`);
    }
    if (toStroops(op.destAmount) !== expected) {
      throw payError(409, 'AMOUNT_CHANGED', explicitAmount
        ? `transaction amount does not match the requested payment amount (${fromStroops(expected)} ${invoice.asset.code})`
        : `invoice remaining amount is ${fromStroops(expected)} ${invoice.asset.code} - request new instructions and try again`);
    }
  } else {
    throw payError(400, 'INVALID_OPERATION',
      'transaction must be a payment or pathPaymentStrictReceive operation');
  }
  return tx;
}

async function submitHorizonTx(horizonUrl, xdr) {
  const res = await fetch(`${horizonUrl.replace(/\/$/, '')}/transactions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `tx=${encodeURIComponent(xdr)}`,
  });
  const text = await res.text().catch(() => '');
  if (!res.ok) {
    let detail = text.slice(0, 300);
    try {
      const parsed = JSON.parse(text);
      if (parsed?.extras?.result_codes) {
        detail = `result_codes=${JSON.stringify(parsed.extras.result_codes)}`;
      }
    } catch { /* keep raw */ }
    throw payError(502, 'SUBMIT_FAILED', `Horizon rejected the transaction: ${detail}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

async function waitForHorizonTx(horizonUrl, hash, { timeoutMs = 30000, intervalMs = 1500 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const res = await fetch(`${horizonUrl.replace(/\/$/, '')}/transactions/${encodeURIComponent(hash)}`, {
      headers: { Accept: 'application/hal+json' },
    });
    if (res.ok) {
      const tx = await res.json();
      if (tx.successful === true) return tx;
      throw payError(502, 'TX_FAILED', `Transaction ${hash} was included but failed on testnet`);
    }
    if (res.status !== 404) {
      const body = await res.text().catch(() => '');
      throw payError(502, 'HORIZON_ERROR', `Horizon transaction lookup failed (${res.status}): ${body.slice(0, 160)}`);
    }
    if (Date.now() > deadline) {
      throw payError(
        504,
        'TX_TIMEOUT',
        `Transaction ${hash} was submitted but confirmation timed out - it may still settle, and this page will update automatically`,
        { txHash: hash }
      );
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

async function submitSignedPayment({ invoice, xdr, horizonUrl, beforeSubmit, amount }) {
  const tx = validateSignedTx(xdr, invoice, { amount });
  if (beforeSubmit) await beforeSubmit();
  const submitted = await submitHorizonTx(horizonUrl, tx.toXDR());
  const hash = submitted.hash || Buffer.from(tx.hash()).toString('hex');
  const record = await waitForHorizonTx(horizonUrl, hash);
  return { txHash: hash, ledger: record.ledger, successful: true };
}

module.exports = {
  TESTNET_PASSPHRASE,
  preparePayment,
  parseSignedTx,
  validateSignedTx,
  submitSignedPayment,
  buildUnsignedTx,
  availableXlmStroops,
  checkSufficientFunds,
};
