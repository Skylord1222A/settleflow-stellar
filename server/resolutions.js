'use strict';
// Manual resolution of unmatched payments: deterministic suggestions, safe
// confirm/undo helpers, and audit records.

const crypto = require('crypto');
const { reconcile, assetsEqual, computeStatus, invoiceToleranceStroops } = require('./engine');
const { toStroops, fromStroops } = require('./money');
const {
  paymentKey, paymentKeys, hasOperationIdentity,
} = require('./payment-identity');
const { explorerTxUrl, explorerContractUrl } = require('./attestation');
const { DEFAULT_TENANT } = require('./store');

const AMBIGUITY_MARGIN = 10;

const SCORES = {
  memoExact: 100,
  memoOne: 80,
  memoTwo: 55,
  amountExact: 40,
  toleranceShortfall: 35,
  slightUnder: 25,
  overpaid: 20,
  sameSender: 20,
  timingNear: 15,
  timingMonth: 8,
  partial: 10,
};

function httpError(statusCode, message, code) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (code) err.code = code;
  return err;
}

function normalizeMemo(value) {
  return typeof value === 'string' ? value.trim().toUpperCase() : '';
}

function levenshtein(a, b) {
  const s = String(a || '');
  const t = String(b || '');
  if (s === t) return 0;
  if (!s.length) return t.length;
  if (!t.length) return s.length;
  let prev = Array.from({ length: t.length + 1 }, (_, i) => i);
  for (let i = 1; i <= s.length; i++) {
    const cur = [i];
    for (let j = 1; j <= t.length; j++) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    prev = cur;
  }
  return prev[t.length];
}

function isCancelled(invoice) {
  return Boolean(invoice && (invoice.cancelled === true
    || String(invoice.status || '').trim().toUpperCase() === 'CANCELLED'));
}

function isSettled(invoice) {
  const status = String((invoice && invoice.status) || '').trim().toUpperCase();
  return status === 'PAID' || status === 'OVERPAID';
}

function daysBetween(isoA, isoB) {
  const a = Date.parse(isoA);
  const b = Date.parse(isoB);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.abs(a - b) / 86400000;
}

function timingReason(invoice, payment) {
  if (!payment || !payment.ledgerCreatedAt) return null;
  const candidates = [];
  if (invoice.createdAt) {
    const d = daysBetween(payment.ledgerCreatedAt, invoice.createdAt);
    if (d !== null) candidates.push({ days: d, label: 'invoice creation' });
  }
  if (invoice.dueDate) {
    const due = /^\d{4}-\d{2}-\d{2}$/.test(invoice.dueDate)
      ? `${invoice.dueDate}T00:00:00Z`
      : invoice.dueDate;
    const d = daysBetween(payment.ledgerCreatedAt, due);
    if (d !== null) candidates.push({ days: d, label: 'due date' });
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => a.days - b.days);
  const best = candidates[0];
  if (best.days <= 7) {
    return { points: SCORES.timingNear, reason: `payment arrived within 7 days of ${best.label}` };
  }
  if (best.days <= 30) {
    return { points: SCORES.timingMonth, reason: `payment arrived within 30 days of ${best.label}` };
  }
  return null;
}

