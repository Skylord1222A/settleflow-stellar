'use strict';
// SettleFlow matching engine.
//
// Pure and deterministic: (invoices, payments) -> result. No network, no
// clock, no randomness. The same inputs always produce the same outputs.
// This is rule-based reconciliation, NOT AI - and it is not marketed as AI.
//
// A payment matches an invoice when ALL of:
//   1. payment.to   === invoice.receivingWallet   (the watched merchant wallet)
//   2. payment.memo === invoice.memoCode          (the SF-XXXXXX code)
//   3. payment.asset matches the invoice asset    (USDC with exact issuer, or native XLM)
//
// Duplicate payment operations (same operation id / paging token) are counted
// exactly once, regardless of how many times the watcher re-observes them
// (idempotent ingestion). Distinct operations inside one transaction are
// separate payments; legacy records without operation identity fall back to
// txId dedup.
//
// Partial payments from different payers accumulate toward the invoice total.
//
// Statuses: UNPAID | PARTIAL | PAID | OVERPAID for invoices,
// UNMATCHED for payments that match no invoice.

const { toStroops, fromStroops, compareAmounts } = require('./money');
const {
  operationKeys, hasOperationIdentity, paymentKeys, paymentKey,
} = require('./payment-identity');

const STATUSES = ['UNPAID', 'PARTIAL', 'PAID', 'OVERPAID'];

function emptyReceived(invoice) {
  return fromStroops(0n);
}

// Compute the status of a single invoice from its matched payments.
// Optional fee tolerance can settle a small positive shortfall as PAID; it
// never settles a zero-payment invoice and is off unless explicitly set.
function computeStatus(invoiceAmount, receivedStroops, toleranceStroops = 0n) {
  const target = toStroops(invoiceAmount);
  if (receivedStroops === 0n) return 'UNPAID';
  if (receivedStroops < target) {
    const tolerance = typeof toleranceStroops === 'bigint' && toleranceStroops > 0n
      && toleranceStroops < target
      ? toleranceStroops
      : 0n;
    if (tolerance > 0n && target - receivedStroops <= tolerance) return 'PAID';
    return 'PARTIAL';
  }
  if (receivedStroops === target) return 'PAID';
  return 'OVERPAID';
}

function invoiceToleranceStroops(invoice) {
  const raw = invoice && invoice.feeTolerance;
  if (raw === undefined || raw === null || raw === '') return 0n;
  try {
    const parsed = toStroops(raw);
    if (parsed <= 0n) return 0n;
    return parsed < toStroops(invoice.amount) ? parsed : 0n;
  } catch {
    return 0n;
  }
}

// Does this payment match this invoice? (memo + asset + wallet)
function paymentMatchesInvoice(payment, invoice) {
  if (payment.to !== invoice.receivingWallet) return false;
  if (payment.memo !== invoice.memoCode) return false;
  return assetsEqual(payment.asset, invoice.asset);
}

// Assets: { code: 'XLM' } native, or { code: 'USDC', issuer: 'G...' }.
// USDC must match the canonical testnet issuer configured for the invoice.
function assetsEqual(a, b) {
  if (!a || !b) return false;
  if (a.code !== b.code) return false;
  if (a.code === 'XLM') return b.code === 'XLM';
  return typeof a.issuer === 'string' && a.issuer.length > 0 && a.issuer === b.issuer;
}

// Validate an asset spec coming from user input.
function normalizeAsset(asset, usdcIssuer) {
  if (typeof asset !== 'string') throw new Error('asset must be a string');
  const up = asset.trim().toUpperCase();
  if (up === 'XLM') return { code: 'XLM' };
  if (up === 'USDC') {
    const issuer = typeof usdcIssuer === 'string' ? usdcIssuer.trim() : '';
    if (!/^G[A-Z2-7]{55}$/.test(issuer)) throw new Error('USDC issuer is not configured or invalid');
    return { code: 'USDC', issuer };
  }
  throw new Error(`unsupported asset "${asset}" (only USDC or XLM)`);
}

