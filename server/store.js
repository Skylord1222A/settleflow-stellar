'use strict';
// JSON file store. Single-file, synchronous, write-through persistence.
// Runtime state only - the file lives in data/ and is git-ignored.
//
// Writes are atomic: unique temp file -> fsync -> rename -> directory fsync,
// keeping the previous valid file as .bak. On load, a corrupt or missing main
// file is recovered from .bak when available; otherwise corrupt JSON throws.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { paymentKeys, paymentsConflict } = require('./payment-identity');

const DEFAULT_TENANT = 'default';

const EMPTY = {
  invoices: [], // see engine.js for shape
  payments: [], // raw normalized payment records (dedup by operation id / paging token)
  unmatched: [], // unmatched payment operation keys (legacy entries may be txIds)
  wallets: [], // merchant wallet public keys being watched (global union)
  tenantWallets: {}, // wallet public key -> [tenantId] ownership
  cursors: {}, // wallet -> last Horizon paging cursor
  attestations: {}, // memoCode -> on-chain registration/payment attestation state
  crosschain: {}, // burn txId -> CCTP recovery state and payment details
  resolutions: [], // manual unmatched-payment resolutions (append-only, status CONFIRMED|REVERSED)
  resolutionAudit: [], // append-only audit entries for confirm/reverse actions
};

function fsyncDir(dir) {
  let fd;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
  } catch {
    // Directory fsync is not supported on every platform (e.g. Windows).
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function writeAtomic(filePath, content, { sync = true } = {}) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  let fd;
  try {
    fd = fs.openSync(tmp, 'w');
    fs.writeFileSync(fd, content, 'utf8');
    if (sync) fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, filePath);
    if (sync) fsyncDir(dir);
  } catch (err) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

class Store {
  constructor(filePath) {
    this.filePath = filePath;
    this.remote = null;
    this._remoteTail = Promise.resolve();
    this._pendingRemote = null;
    this.data = this.load();
  }

  normalize(parsed) {
    return {
      ...structuredClone(EMPTY),
      ...parsed,
      cursors: parsed.cursors || {},
      tenantWallets: parsed.tenantWallets || {},
      attestations: parsed.attestations && typeof parsed.attestations === 'object' && !Array.isArray(parsed.attestations)
        ? parsed.attestations
        : {},
      crosschain: parsed.crosschain && typeof parsed.crosschain === 'object' && !Array.isArray(parsed.crosschain)
        ? parsed.crosschain
        : {},
      resolutions: Array.isArray(parsed.resolutions) ? parsed.resolutions : [],
      resolutionAudit: Array.isArray(parsed.resolutionAudit) ? parsed.resolutionAudit : [],
    };
  }

  // Replace in-memory state with a durable snapshot loaded before boot.
  hydrate(parsed) {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    this.data = this.normalize(parsed);
    return true;
  }

  // Attach a durable snapshot adapter (e.g. Postgres). Every save enqueues an
  // ordered async snapshot write; await flush() before responding to callers.
  attachRemote(remote) {
    this.remote = remote || null;
  }

  _queueRemoteSave() {
    const snapshot = structuredClone(this.data);
    const run = () => this.remote.save(snapshot);
    const attempt = this._remoteTail.then(run, run);
    this._remoteTail = attempt.then(() => {}, () => {});
    const tracked = attempt.then(
      () => ({ ok: true }),
      (error) => ({ ok: false, error })
    );
    this._pendingRemote = tracked;
  }

  // Wait until all snapshots enqueued so far (including ones added while
  // waiting) are committed. Throws if the latest snapshot write failed.
  async flush() {
    while (this._pendingRemote) {
      const pending = this._pendingRemote;
      const result = await pending;
      if (this._pendingRemote === pending) this._pendingRemote = null;
      if (!result.ok) throw result.error;
    }
  }

  load() {
    let mainRaw = null;
    let mainError = null;
    try {
      mainRaw = fs.readFileSync(this.filePath, 'utf8');
      return this.normalize(JSON.parse(mainRaw));
    } catch (err) {
      mainError = err;
      if (err.code === 'ENOENT') mainRaw = null;
    }

    // Main file is missing or corrupt: recover from the last valid backup.
    const backupPath = `${this.filePath}.bak`;
    try {
      const backupRaw = fs.readFileSync(backupPath, 'utf8');
      const parsed = JSON.parse(backupRaw);
      try { writeAtomic(this.filePath, backupRaw); } catch { /* keep serving backup */ }
      return this.normalize(parsed);
    } catch {
      if (mainError.code === 'ENOENT') return structuredClone(EMPTY);
      throw mainError;
    }
  }