// Returns a scored suggestion for one invoice, or null when the invoice is not
// eligible for this payment (wallet, asset+issuer, settled/cancelled, fully paid).
function scoreInvoice(payment, invoice, allInvoices = []) {
  if (!payment || !invoice) return null;
  if (payment.to !== invoice.receivingWallet) return null;
  if (!assetsEqual(payment.asset, invoice.asset)) return null;
  if (isCancelled(invoice) || isSettled(invoice)) return null;

  let paymentStroops;
  let targetStroops;
  let receivedStroops;
  try {
    paymentStroops = toStroops(payment.amount);
    targetStroops = toStroops(invoice.amount);
    receivedStroops = toStroops(invoice.receivedAmount ?? '0');
  } catch {
    return null;
  }
  const remainingStroops = targetStroops - receivedStroops;
  if (remainingStroops <= 0n) return null;

  const code = invoice.asset && invoice.asset.code ? invoice.asset.code : '';
  const reasons = [];
  let score = 0;

  const pMemo = normalizeMemo(payment.memo);
  const iMemo = normalizeMemo(invoice.memoCode);
  if (!pMemo) {
    reasons.push('payment memo is missing');
  } else {
    const dist = levenshtein(pMemo, iMemo);
    if (dist === 0) {
      score += SCORES.memoExact;
      reasons.push(`memo exactly matches invoice memo ${invoice.memoCode}`);
    } else if (dist === 1) {
      score += SCORES.memoOne;
      reasons.push(`memo differs by 1 character (case-insensitive) from ${invoice.memoCode}`);
    } else if (dist === 2) {
      score += SCORES.memoTwo;
      reasons.push(`memo differs by 2 characters (case-insensitive) from ${invoice.memoCode}`);
    }
  }

  const diff = paymentStroops - remainingStroops;
  if (diff === 0n) {
    score += SCORES.amountExact;
    reasons.push(`amount equals the remaining balance of ${fromStroops(remainingStroops)} ${code}`);
  } else if (diff < 0n) {
    const shortfall = -diff;
    const tolerance = invoiceToleranceStroops(invoice);
    if (tolerance > 0n && shortfall <= tolerance) {
      score += SCORES.toleranceShortfall;
      reasons.push(`amount is ${fromStroops(shortfall)} ${code} under the remaining balance, within the invoice fee tolerance of ${fromStroops(tolerance)} ${code}`);
    } else if (shortfall <= remainingStroops / 100n) {
      score += SCORES.slightUnder;
      reasons.push(`amount is slightly under the remaining balance by ${fromStroops(shortfall)} ${code} (possible fee shortfall)`);
    } else {
      score += SCORES.partial;
      reasons.push(`amount would make the invoice PARTIAL (${fromStroops(shortfall)} ${code} short of the remaining balance)`);
    }
  } else {
    score += SCORES.overpaid;
    reasons.push(`amount would OVERPAY the invoice by ${fromStroops(diff)} ${code}`);
  }

  const payer = payment.from;
  if (payer) {
    const sameInvoice = (invoice.payments || []).some((p) => p && p.from === payer);
    if (sameInvoice) {
      score += SCORES.sameSender;
      reasons.push('same sender as an earlier payment for this invoice');
    } else if (invoice.customer) {
      const customer = String(invoice.customer).trim().toLowerCase();
      const sameCustomer = (Array.isArray(allInvoices) ? allInvoices : []).some((other) => (
        other !== invoice
        && String(other.memoCode || '').toUpperCase() !== String(invoice.memoCode || '').toUpperCase()
        && String(other.customer || '').trim().toLowerCase() === customer
        && (other.payments || []).some((p) => p && p.from === payer)
      ));
      if (sameCustomer) {
        score += SCORES.sameSender;
        reasons.push('same sender as an earlier payment for another invoice from the same customer');
      }
    }
  }

  const timing = timingReason(invoice, payment);
  if (timing) {
    score += timing.points;
    reasons.push(timing.reason);
  }

  if (reasons.length === 0) {
    reasons.push('same receiving wallet and asset; no strong memo, amount, sender or timing signal');
  }

  const newReceived = receivedStroops + paymentStroops;
  const tolerance = invoiceToleranceStroops(invoice);
  const projectedContractStatus = computeStatus(invoice.amount, newReceived);
  const projectedStatus = computeStatus(invoice.amount, newReceived, tolerance);
  const projectedShortfall = targetStroops > newReceived ? targetStroops - newReceived : 0n;
  const projectedRemaining = projectedShortfall;

  return {
    invoiceMemoCode: invoice.memoCode,
    customer: invoice.customer,
    amount: invoice.amount,
    asset: invoice.asset,
    invoiceStatus: invoice.status,
    receivedAmount: invoice.receivedAmount ?? fromStroops(receivedStroops),
    remainingBalance: fromStroops(remainingStroops),
    score,
    reasons,
    projectedStatus,
    projectedContractStatus,
    projectedToleranceApplied: projectedStatus === 'PAID' && projectedContractStatus === 'PARTIAL',
    projectedReceivedAmount: fromStroops(newReceived),
    projectedRemainingBalance: fromStroops(projectedRemaining),
    projectedShortfallAmount: fromStroops(projectedShortfall),
  };
}