// Generate a unique memo code SF-XXXXXX (6 chars, unambiguous alphabet).
function generateMemoCode(existingCodes) {
  const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no I,L,O,0,1
  const taken = new Set(existingCodes);
  for (let attempt = 0; attempt < 10000; attempt++) {
    let code = 'SF-';
    const bytes = require('crypto').randomBytes(6);
    for (let i = 0; i < 6; i++) code += ALPHABET[bytes[i] % ALPHABET.length];
    if (!taken.has(code)) return code;
  }
  throw new Error('could not generate a unique memo code');
}

// ---------------------------------------------------------------------------
// Core reconciliation. Takes:
//   invoices: array of invoice records (may carry previously matched payments)
//   newPayments: array of normalized payment records:
//     { txId, operationId?, pagingToken?, from, to, amount (decimal string),
//       asset, memo, ledgerCreatedAt }
// Returns:
//   { invoices: updated invoice list with recomputed status/received,
//     applied: payments newly attached to an invoice,
//     unmatched: payments matching no invoice }
// Pure: does not mutate the inputs; returns fresh objects.
// ---------------------------------------------------------------------------
// A manual resolution attaches a specific payment to a specific invoice
// regardless of the original memo. The original memo is kept unchanged on the
// recorded payment; only explicit metadata marks it as resolved manually.
function resolutionMatchesPayment(resolution, payment) {
  if (!resolution || resolution.status !== 'CONFIRMED') return false;
  const keys = new Set(
    Array.isArray(resolution.paymentKeys) && resolution.paymentKeys.length
      ? resolution.paymentKeys
      : [resolution.paymentKey]
  );
  if (paymentKeys(payment).some((k) => keys.has(k))) return true;
  if (!hasOperationIdentity(payment) && resolution.txId !== undefined && resolution.txId !== null
    && payment.txId !== undefined && payment.txId !== null
    && String(payment.txId) === String(resolution.txId)) return true;
  return false;
}

function manualTargetForPayment(resolution, working) {
  const memo = String(resolution.invoiceMemoCode || '').trim().toUpperCase();
  if (!memo) return null;
  const tenantId = resolution.tenantId || 'default';
  return working.find((inv) => (
    String(inv.memoCode || '').trim().toUpperCase() === memo
    && (inv.tenantId || 'default') === tenantId
  )) || null;
}