  save() {
    const content = JSON.stringify(this.data, null, 2);
    // Keep the previous main file as a recovery backup when it is valid JSON.
    try {
      const existing = fs.readFileSync(this.filePath, 'utf8');
      try {
        JSON.parse(existing);
        writeAtomic(`${this.filePath}.bak`, existing, { sync: false });
      } catch { /* old main was not valid JSON - do not overwrite good backup */ }
    } catch { /* no existing main file yet */ }
    writeAtomic(this.filePath, content);
    if (this.remote) this._queueRemoteSave();
  }

  // --- tenancy ---

  tenantOfInvoice(invoice) {
    return invoice && typeof invoice.tenantId === 'string' && invoice.tenantId
      ? invoice.tenantId
      : DEFAULT_TENANT;
  }

  walletOwners(publicKey) {
    const owners = new Set();
    const explicit = this.data.tenantWallets && this.data.tenantWallets[publicKey];
    if (Array.isArray(explicit)) {
      for (const tenant of explicit) owners.add(tenant);
    }
    for (const inv of this.data.invoices) {
      if (inv.receivingWallet === publicKey) owners.add(this.tenantOfInvoice(inv));
    }
    if (owners.size === 0 && this.data.wallets.includes(publicKey)) owners.add(DEFAULT_TENANT);
    return owners;
  }

  paymentBelongsToTenant(payment, tenantId) {
    if (!payment || typeof payment.to !== 'string' || !payment.to) return false;
    const owners = this.walletOwners(payment.to);
    // Unowned legacy/global wallets (e.g. injected test or seeded payments)
    // belong to the default tenant only; explicit tenants stay isolated.
    const owned = owners.has(tenantId) || (owners.size === 0 && tenantId === DEFAULT_TENANT);
    if (!owned) return false;
    const memo = typeof payment.memo === 'string' ? payment.memo.trim().toUpperCase() : '';
    const matchingInvoices = memo
      ? this.data.invoices.filter((i) => String(i.memoCode).toUpperCase() === memo)
      : [];
    if (owners.size > 1) {
      // Shared wallet: only a memo that uniquely names one invoice on this
      // wallet is attributable. Unknown, missing or ambiguous memos fail closed
      // so neither merchant sees payments that cannot be proven theirs.
      if (matchingInvoices.length !== 1) return false;
      const inv = matchingInvoices[0];
      return inv.receivingWallet === payment.to && this.tenantOfInvoice(inv) === tenantId;
    }
    if (matchingInvoices.length > 1) return false;
    if (matchingInvoices.length === 1 && this.tenantOfInvoice(matchingInvoices[0]) !== tenantId) {
      return false;
    }
    return true;
  }

  // --- invoices ---

  addInvoice(invoice) {
    this.data.invoices.push(invoice);
    this.save();
    return invoice;
  }

  getInvoiceByMemo(memoCode, tenantId) {
    const code = typeof memoCode === 'string' ? memoCode.trim().toUpperCase() : '';
    if (!code) return null;
    return this.data.invoices.find((i) => (
      String(i.memoCode).toUpperCase() === code
      && (tenantId === undefined || tenantId === null || this.tenantOfInvoice(i) === tenantId)
    )) || null;
  }

