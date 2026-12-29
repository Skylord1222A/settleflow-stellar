'use strict';
// Automatic on-chain attestation for the Soroban settlement registry.
//
// New invoices call register_invoice; payments matched by the Horizon watcher
// call record_payment. The operator secret comes from SOROBAN_OPERATOR_SECRET
// (environment / git-ignored .env) and is never logged or persisted.
//
// Idempotency ("never double-write"):
//   - persisted receipts skip already-registered invoices and already-attested
//     payment operations (operation id / paging token / legacy tx id);
//   - a mutex serializes registration/attestation work across concurrent scans;
//   - duplicate contract errors (InvoiceAlreadyExists / DuplicatePayment) are
//     treated as success, recovering from a lost transaction response or a
//     crash between on-chain confirmation and local persistence.
// Failures are persisted on the invoice/payment record and retried by
// processPending() on subsequent watcher cycles.

const sdk = require('@stellar/stellar-sdk');
const { toStroops } = require('./money');
const { dueDateToUnix, ensureCustomerSalt, customerHash } = require('../scripts/lib/attest');
const { clientFromContractId, invoke } = require('../scripts/lib/soroban');
const { verifyPaymentOnHorizon } = require('./payment-verification');

const EXPLORER_BASE = 'https://stellar.expert/explorer/testnet';
const TX_HASH_RE = /^[0-9a-f]{64}$/i;
const CONTRACT_ID_RE = /^C[A-Z2-7]{55}$/;

function assetArg(asset) {
  return asset && asset.code === 'XLM' ? { tag: 'NativeXlm' } : { tag: 'Usdc' };
}

function operationIdentity(payment) {
  if (!payment) throw new Error('missing payment');
  const raw = payment.operationId || payment.pagingToken || payment.txId;
  if (raw === undefined || raw === null || String(raw) === '') {
    throw new Error('payment has no operation identity');
  }
  return String(raw);
}

function errorText(err) {
  if (!err) return String(err);
  const parts = [err.message, err.code, err.name];
  try { parts.push(String(err)); } catch { /* ignore */ }
  if (err.cause) parts.push(err.cause.message || String(err.cause));
  return parts.filter(Boolean).join(' ');
}

function isContractError(err, code, name) {
  const text = errorText(err);
  if (name && new RegExp(name, 'i').test(text)) return true;
  return new RegExp(`Error\\(Contract,\\s*#${code}\\)`).test(text);
}

function isAlreadyRegistered(err) {
  return isContractError(err, 1, 'InvoiceAlreadyExists');
}

function isDuplicatePayment(err) {
  return isContractError(err, 3, 'DuplicatePayment');
}

function safeError(err) {
  const message = (err && err.message) ? String(err.message) : String(err || 'unknown error');
  return message.length > 300 ? `${message.slice(0, 300)}…` : message;
}

function explorerContractUrl(contractId) {
  return typeof contractId === 'string' && CONTRACT_ID_RE.test(contractId)
    ? `${EXPLORER_BASE}/contract/${contractId}`
    : null;
}

function explorerTxUrl(txHash) {
  return typeof txHash === 'string' && TX_HASH_RE.test(txHash)
    ? `${EXPLORER_BASE}/tx/${txHash}`
    : null;
}

function buildVerifyUrl({ contractId, attestation } = {}) {
  if (!attestation || typeof attestation !== 'object') return null;
  const payments = attestation.payments && typeof attestation.payments === 'object'
    ? Object.values(attestation.payments)
    : [];
  const attestedPayment = payments.find(
    (p) => p && p.status === 'ATTESTED' && explorerTxUrl(p.attestTxHash)
  ) || null;
  const hasAttestedPayment = payments.some((p) => p && p.status === 'ATTESTED');
  const registerTxUrl = explorerTxUrl(attestation.registerTxHash);
  const paymentTxUrl = explorerTxUrl(attestedPayment && attestedPayment.attestTxHash);
  const invoiceConfirmed = attestation.status === 'REGISTERED'
    || attestation.status === 'ATTESTED'
    || Boolean(registerTxUrl);
  // "Verify on Stellar" is only a success link once the invoice or a payment
  // has actually been confirmed on-chain (not merely configured/pending).
  if (!invoiceConfirmed && !hasAttestedPayment && !paymentTxUrl) return null;
  if (paymentTxUrl) return paymentTxUrl;
  if (registerTxUrl) return registerTxUrl;
  const id = CONTRACT_ID_RE.test(attestation.contractId || '') ? attestation.contractId : contractId;
  return explorerContractUrl(id);
}

