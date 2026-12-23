'use strict';
// Canonical serialization + sha256 commitments for on-chain attestation.
// Deterministic: sorted keys, no whitespace, so the same off-chain state
// always hashes to the same value, on any machine.

const crypto = require('crypto');
const { toStroops } = require('../../server/money');

function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

// Customer privacy: only a salted hash is sent on-chain. The random salt is
// generated off-chain and kept with the off-chain invoice record.
function generateCustomerSalt() {
  return crypto.randomBytes(32).toString('hex');
}

function customerHash(customer, salt) {
  if (typeof salt !== 'string' || !salt) throw new Error('customer salt required');
  return sha256Hex(`${salt}:${String(customer ?? '')}`);
}

function ensureCustomerSalt(invoice, store) {
  if (!invoice || typeof invoice !== 'object') throw new Error('invoice required');
  if (typeof invoice.customerSalt === 'string' && invoice.customerSalt) return invoice.customerSalt;
  invoice.customerSalt = generateCustomerSalt();
  if (store && typeof store.save === 'function') store.save();
  return invoice.customerSalt;
}

// Legacy records created before salting fall back to their original value so
// historical proof commitments still verify; every new on-chain write calls
// ensureCustomerSalt() first.
function customerCommitment(invoice) {
  if (invoice && typeof invoice.customerSalt === 'string' && invoice.customerSalt) {
    return customerHash(invoice.customer, invoice.customerSalt);
  }
  return invoice.customer;
}

// Stable stringify: object keys sorted recursively, no whitespace.
function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

// The canonical on-chain invoice record: exactly what register_invoice
// stores (field names mirror the Rust struct).
function canonicalInvoiceRecord(invoice) {
  return {
    memo_code: invoice.memoCode,
    customer: customerCommitment(invoice),
    amount_stroops: toStroops(invoice.amount).toString(),
    asset: invoice.asset.code === 'XLM' ? 'NativeXlm' : 'Usdc',
    due_date: dueDateToUnix(invoice.dueDate).toString(),
    payments: invoice.payments.map((p) => ({
      tx_id: p.txId,
      from: p.from,
      amount_stroops: toStroops(p.amount).toString(),
      asset: p.asset.code === 'XLM' ? 'NativeXlm' : 'Usdc',
    })),
  };
}

// The canonical settlement report record for one invoice: what the engine
// deterministically derives from the payments.
function canonicalReportRecord(invoice) {
  const payments = invoice.payments || [];
  const received = payments.reduce((s, p) => s + toStroops(p.amount), 0n);
  const target = toStroops(invoice.amount);
  const status = received === 0n ? 'Unpaid'
    : received < target ? 'Partial'
    : received === target ? 'Paid' : 'Overpaid';
  return {
    memo_code: invoice.memoCode,
    status,
    amount_stroops: target.toString(),
    received_stroops: received.toString(),
    payment_count: payments.length.toString(),
  };
}

function invoiceHash(invoice) {
  return sha256Hex(canonicalJson(canonicalInvoiceRecord(invoice)));
}

function reportHash(invoice) {
  return sha256Hex(canonicalJson(canonicalReportRecord(invoice)));
}

function dueDateToUnix(dueDate) {
  // YYYY-MM-DD -> unix seconds (UTC midnight). Reject impossible dates
  // instead of letting Date.parse roll them over (e.g. 2026-02-30).
  if (typeof dueDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) {
    throw new Error(`bad dueDate: ${dueDate}`);
  }
  const [year, month, day] = dueDate.split('-').map(Number);
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth) {
    throw new Error(`bad dueDate: ${dueDate}`);
  }
  const d = new Date(Date.UTC(2000, month - 1, day));
  d.setUTCFullYear(year);
  return BigInt(d.getTime() / 1000);
}

function wasmHash(wasmBuffer) {
  return sha256Hex(wasmBuffer);
}

module.exports = {
  canonicalJson, canonicalInvoiceRecord, canonicalReportRecord,
  invoiceHash, reportHash, wasmHash, dueDateToUnix, sha256Hex,
  generateCustomerSalt, customerHash, ensureCustomerSalt, customerCommitment,
};