function buildSuggestionsForPayment(payment, invoices, { limit = 3 } = {}) {
  const list = Array.isArray(invoices) ? invoices : [];
  const scored = [];
  for (const invoice of list) {
    const suggestion = scoreInvoice(payment, invoice, list);
    if (suggestion) scored.push(suggestion);
  }
  scored.sort((a, b) => (b.score - a.score) || a.invoiceMemoCode.localeCompare(b.invoiceMemoCode));
  const suggestions = scored.slice(0, limit);
  let ambiguous = false;
  let warning = null;
  if (suggestions.length >= 2 && (suggestions[0].score - suggestions[1].score) <= AMBIGUITY_MARGIN) {
    ambiguous = true;
    warning = `Ambiguous match: top suggestions are within ${AMBIGUITY_MARGIN} points of each other (${suggestions[0].score} vs ${suggestions[1].score}). Review carefully before confirming.`;
  }
  return { suggestions, ambiguous, warning };
}

function activeResolutionsForTenant(store, tenantId) {
  return store.listResolutions(tenantId).filter((r) => r && r.status === 'CONFIRMED');
}

function manualResolutionsForInvoice(store, invoice) {
  if (!store || !invoice) return [];
  const tenantId = store.tenantOfInvoice(invoice);
  const memo = normalizeMemo(invoice.memoCode);
  return activeResolutionsForTenant(store, tenantId)
    .filter((r) => normalizeMemo(r.invoiceMemoCode) === memo);
}

function resolutionAttestationView(resolution, contractId) {
  const source = (resolution && resolution.attestation) || {};
  const att = {
    status: source.status || 'NOT_QUEUED',
    contractId: source.contractId || contractId || null,
    attempts: Number(source.attempts || 0),
    queuedAt: source.queuedAt || null,
    submittedAt: source.submittedAt || null,
    confirmedAt: source.confirmedAt || null,
    txHash: source.txHash || null,
    lastError: source.lastError || null,
  };
  let verifyUrl = null;
  if (att.status === 'CONFIRMED') {
    verifyUrl = att.txHash
      ? explorerTxUrl(att.txHash)
      : explorerContractUrl(att.contractId || contractId);
  }
  return { ...att, verifyUrl };
}

function isUndoBlocked(resolution) {
  if (!resolution || resolution.status !== 'CONFIRMED') return true;
  const att = resolution.attestation || {};
  if (att.status === 'CONFIRMED' || att.status === 'PENDING') return true;
  if (att.submittedAt) return true;
  return false;
}

function undoBlockedReason(resolution) {
  if (!resolution || resolution.status !== 'CONFIRMED') return 'resolution is not active';
  const att = resolution.attestation || {};
  if (att.status === 'CONFIRMED') return 'on-chain attestation is already confirmed and cannot be erased';
  if (att.submittedAt) return 'on-chain attestation has already been submitted';
  if (att.status === 'PENDING') return 'on-chain attestation is being submitted';
  return null;
}

function resolutionView(resolution, { contractId } = {}) {
  if (!resolution) return null;
  const att = resolutionAttestationView(resolution, contractId);
  const blocked = isUndoBlocked(resolution);
  return {
    id: resolution.id,
    paymentKey: resolution.paymentKey,
    paymentKeys: Array.isArray(resolution.paymentKeys) ? [...resolution.paymentKeys] : [],
    operationId: resolution.operationId || null,
    pagingToken: resolution.pagingToken || null,
    txId: resolution.txId || null,
    invoiceMemoCode: resolution.invoiceMemoCode,
    originalMemo: resolution.originalMemo,
    from: resolution.from,
    amount: resolution.amount,
    asset: resolution.asset,
    ledgerCreatedAt: resolution.ledgerCreatedAt || null,
    note: resolution.note || '',
    status: resolution.status,
    suggestionScore: resolution.suggestionScore,
    suggestionReasons: Array.isArray(resolution.suggestionReasons) ? [...resolution.suggestionReasons] : [],
    ambiguousAtConfirmation: Boolean(resolution.ambiguousAtConfirmation),
    confirmedAt: resolution.confirmedAt || null,
    reversedAt: resolution.reversedAt || null,
    reversal: resolution.reversal || null,
    attestation: att,
    canUndo: !blocked,
    undoBlockedReason: undoBlockedReason(resolution),
  };
}