function summarizeAttestation(record, contractId) {
  const entries = record && record.payments ? Object.values(record.payments) : [];
  const count = (status) => entries.filter((p) => p && p.status === status).length;
  const status = record ? record.status : (contractId ? 'NOT_REGISTERED' : 'DISABLED');
  return {
    status,
    contractId: (record && record.contractId) || contractId || null,
    registerTxHash: (record && record.registerTxHash) || null,
    attempts: record ? Number(record.attempts || 0) : 0,
    lastError: record ? record.lastError || null : null,
    payments: {
      attested: count('ATTESTED'),
      pending: count('PENDING'),
      failed: count('FAILED'),
    },
    verifyUrl: buildVerifyUrl({ contractId, attestation: record }),
  };
}

class AttestationService {
  constructor({
    store,
    contractId,
    rpcUrl,
    horizonUrl = 'https://horizon-testnet.stellar.org',
    operatorSecret,
    logger = console,
    createClient = null,
    invokeFn = null,
    fetchImpl = null,
    verifyFn = null,
    now = () => new Date().toISOString(),
  } = {}) {
    if (!store) throw new Error('AttestationService requires a store');
    this.store = store;
    this.contractId = typeof contractId === 'string' ? contractId.trim() : '';
    this.rpcUrl = rpcUrl || 'https://soroban-testnet.stellar.org';
    this.horizonUrl = horizonUrl || 'https://horizon-testnet.stellar.org';
    this.logger = logger || null;
    this.createClient = createClient;
    this.invokeFn = invokeFn || invoke;
    this.fetchImpl = fetchImpl;
    this.verifyFn = verifyFn;
    this.now = now;
    this.keypair = null;
    this.publicKey = null;
    this.enabled = false;
    this.disabledReason = '';
    this.client = null;
    this.tail = Promise.resolve();

    if (!this.contractId) {
      this.disabledReason = 'SETTLEMENT_CONTRACT_ID not configured';
    } else if (!CONTRACT_ID_RE.test(this.contractId)) {
      this.disabledReason = 'SETTLEMENT_CONTRACT_ID is not a valid contract id';
    } else if (!operatorSecret) {
      this.disabledReason = 'SOROBAN_OPERATOR_SECRET not configured';
    } else {
      try {
        this.keypair = sdk.Keypair.fromSecret(operatorSecret);
        this.publicKey = this.keypair.publicKey();
        this.enabled = true;
      } catch {
        this.disabledReason = 'SOROBAN_OPERATOR_SECRET is not a valid Stellar secret key';
        if (this.logger) this.logger.error(`[attest] automatic attestation disabled: ${this.disabledReason}`);
      }
    }
  }

  enqueue(fn) {
    const run = this.tail.then(() => fn());
    this.tail = run.then(() => undefined, () => undefined);
    return run;
  }

  async getClient() {
    if (this.client) return this.client;
    if (this.createClient) {
      this.client = await this.createClient({
        contractId: this.contractId,
        rpcUrl: this.rpcUrl,
        publicKey: this.publicKey,
      });
      return this.client;
    }
    this.client = await clientFromContractId(this.contractId, {
      rpcUrl: this.rpcUrl,
      networkPassphrase: sdk.Networks.TESTNET,
      publicKey: this.publicKey,
      allowHttp: false,
    });
    return this.client;
  }

  async invokeMethod(method, args) {
    const client = await this.getClient();
    const out = await this.invokeFn(client, method, args, { keypair: this.keypair });
    if (!out || !out.txHash) {
      throw new Error(`attestation ${method} returned no transaction hash`);
    }
    return out;
  }

