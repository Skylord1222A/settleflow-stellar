'use strict';
// Invoice service: validation + creation, sitting between HTTP routes and
// the store/engine.

const { StrKey } = require('@stellar/stellar-sdk');
const crypto = require('crypto');
const { generateMemoCode, normalizeAsset } = require('./engine');
const { toStroops, fromStroops } = require('./money');
const { newId } = require('./store');
const { generateCustomerSalt } = require('../scripts/lib/attest');

function isValidDueDate(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return day <= daysInMonth;
}

function createInvoice(store, input, { usdcIssuer, tenantId } = {}) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    const err = new Error('request body must be a JSON object');
    err.statusCode = 400;
    err.details = ['request body must be a JSON object'];
    throw err;
  }
  const errors = [];
  const customer = typeof input.customer === 'string' ? input.customer.trim() : '';
  if (!customer) errors.push('customer is required');

  let amountStroops = null;
  if (input.amount === undefined || input.amount === null || input.amount === '') {
    errors.push('amount is required');
  } else {
    try {
      amountStroops = toStroops(input.amount);
      if (amountStroops <= 0n) {
        amountStroops = null;
        errors.push('amount must be greater than 0');
      }
    } catch {
      errors.push('amount must be a positive decimal number (max 7 decimals), e.g. "12.50"');
    }
  }

  let toleranceStroops = 0n;
  if (input.feeTolerance !== undefined && input.feeTolerance !== null && input.feeTolerance !== '') {
    try {
      toleranceStroops = toStroops(input.feeTolerance);
      if (toleranceStroops < 0n) {
        errors.push('feeTolerance must be zero or positive');
      } else if (amountStroops !== null && toleranceStroops >= amountStroops) {
        errors.push('feeTolerance must be less than amount');
      }
    } catch {
      errors.push('feeTolerance must be a non-negative decimal number (max 7 decimals), e.g. "0.01"');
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
  if (!dueDate || !isValidDueDate(dueDate)) {
    errors.push('dueDate must be a valid date in YYYY-MM-DD format');
  }

  if (errors.length > 0) {
    const err = new Error(errors.join('; '));
    err.statusCode = 400;
    err.details = errors;
    throw err;
  }

  const amountStr = fromStroops(amountStroops);
  const toleranceStr = fromStroops(toleranceStroops);
  const memoCode = generateMemoCode(store.listInvoices().map((i) => i.memoCode));

  const invoice = {
    id: newId(),
    memoCode,
    customer,
    customerSalt: generateCustomerSalt(),
    amount: amountStr,
    asset,
    feeTolerance: toleranceStr,
    dueDate,
    receivingWallet,
    // Private payment link token: the merchant shares /pay/SF-XXXXXX?token=...
    // with the buyer. Public views show memo + status only until this token.
    privateToken: crypto.randomBytes(24).toString('hex'),
    createdAt: new Date().toISOString(),
    payments: [],
    receivedAmount: fromStroops(0n),
    shortfallAmount: amountStr,
    toleranceApplied: false,
    contractStatus: 'UNPAID',
    status: 'UNPAID',
  };
  if (tenantId !== undefined && tenantId !== null && tenantId !== '') {
    invoice.tenantId = String(tenantId);
  }

  // Auto-watch the receiving wallet so payments to it are scanned.
  store.addWallet(receivingWallet, invoice.tenantId);
  return store.addInvoice(invoice);
}

module.exports = { createInvoice, isValidDueDate };