function reconcile(invoices, newPayments, manualAssignments = []) {
  const activeResolutions = (Array.isArray(manualAssignments) ? manualAssignments : [])
    .filter((r) => r && r.status === 'CONFIRMED');
  // Index operation identity and txIds per invoice and globally, so
  // duplicate observations are never counted twice while distinct operations
  // sharing a transaction hash are still all counted.
  const seenKeys = new Set();
  const seenTxIds = new Set();
  const legacyTxIds = new Set();
  const working = invoices.map((inv) => {
    for (const p of inv.payments || []) {
      for (const k of paymentKeys(p)) seenKeys.add(k);
      if (p.txId !== undefined && p.txId !== null) {
        const txId = String(p.txId);
        seenTxIds.add(txId);
        if (!hasOperationIdentity(p)) legacyTxIds.add(txId);
      }
    }
    return { ...inv, payments: [...(inv.payments || [])] };
  });

  const applied = [];
  const unmatched = [];
  const duplicates = [];

  for (const payment of newPayments) {
    const opKeys = operationKeys(payment);
    const txId = payment.txId === undefined || payment.txId === null ? '' : String(payment.txId);
    const duplicate = opKeys.length > 0
      ? opKeys.some((k) => seenKeys.has(k)) || legacyTxIds.has(txId)
      : seenTxIds.has(txId);
    if (duplicate) {
      duplicates.push(payment);
      continue; // duplicate operation - counted once, skipped forever after
    }
    for (const k of paymentKeys(payment)) seenKeys.add(k);
    if (txId) {
      seenTxIds.add(txId);
      if (!hasOperationIdentity(payment)) legacyTxIds.add(txId);
    }

    const manualResolution = activeResolutions.find((r) => resolutionMatchesPayment(r, payment));
    if (manualResolution) {
      const target = manualTargetForPayment(manualResolution, working);
      if (!target) {
        unmatched.push(payment);
        continue;
      }
      const recorded = {
        txId: payment.txId,
        from: payment.from,
        amount: payment.amount,
        asset: payment.asset,
        memo: payment.memo,
        ledgerCreatedAt: payment.ledgerCreatedAt || null,
      };
      const operationId = payment.operationId ?? payment.operation_id;
      if (operationId !== undefined && operationId !== null && String(operationId) !== '') {
        recorded.operationId = String(operationId);
      }
      const pagingToken = payment.pagingToken ?? payment.paging_token;
      if (pagingToken !== undefined && pagingToken !== null && String(pagingToken) !== '') {
        recorded.pagingToken = String(pagingToken);
      }
      recorded.resolvedManually = true;
      recorded.manualResolutionId = manualResolution.id;
      target.payments.push(recorded);
      applied.push(payment);
      continue;
    }

    // Find the invoice this payment belongs to.
    let target = null;
    for (const inv of working) {
      if (paymentMatchesInvoice(payment, inv)) {
        target = inv;
        break;
      }
    }

    if (target) {
      const recorded = {
        txId: payment.txId,
        from: payment.from,
        amount: payment.amount,
        asset: payment.asset,
        memo: payment.memo,
        ledgerCreatedAt: payment.ledgerCreatedAt || null,
      };
      const operationId = payment.operationId ?? payment.operation_id;
      if (operationId !== undefined && operationId !== null && String(operationId) !== '') {
        recorded.operationId = String(operationId);
      }
      const pagingToken = payment.pagingToken ?? payment.paging_token;
      if (pagingToken !== undefined && pagingToken !== null && String(pagingToken) !== '') {
        recorded.pagingToken = String(pagingToken);
      }
      target.payments.push(recorded);
      applied.push(payment);
    } else {
      unmatched.push(payment);
    }
  }

  // Recompute totals + statuses deterministically from the payment lists.
  const resultInvoices = working.map((inv) => {
    const targetStroops = toStroops(inv.amount);
    const receivedStroops = inv.payments.reduce(
      (sum, p) => sum + toStroops(p.amount),
      0n
    );
    const toleranceStroops = invoiceToleranceStroops(inv);
    const contractStatus = computeStatus(inv.amount, receivedStroops);
    const status = computeStatus(inv.amount, receivedStroops, toleranceStroops);
    const shortfallStroops = receivedStroops < targetStroops ? targetStroops - receivedStroops : 0n;
    return {
      ...inv,
      feeTolerance: fromStroops(toleranceStroops),
      shortfallAmount: fromStroops(shortfallStroops),
      toleranceApplied: status === 'PAID' && contractStatus === 'PARTIAL',
      contractStatus,
      receivedAmount: fromStroops(receivedStroops),
      status,
    };
  });

  return { invoices: resultInvoices, applied, unmatched, duplicates };
}

// Apply the output of reconcile() back onto a store (persistence side).
// Kept separate from reconcile() so the engine stays pure and testable.
function applyReconciliation(store, outcome) {
  store.data.invoices = outcome.invoices;
  for (const p of outcome.applied) store.addPayment(p);
  for (const p of outcome.unmatched) {
    store.addPayment(p);
    store.markUnmatched(paymentKey(p));
  }
  store.save();
  return outcome;
}

// A full recompute from scratch over all known payments - used by tests and
// the report builder to prove determinism (same inputs, same result).
function reconcileAll(invoices, allPayments, manualAssignments = []) {
  const cleaned = invoices.map((inv) => ({ ...inv, payments: [] }));
  return reconcile(cleaned, allPayments, manualAssignments);
}

module.exports = {
  STATUSES,
  computeStatus,
  invoiceToleranceStroops,
  paymentMatchesInvoice,
  assetsEqual,
  normalizeAsset,
  generateMemoCode,
  reconcile,
  reconcileAll,
  applyReconciliation,
  emptyReceived,
};