  getOrCreateRecord(invoice) {
    let record = this.store.getAttestation(invoice.memoCode);
    if (record && record.contractId && record.contractId !== this.contractId) {
      record = null;
    }
    if (!record) {
      record = {
        contractId: this.contractId,
        network: 'TESTNET',
        status: 'PENDING',
        attempts: 0,
        lastError: null,
        lastAttemptAt: null,
        registeredAt: null,
        registerTxHash: null,
        payments: {},
      };
    }
    if (!record.payments || typeof record.payments !== 'object' || Array.isArray(record.payments)) {
      record.payments = {};
    }
    if (!record.contractId) record.contractId = this.contractId;
    if (!record.network) record.network = 'TESTNET';
    return record;
  }

  // Caller holds the mutex.
  async ensureRegistered(invoice) {
    const record = this.getOrCreateRecord(invoice);
    if (record.status === 'REGISTERED') {
      return { record, registered: true };
    }

    record.attempts = Number(record.attempts || 0) + 1;
    record.lastAttemptAt = this.now();
    try {
      const salt = ensureCustomerSalt(invoice, this.store);
      const args = {
        operator: this.publicKey,
        merchant: invoice.receivingWallet,
        memo_code: invoice.memoCode,
        customer: customerHash(invoice.customer, salt),
        amount_stroops: toStroops(invoice.amount),
        asset: assetArg(invoice.asset),
        due_date: dueDateToUnix(invoice.dueDate),
      };
      const out = await this.invokeMethod('register_invoice', args);
      record.status = 'REGISTERED';
      record.registerTxHash = out.txHash;
      record.registeredAt = this.now();
      record.lastError = null;
      record.alreadyOnChain = false;
    } catch (err) {
      if (isAlreadyRegistered(err)) {
        record.status = 'REGISTERED';
        record.registeredAt = record.registeredAt || this.now();
        record.lastError = null;
        record.alreadyOnChain = true;
      } else {
        record.status = 'FAILED';
        record.lastError = safeError(err);
        if (this.logger) this.logger.error(`[attest] register_invoice ${invoice.memoCode} failed: ${record.lastError}`);
      }
    }
    this.store.setAttestation(invoice.memoCode, record);
    return { record, registered: record.status === 'REGISTERED' };
  }

  async verifyPayment(invoice, payment) {
    const args = {
      store: this.store,
      invoice,
      payment,
      horizonUrl: this.horizonUrl,
      fetchImpl: this.fetchImpl,
    };
    if (this.verifyFn) return this.verifyFn(args);
    return verifyPaymentOnHorizon({ ...args, now: this.now });
  }

  findDuplicateAttestation(invoice, record, identity, evidence) {
    const txHash = String(evidence.txHash || '').toLowerCase();
    const operationId = String(evidence.operationId || '');
    if (!txHash || !operationId) return null;
    const matches = (entry) => {
      if (!entry || entry.status !== 'ATTESTED') return false;
      if (entry.verification && entry.verification.txHash && entry.verification.operationId) {
        return String(entry.verification.txHash).toLowerCase() === txHash
          && String(entry.verification.operationId) === operationId;
      }
      if (String(entry.txId || '').toLowerCase() !== txHash) return false;
      const storedOp = String(entry.operationId || '');
      return storedOp === operationId || storedOp.toLowerCase() === txHash;
    };
    for (const [key, other] of Object.entries(record.payments || {})) {
      if (key === identity) continue;
      if (matches(other)) return { memoCode: invoice.memoCode, operationId: other.operationId || key };
    }
    const currentMemo = String(invoice.memoCode || '').toUpperCase();
    for (const [memoCode, att] of Object.entries(this.store.listAttestations() || {})) {
      if (String(memoCode || '').toUpperCase() === currentMemo) continue;
      for (const [key, other] of Object.entries((att && att.payments) || {})) {
        if (matches(other)) return { memoCode, operationId: other.operationId || key };
      }
    }
    return null;
  }