function resolutionReportSummary(resolution) {
  if (!resolution) return null;
  return {
    id: resolution.id,
    paymentKey: resolution.paymentKey,
    txId: resolution.txId || null,
    invoiceMemoCode: resolution.invoiceMemoCode,
    originalMemo: resolution.originalMemo,
    note: resolution.note || '',
    status: resolution.status,
    confirmedAt: resolution.confirmedAt || null,
    suggestionScore: resolution.suggestionScore,
    suggestionReasons: Array.isArray(resolution.suggestionReasons) ? [...resolution.suggestionReasons] : [],
    attestationStatus: (resolution.attestation && resolution.attestation.status) || 'NOT_QUEUED',
    attestationTxHash: (resolution.attestation && resolution.attestation.txHash) || null,
  };
}

function findResolutionByPaymentKey(store, tenantId, key) {
  const raw = String(key || '');
  const matches = store.listResolutions(tenantId).filter((r) => {
    if (!r) return false;
    if (r.paymentKey === raw) return true;
    if (Array.isArray(r.paymentKeys) && r.paymentKeys.includes(raw)) return true;
    if (r.txId !== undefined && r.txId !== null && String(r.txId) === raw) return true;
    return false;
  });
  return matches;
}

function findTenantUnmatchedByKey(store, tenantId, key, unmatched = null) {
  const list = Array.isArray(unmatched) ? unmatched : null;
  const candidates = list || store.listPayments().filter((p) => {
    if (!store.paymentBelongsToTenant(p, tenantId)) return false;
    const markers = new Set(store.listUnmatchedMarkers());
    return paymentKeys(p).some((k) => markers.has(k))
      || (p.txId !== undefined && p.txId !== null && markers.has(String(p.txId)));
  });
  const raw = String(key || '');
  const exact = candidates.find((p) => (
    paymentKey(p) === raw || paymentKeys(p).includes(raw)
  ));
  if (exact) return exact;
  const txMatches = candidates.filter((p) => p.txId !== undefined && p.txId !== null && String(p.txId) === raw);
  if (txMatches.length === 1) return txMatches[0];
  return null;
}

function normalizeNote(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw httpError(400, 'note must be a string');
  const note = value.trim();
  if (note.length > 500) throw httpError(400, 'note must be 500 characters or fewer');
  return note;
}

function normalizeIdempotencyKey(value) {
  const key = typeof value === 'string' ? value.trim() : '';
  if (!key) throw httpError(400, 'idempotencyKey is required');
  if (key.length > 200) throw httpError(400, 'idempotencyKey must be 200 characters or fewer');
  return key;
}

function clearPaymentMarkers(store, payment) {
  const keys = new Set(paymentKeys(payment));
  const txId = payment.txId !== undefined && payment.txId !== null ? String(payment.txId) : '';
  store.data.unmatched = store.data.unmatched.filter((marker) => {
    const m = String(marker);
    if (keys.has(m)) return false;
    if (txId && m === txId) return false;
    return true;
  });
}

function reconstructPayment(resolution) {
  const payment = {
    txId: resolution.txId,
    from: resolution.from,
    to: resolution.to || resolution.receivingWallet,
    amount: resolution.amount,
    asset: resolution.asset,
    memo: resolution.originalMemo,
    ledgerCreatedAt: resolution.ledgerCreatedAt || null,
  };
  if (resolution.operationId) payment.operationId = resolution.operationId;
  if (resolution.pagingToken) payment.pagingToken = resolution.pagingToken;
  return payment;
}

function sameResolutionPayment(resolution, payment) {
  const keys = new Set(
    Array.isArray(resolution.paymentKeys) && resolution.paymentKeys.length
      ? resolution.paymentKeys
      : [resolution.paymentKey]
  );
  if (paymentKeys(payment).some((k) => keys.has(k))) return true;
  if (!hasOperationIdentity(payment) && resolution.txId && payment.txId !== undefined
    && String(payment.txId) === String(resolution.txId)) return true;
  return false;
}

