'use strict';
// JSON file store. Single-file, synchronous, write-through persistence.
// Runtime state only - the file lives in data/ and is git-ignored.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const EMPTY = {
  invoices: [], // see engine.js for shape
  payments: [], // raw normalized payment records (dedup by txId)
  unmatched: [], // payment txIds that matched no invoice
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

  // Returns true if the txId was new (inserted), false if duplicate.
  addPayment(payment) {
    if (this.data.payments.some((p) => p.txId === payment.txId)) return false;
    this.data.payments.push({ ...payment });
    return true;
  }

  listPayments() {
    return this.data.payments;
  }

  // --- unmatched ---

  markUnmatched(txId) {
    if (!this.data.unmatched.includes(txId)) this.data.unmatched.push(txId);
  }

  clearUnmatched(txId) {
    this.data.unmatched = this.data.unmatched.filter((t) => t !== txId);
  }

  listUnmatchedTxIds() {
    return this.data.unmatched;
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