  // Caller holds the mutex.
  async attestPayment(invoice, payment) {
    const { record, registered } = await this.ensureRegistered(invoice);
    if (!registered) {
      return { record, status: record.status, skipped: false, txHash: null, verification: null };
    }

    const identity = operationIdentity(payment);
    let entry = record.payments[identity];
    if (!entry) {
      entry = {
        operationId: identity,
        txId: String(payment.txId ?? ''),
        status: 'PENDING',
        attempts: 0,
        lastError: null,
        lastAttemptAt: null,
        attestedAt: null,
        attestTxHash: null,
        verification: null,
      };
      record.payments[identity] = entry;
    }
    if (entry.status === 'ATTESTED') {
      return {
        record,
        status: 'ATTESTED',
        skipped: true,
        txHash: entry.attestTxHash || null,
        lastError: null,
        verification: entry.verification || null,
      };
    }

    entry.attempts = Number(entry.attempts || 0) + 1;
    entry.lastAttemptAt = this.now();
    let evidence;
    try {
      evidence = await this.verifyPayment(invoice, payment);
      if (!evidence || evidence.status !== 'VERIFIED' || !evidence.txHash
        || !evidence.operationId || !evidence.checkedFields) {
        throw new Error('Horizon verification returned no evidence');
      }
    } catch (err) {
      entry.status = 'FAILED';
      entry.lastError = `verification failed: ${safeError(err)}`;
      entry.verification = {
        status: 'FAILED',
        txHash: String(payment.txId ?? ''),
        ledger: null,
        operationId: identity,
        checkedFields: {
          successful: false,
          recipient: false,
          asset: false,
          amount: false,
          memo: false,
        },
        checkedAt: this.now(),
        error: safeError(err),
      };
      if (this.logger) this.logger.error(`[attest] verify ${invoice.memoCode} ${identity} failed: ${entry.lastError}`);
      this.store.setAttestation(invoice.memoCode, record);
      return {
        record,
        status: entry.status,
        skipped: false,
        txHash: entry.attestTxHash || null,
        lastError: entry.lastError,
        verification: entry.verification,
      };
    }

    const verified = { ...evidence, checkedAt: evidence.checkedAt || this.now() };
    const duplicate = this.findDuplicateAttestation(invoice, record, identity, verified);
    if (duplicate) {
      entry.status = 'FAILED';
      entry.lastError = `duplicate payment rejected: transaction ${verified.txHash} operation ${verified.operationId} already attested for ${duplicate.memoCode}`;
      entry.verification = { ...verified, status: 'REJECTED', error: entry.lastError };
      if (this.logger) this.logger.error(`[attest] ${invoice.memoCode} ${identity}: ${entry.lastError}`);
      this.store.setAttestation(invoice.memoCode, record);
      return {
        record,
        status: entry.status,
        skipped: false,
        txHash: entry.attestTxHash || null,
        lastError: entry.lastError,
        verification: entry.verification,
      };
    }
    entry.verification = verified;

    try {
      const out = await this.invokeMethod('record_payment', {
        operator: this.publicKey,
        memo_code: invoice.memoCode,
        payment: {
          tx_id: String(payment.txId ?? ''),
          operation_id: identity,
          from: String(payment.from ?? ''),
          amount_stroops: toStroops(payment.amount),
          asset: assetArg(payment.asset || invoice.asset),
        },
      });
      entry.status = 'ATTESTED';
      entry.attestTxHash = out.txHash;
      entry.attestedAt = this.now();
      entry.lastError = null;
      entry.alreadyOnChain = false;
    } catch (err) {
      if (isDuplicatePayment(err)) {
        entry.status = 'ATTESTED';
        entry.attestedAt = entry.attestedAt || this.now();
        entry.lastError = null;
        entry.alreadyOnChain = true;
      } else {
        entry.status = 'FAILED';
        entry.lastError = safeError(err);
        if (this.logger) this.logger.error(`[attest] record_payment ${invoice.memoCode} ${identity} failed: ${entry.lastError}`);
      }
    }
    this.store.setAttestation(invoice.memoCode, record);
    return {
      record,
      status: entry.status,
      skipped: false,
      txHash: entry.attestTxHash || null,
      lastError: entry.lastError || null,
      verification: entry.verification || null,
    };
  }

