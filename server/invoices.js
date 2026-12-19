'use strict';
// Invoice service: validation + creation, sitting between HTTP routes and
// the store/engine.

const { StrKey } = require('@stellar/stellar-sdk');
const { generateMemoCode, normalizeAsset } = require('./engine');
const { toStroops, fromStroops } = require('./money');
const { newId } = require('./store');

function createInvoice(store, input, { usdcIssuer } = {}) {
  const errors = [];
  const customer = typeof input.customer === 'string' ? input.customer.trim() : '';
  if (!customer) errors.push('customer is required');

  if (input.amount === undefined || input.amount === null || input.amount === '') {
    errors.push('amount is required');
  } else {
    try {
      if (toStroops(input.amount) <= 0n) errors.push('amount must be greater than 0');
    } catch {
      errors.push('amount must be a positive decimal number (max 7 decimals), e.g. "12.50"');
    }
  }

  let asset;
  try {
    asset = normalizeAsset(input.asset, usdcIssuer);
  } catch (err) {
    errors.push(err.message);
  }

  const receivingWallet = typeof input.receivingWallet === 'string' ? input.receivingWallet.trim() : '';
  if (!receivingWallet || !StrKey.isValidEd25519PublicKey(receivingWallet)) {
    errors.push('receivingWallet must be a valid Stellar public key (G...)');
  }

  const dueDate = typeof input.dueDate === 'string' ? input.dueDate.trim() : '';
  if (!dueDate || !/^\d{4}-\d{2}-\d{2}$/.test(dueDate) || Number.isNaN(Date.parse(dueDate))) {
    errors.push('dueDate must be a valid date in YYYY-MM-DD format');
  }

  if (errors.length > 0) {
    const err = new Error(errors.join('; '));
    err.statusCode = 400;
    err.details = errors;
    throw err;
  }

  const amountStr = fromStroops(toStroops(input.amount));
  const memoCode = generateMemoCode(store.listInvoices().map((i) => i.memoCode));

  const invoice = {
    id: newId(),
    memoCode,
    customer,
    amount: amountStr,
    asset,
    dueDate,
    receivingWallet,
    createdAt: new Date().toISOString(),
    payments: [],
    receivedAmount: fromStroops(0n),
    status: 'UNPAID',
  };

  // Auto-watch the receiving wallet so payments to it are scanned.
  store.addWallet(receivingWallet);
  return store.addInvoice(invoice);
}

module.exports = { createInvoice };