function confirmResolution(store, {
  tenantId,
  paymentKey: requestedKey,
  invoiceMemoCode,
  note,
  idempotencyKey,
  contractId = null,
  now = () => new Date().toISOString(),
}) {
  const idem = normalizeIdempotencyKey(idempotencyKey);
  const cleanNote = normalizeNote(note);
  const memoCode = normalizeMemo(invoiceMemoCode);
  if (!memoCode) throw httpError(400, 'invoiceMemoCode is required');

  const existingByIdem = store.listResolutions(tenantId).find((r) => r && r.idempotencyKey === idem);
  if (existingByIdem) {
    const keyMatches = existingByIdem.paymentKey === requestedKey
      || (Array.isArray(existingByIdem.paymentKeys) && existingByIdem.paymentKeys.includes(requestedKey))
      || (existingByIdem.txId && String(existingByIdem.txId) === String(requestedKey));
    if (!keyMatches || normalizeMemo(existingByIdem.invoiceMemoCode) !== memoCode) {
      throw httpError(409, 'idempotencyKey was already used for a different resolution');
    }
    if (existingByIdem.status !== 'CONFIRMED') {
      throw httpError(409, 'idempotencyKey belongs to a reversed resolution');
    }
    return { resolution: existingByIdem, idempotentReplay: true, created: false };
  }

  const { reconcileTenant } = require('./tenant');
  const recomputed = reconcileTenant(store, tenantId);
  const unmatched = recomputed.unmatchedPayments;
  const payment = findTenantUnmatchedByKey(store, tenantId, requestedKey, unmatched);
  if (!payment) throw httpError(404, 'unmatched payment not found');

  const storedInvoice = store.getInvoiceByMemo(memoCode, tenantId);
  if (!storedInvoice) throw httpError(404, 'invoice not found');
  const candidate = recomputed.invoices.find((inv) => (
    normalizeMemo(inv.memoCode) === normalizeMemo(storedInvoice.memoCode)
  ));
  if (!candidate) throw httpError(404, 'invoice not found');
  if (isCancelled(candidate)) throw httpError(409, 'invoice is cancelled');
  if (isSettled(candidate)) throw httpError(409, 'invoice is already settled');
  if (candidate.receivingWallet !== payment.to || !assetsEqual(payment.asset, candidate.asset)) {
    throw httpError(400, 'selected invoice does not match this payment receiving wallet and asset');
  }

  const scored = scoreInvoice(payment, candidate, recomputed.invoices);
  if (!scored) throw httpError(409, 'selected invoice is not eligible for this payment');
  const allSuggestions = buildSuggestionsForPayment(payment, recomputed.invoices);
  const timestamp = now();

  const resolution = {
    id: crypto.randomUUID(),
    paymentKey: paymentKey(payment),
    paymentKeys: paymentKeys(payment),
    operationId: payment.operationId ? String(payment.operationId) : null,
    pagingToken: payment.pagingToken ? String(payment.pagingToken) : null,
    txId: payment.txId !== undefined && payment.txId !== null ? String(payment.txId) : null,
    tenantId,
    invoiceMemoCode: candidate.memoCode,
    originalMemo: typeof payment.memo === 'string' ? payment.memo : '',
    from: payment.from,
    to: payment.to,
    amount: payment.amount,
    asset: payment.asset,
    ledgerCreatedAt: payment.ledgerCreatedAt || null,
    suggestionScore: scored.score,
    suggestionReasons: [...scored.reasons],
    ambiguousAtConfirmation: Boolean(allSuggestions.ambiguous),
    note: cleanNote,
    status: 'CONFIRMED',
    idempotencyKey: idem,
    confirmedAt: timestamp,
    reversedAt: null,
    reversal: null,
    attestation: {
      status: 'NOT_QUEUED',
      contractId: contractId || null,
      attempts: 0,
      queuedAt: null,
      submittedAt: null,
      confirmedAt: null,
      txHash: null,
      lastError: null,
    },
  };

  const active = activeResolutionsForTenant(store, tenantId);
  const { invoices: updatedInvoices } = reconcile([storedInvoice], [payment], [...active, resolution]);
  const updatedInvoice = updatedInvoices[0];

  store.data.resolutions.push(resolution);
  store.data.resolutionAudit.push({
    id: crypto.randomUUID(),
    resolutionId: resolution.id,
    action: 'confirmed',
    at: timestamp,
    tenantId,
    paymentKey: resolution.paymentKey,
    paymentKeys: [...resolution.paymentKeys],
    txId: resolution.txId,
    invoiceMemoCode: resolution.invoiceMemoCode,
    originalMemo: resolution.originalMemo,
    note: resolution.note,
    suggestionScore: resolution.suggestionScore,
    suggestionReasons: [...resolution.suggestionReasons],
  });
  store.data.invoices = store.data.invoices.map((inv) => (inv === storedInvoice ? updatedInvoice : inv));
  clearPaymentMarkers(store, payment);
  store.save();

  return { resolution, invoice: updatedInvoice, idempotentReplay: false, created: true };
}