  // Caller holds the mutex.
  async syncInvoiceUnlocked(invoice) {
    const { record, registered } = await this.ensureRegistered(invoice);
    if (!registered) {
      return { registered: false, attested: 0, skipped: 0, failed: 0, record };
    }
    let attested = 0;
    let skipped = 0;
    let failed = 0;
    for (const payment of invoice.payments || []) {
      let identity;
      try {
        identity = operationIdentity(payment);
      } catch (err) {
        failed++;
        if (this.logger) this.logger.error(`[attest] ${invoice.memoCode}: ${err.message}`);
        continue;
      }
      const existing = record.payments[identity];
      if (existing && existing.status === 'ATTESTED') {
        skipped++;
        continue;
      }
      const res = await this.attestPayment(invoice, payment);
      if (res.status === 'ATTESTED') attested++;
      else failed++;
    }
    return { registered: true, attested, skipped, failed, record };
  }

  // Caller holds the mutex.
  async processResolutionUnlocked(resolutionId) {
    const resolution = this.store.getResolution(resolutionId);
    if (!resolution) return { skipped: true, reason: 'resolution not found', status: null, txHash: null };
    if (resolution.status !== 'CONFIRMED') {
      return { skipped: true, reason: 'resolution is not active', status: null, txHash: null };
    }
    const existingAtt = resolution.attestation && typeof resolution.attestation === 'object'
      ? resolution.attestation
      : {};
    if (existingAtt.status === 'CONFIRMED') {
      return {
        skipped: true,
        reason: 'already confirmed',
        status: 'CONFIRMED',
        txHash: existingAtt.txHash || null,
      };
    }
    const att = {
      status: existingAtt.status || 'NOT_QUEUED',
      contractId: this.contractId,
      attempts: Number(existingAtt.attempts || 0),
      queuedAt: existingAtt.queuedAt || null,
      submittedAt: existingAtt.submittedAt || null,
      confirmedAt: existingAtt.confirmedAt || null,
      txHash: existingAtt.txHash || null,
      lastError: existingAtt.lastError || null,
      lastAttemptAt: existingAtt.lastAttemptAt || null,
      verification: existingAtt.verification || null,
    };
    resolution.attestation = att;

    const invoice = this.store.getInvoiceByMemo(resolution.invoiceMemoCode, resolution.tenantId || 'default');
    const payment = {
      txId: resolution.txId,
      from: resolution.from,
      to: resolution.to,
      amount: resolution.amount,
      asset: resolution.asset,
      memo: resolution.originalMemo,
      ledgerCreatedAt: resolution.ledgerCreatedAt || null,
      manualResolutionId: resolution.id,
    };
    if (resolution.operationId) payment.operationId = resolution.operationId;
    if (resolution.pagingToken) payment.pagingToken = resolution.pagingToken;

    if (!invoice) {
      att.status = 'FAILED';
      att.lastError = 'corrected invoice not found';
      att.lastAttemptAt = this.now();
      this.store.save();
      return { skipped: false, status: att.status, txHash: null, lastError: att.lastError };
    }
    try {
      operationIdentity(payment);
    } catch (err) {
      att.status = 'FAILED';
      att.lastError = safeError(err);
      att.lastAttemptAt = this.now();
      this.store.save();
      return { skipped: false, status: att.status, txHash: null, lastError: att.lastError };
    }

    const startedAt = this.now();
    att.status = 'PENDING';
    att.contractId = this.contractId;
    att.attempts += 1;
    att.queuedAt = att.queuedAt || startedAt;
    att.submittedAt = att.submittedAt || startedAt;
    att.lastAttemptAt = startedAt;
    att.lastError = null;
    // Persist the submitted state before the network call so undo is locked
    // and a crash mid-submit can be retried safely without double-writing.
    this.store.save();

    try {
      const result = await this.attestPayment(invoice, payment);
      att.verification = result.verification || att.verification || null;
      if (result.status === 'ATTESTED') {
        att.status = 'CONFIRMED';
        att.txHash = result.txHash || null;
        att.confirmedAt = att.confirmedAt || this.now();
        att.lastError = null;
      } else {
        att.status = 'FAILED';
        att.lastError = result.lastError || (result.record && result.record.lastError) || 'on-chain attestation failed';
      }
    } catch (err) {
      att.status = 'FAILED';
      att.lastError = safeError(err);
    }
    resolution.attestation = att;
    this.store.save();
    if (att.status !== 'CONFIRMED' && this.logger) {
      this.logger.error(`[attest] resolution ${resolution.id} failed: ${att.lastError || 'unknown error'}`);
    }
    return {
      skipped: false,
      status: att.status,
      txHash: att.txHash || null,
      lastError: att.lastError || null,
    };
  }

