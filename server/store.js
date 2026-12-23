'use strict';
// JSON file store. Single-file, synchronous, write-through persistence.
// Runtime state only - the file lives in data/ and is git-ignored.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { paymentKeys, paymentsConflict } = require('./payment-identity');

const EMPTY = {
  invoices: [], // see engine.js for shape
  payments: [], // raw normalized payment records (dedup by operation id / paging token)
  unmatched: [], // unmatched payment operation keys (legacy entries may be txIds)
  wallets: [], // merchant wallet public keys being watched
  cursors: {}, // wallet -> last Horizon paging cursor
};

class Store {
  constructor(filePath) {
    this.filePath = filePath;
    this.data = this.load();
  }

  load() {
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      return {
        ...structuredClone(EMPTY),
        ...parsed,
        cursors: parsed.cursors || {},
      };
    } catch (err) {
      if (err.code === 'ENOENT') return structuredClone(EMPTY);
      throw err;
    }
  }

  save() {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, this.filePath);
  }

  // --- invoices ---

  addInvoice(invoice) {
    this.data.invoices.push(invoice);
    this.save();
    return invoice;
  }

  getInvoiceByMemo(memoCode) {
    const code = typeof memoCode === 'string' ? memoCode.trim().toUpperCase() : '';
    if (!code) return null;
    return this.data.invoices.find((i) => String(i.memoCode).toUpperCase() === code) || null;
  }

  listInvoices() {
    return this.data.invoices;
  }

  // --- payments ---

  // Returns true if the payment operation was new (inserted), false if duplicate.
  addPayment(payment) {
    if (this.data.payments.some((p) => paymentsConflict(p, payment))) return false;
    this.data.payments.push({ ...payment });
    return true;
  }

  listPayments() {
    return this.data.payments;
  }

  // --- unmatched ---

  markUnmatched(entry) {
    if (!this.data.unmatched.includes(entry)) this.data.unmatched.push(entry);
  }

  clearUnmatched(entry) {
    this.data.unmatched = this.data.unmatched.filter((t) => t !== entry);
  }

  listUnmatchedMarkers() {
    return this.data.unmatched;
  }

  listUnmatchedTxIds() {
    const out = [];
    const seen = new Set();
    for (const entry of this.data.unmatched) {
      let txId = entry;
      if (String(entry).startsWith('op:')) {
        const payment = this.data.payments.find((p) => paymentKeys(p).includes(entry));
        if (payment) txId = payment.txId;
      }
      if (!seen.has(txId)) {
        seen.add(txId);
        out.push(txId);
      }
    }
    return out;
  }

  // --- wallets ---

  addWallet(publicKey) {
    if (!this.data.wallets.includes(publicKey)) {
      this.data.wallets.push(publicKey);
      this.save();
    }
    return this.data.wallets;
  }

  removeWallet(publicKey) {
    this.data.wallets = this.data.wallets.filter((w) => w !== publicKey);
    delete this.data.cursors[publicKey];
    this.save();
    return this.data.wallets;
  }

  listWallets() {
    return this.data.wallets;
  }

  getCursor(wallet) {
    return this.data.cursors[wallet] || null;
  }

  setCursor(wallet, cursor) {
    this.data.cursors[wallet] = String(cursor);
    this.save();
  }
}

function newId() {
  return crypto.randomUUID();
}

module.exports = { Store, newId };