function undoResolution(store, {
  tenantId,
  resolutionId,
  idempotencyKey,
  now = () => new Date().toISOString(),
}) {
  const idem = normalizeIdempotencyKey(idempotencyKey);
  const resolution = store.getResolution(resolutionId);
  const resolutionTenant = resolution && typeof resolution.tenantId === 'string' && resolution.tenantId
    ? resolution.tenantId
    : DEFAULT_TENANT;
  if (!resolution || resolutionTenant !== tenantId) {
    throw httpError(404, 'resolution not found');
  }
  if (resolution.status === 'REVERSED') {
    if (resolution.reversal && resolution.reversal.idempotencyKey === idem) {
      return { resolution, idempotentReplay: true };
    }
    throw httpError(409, 'resolution is already reversed');
  }
  if (resolution.status !== 'CONFIRMED') {
    throw httpError(409, 'resolution is not active');
  }
  if (isUndoBlocked(resolution)) {
    throw httpError(409, `cannot undo: ${undoBlockedReason(resolution)}`, 'UNDO_LOCKED');
  }
  const invoice = store.getInvoiceByMemo(resolution.invoiceMemoCode, tenantId);
  if (!invoice) throw httpError(404, 'invoice not found');

  const nextPayments = (invoice.payments || []).filter((p) => !sameResolutionPayment(resolution, p));
  const reconciled = reconcile([{ ...invoice, payments: nextPayments }], []).invoices[0];
  const timestamp = now();
  const previousAttestation = resolution.attestation ? { ...resolution.attestation } : null;

  resolution.status = 'REVERSED';
  resolution.reversedAt = timestamp;
  resolution.reversal = {
    at: timestamp,
    tenantId,
    idempotencyKey: idem,
    previousAttestation,
  };
  store.data.invoices = store.data.invoices.map((inv) => (inv === invoice ? reconciled : inv));

  const markerPayment = reconstructPayment(resolution);
  const marker = paymentKey(markerPayment) || resolution.paymentKey || resolution.txId;
  if (marker) store.markUnmatched(marker);
  store.data.resolutionAudit.push({
    id: crypto.randomUUID(),
    resolutionId: resolution.id,
    action: 'reversed',
    at: timestamp,
    tenantId,
    paymentKey: resolution.paymentKey,
    paymentKeys: [...(resolution.paymentKeys || [])],
    txId: resolution.txId,
    invoiceMemoCode: resolution.invoiceMemoCode,
    originalMemo: resolution.originalMemo,
    note: resolution.note,
    reason: 'merchant undo before on-chain attestation submission/confirmation',
    previousAttestation,
  });
  store.save();

  return { resolution, invoice: reconciled, idempotentReplay: false };
}

module.exports = {
  AMBIGUITY_MARGIN,
  SCORES,
  normalizeMemo,
  levenshtein,
  isCancelled,
  isSettled,
  scoreInvoice,
  buildSuggestionsForPayment,
  activeResolutionsForTenant,
  manualResolutionsForInvoice,
  resolutionAttestationView,
  isUndoBlocked,
  undoBlockedReason,
  resolutionView,
  resolutionReportSummary,
  findResolutionByPaymentKey,
  findTenantUnmatchedByKey,
  confirmResolution,
  undoResolution,
  reconstructPayment,
  sameResolutionPayment,
};