  // Caller holds the mutex.
  async processPendingResolutionsUnlocked() {
    const out = { processed: 0, confirmed: 0, failures: 0 };
    for (const resolution of this.store.listResolutions()) {
      if (!resolution || resolution.status !== 'CONFIRMED') continue;
      const att = resolution.attestation || {};
      if (att.status === 'CONFIRMED') continue;
      out.processed++;
      const res = await this.processResolutionUnlocked(resolution.id);
      if (res.skipped) {
        if (!res.reason || res.reason !== 'already confirmed') out.processed--;
        continue;
      }
      if (res.status === 'CONFIRMED') out.confirmed++;
      else out.failures++;
    }
    return out;
  }

  // Caller holds the mutex.
  async processPendingUnlocked() {
    const out = { processed: 0, registered: 0, payments: 0, failures: 0 };
    for (const invoice of this.store.listInvoices()) {
      const record = this.store.getAttestation(invoice.memoCode);
      if (!record) continue;
      out.processed++;
      const wasRegistered = record.status === 'REGISTERED';
      const res = await this.syncInvoiceUnlocked(invoice);
      if (!wasRegistered && res.registered) out.registered++;
      out.payments += res.attested;
      out.failures += res.failed;
      if (!res.registered) out.failures++;
    }
    const resolutions = await this.processPendingResolutionsUnlocked();
    out.processed += resolutions.processed;
    out.payments += resolutions.confirmed;
    out.failures += resolutions.failures;
    return out;
  }

  async registerInvoice(invoice) {
    if (!this.enabled) return { skipped: true, reason: this.disabledReason };
    return this.enqueue(async () => {
      const { record, registered } = await this.ensureRegistered(invoice);
      return {
        skipped: false,
        status: record.status,
        registered,
        txHash: record.registerTxHash || null,
      };
    });
  }

  async syncInvoice(invoice) {
    if (!this.enabled) return { skipped: true, reason: this.disabledReason };
    return this.enqueue(() => this.syncInvoiceUnlocked(invoice));
  }

  async processPending() {
    if (!this.enabled) {
      return { skipped: true, reason: this.disabledReason, processed: 0, registered: 0, payments: 0, failures: 0 };
    }
    return this.enqueue(() => this.processPendingUnlocked());
  }

  async processResolution(resolutionId) {
    if (!this.enabled) {
      return {
        skipped: true,
        reason: this.disabledReason,
        status: null,
        txHash: null,
      };
    }
    return this.enqueue(() => this.processResolutionUnlocked(resolutionId));
  }

  viewFor(invoice) {
    const record = this.store.getAttestation(invoice.memoCode);
    const summary = summarizeAttestation(record, this.contractId || null);
    return { attestation: summary, verifyUrl: summary.verifyUrl };
  }
}

module.exports = {
  AttestationService,
  EXPLORER_BASE,
  buildVerifyUrl,
  summarizeAttestation,
  explorerContractUrl,
  explorerTxUrl,
  operationIdentity,
  isAlreadyRegistered,
  isDuplicatePayment,
};