  listInvoices(tenantId) {
    if (tenantId === undefined || tenantId === null) return this.data.invoices;
    return this.data.invoices.filter((inv) => this.tenantOfInvoice(inv) === tenantId);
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

  // --- on-chain attestation state ---

  attestationKey(memoCode) {
    return typeof memoCode === 'string' ? memoCode.trim().toUpperCase() : '';
  }

  getAttestation(memoCode) {
    const code = this.attestationKey(memoCode);
    if (!code || !this.data.attestations) return null;
    return this.data.attestations[code] || null;
  }

  setAttestation(memoCode, record) {
    const code = this.attestationKey(memoCode);
    if (!code) throw new Error('memoCode required');
    if (!this.data.attestations || typeof this.data.attestations !== 'object') {
      this.data.attestations = {};
    }
    this.data.attestations[code] = record;
    this.save();
    return record;
  }

  listAttestations() {
    return this.data.attestations || {};
  }

  // --- cross-chain recovery state ---

  crosschainKey(txId) {
    return typeof txId === 'string' ? txId.trim().toLowerCase() : '';
  }

  getCrosschain(txId) {
    const key = this.crosschainKey(txId);
    if (!key || !this.data.crosschain) return null;
    return this.data.crosschain[key] || null;
  }

  setCrosschain(txId, record, { save = true } = {}) {
    const key = this.crosschainKey(txId);
    if (!key) throw new Error('cross-chain burn tx id required');
    if (!this.data.crosschain || typeof this.data.crosschain !== 'object' || Array.isArray(this.data.crosschain)) {
      this.data.crosschain = {};
    }
    this.data.crosschain[key] = record;
    if (save) this.save();
    return record;
  }

  deleteCrosschain(txId, { save = true } = {}) {
    const key = this.crosschainKey(txId);
    if (!key || !this.data.crosschain) return;
    delete this.data.crosschain[key];
    if (save) this.save();
  }

  // --- manual resolutions ---

  listResolutions(tenantId) {
    const all = Array.isArray(this.data.resolutions) ? this.data.resolutions : [];
    if (tenantId === undefined || tenantId === null) return all;
    return all.filter((r) => (r.tenantId || DEFAULT_TENANT) === tenantId);
  }

  getResolution(id) {
    if (!id) return null;
    return (this.data.resolutions || []).find((r) => r.id === id) || null;
  }

  listResolutionAudit(tenantId) {
    const all = Array.isArray(this.data.resolutionAudit) ? this.data.resolutionAudit : [];
    if (tenantId === undefined || tenantId === null) return all;
    return all.filter((entry) => (entry.tenantId || DEFAULT_TENANT) === tenantId);
  }

  // --- wallets ---

  addWallet(publicKey, tenantId) {
    let changed = false;
    if (!this.data.wallets.includes(publicKey)) {
      this.data.wallets.push(publicKey);
      changed = true;
    }
    if (tenantId !== undefined && tenantId !== null && tenantId !== '') {
      if (!this.data.tenantWallets || typeof this.data.tenantWallets !== 'object') {
        this.data.tenantWallets = {};
      }
      const owners = Array.isArray(this.data.tenantWallets[publicKey])
        ? this.data.tenantWallets[publicKey]
        : [];
      if (!owners.includes(tenantId)) {
        this.data.tenantWallets[publicKey] = [...owners, tenantId];
        changed = true;
      }
    }
    if (changed) this.save();
    return this.data.wallets;
  }

  removeWallet(publicKey, tenantId) {
    if (tenantId !== undefined && tenantId !== null) {
      const remainingOwners = new Set();
      if (this.data.tenantWallets && Array.isArray(this.data.tenantWallets[publicKey])) {
        const remaining = this.data.tenantWallets[publicKey].filter((t) => t !== tenantId);
        if (remaining.length > 0) this.data.tenantWallets[publicKey] = remaining;
        else delete this.data.tenantWallets[publicKey];
        for (const t of remaining) remainingOwners.add(t);
      }
      for (const inv of this.data.invoices) {
        if (inv.receivingWallet === publicKey) remainingOwners.add(this.tenantOfInvoice(inv));
      }
      if (remainingOwners.size === 0) {
        this.data.wallets = this.data.wallets.filter((w) => w !== publicKey);
        delete this.data.cursors[publicKey];
      }
      this.save();
      return this.listWallets(tenantId);
    }
    this.data.wallets = this.data.wallets.filter((w) => w !== publicKey);
    delete this.data.cursors[publicKey];
    if (this.data.tenantWallets) delete this.data.tenantWallets[publicKey];
    this.save();
    return this.data.wallets;
  }

  listWallets(tenantId) {
    if (tenantId === undefined || tenantId === null) return this.data.wallets;
    return this.data.wallets.filter((w) => this.walletOwners(w).has(tenantId));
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

module.exports = { Store, newId, DEFAULT_TENANT };
