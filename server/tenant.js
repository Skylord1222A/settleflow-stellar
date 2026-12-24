'use strict';
// Tenant-scoped reconciliation/report helpers.

const { reconcileAll } = require('./engine');
const { buildReport } = require('./report');
const { paymentKeys } = require('./payment-identity');
const {
  normalizeMemo,
  activeResolutionsForTenant,
  sameResolutionPayment,
  resolutionReportSummary,
} = require('./resolutions');

function isUnmatchedPayment(payment, markers) {
  if (paymentKeys(payment).some((k) => markers.has(k))) return true;
  if (payment && payment.txId !== undefined && payment.txId !== null && markers.has(String(payment.txId))) {
    return true;
  }
  return false;
}

function unmatchedPaymentsFor(all, unmatched) {
  const keys = new Set(unmatched.flatMap((p) => paymentKeys(p)));
  return all.filter((p) => paymentKeys(p).some((k) => keys.has(k)));
}

function tenantPayments(store, tenantId) {
  return store.listPayments().filter((p) => store.paymentBelongsToTenant(p, tenantId));
}

function tenantUnmatched(store, tenantId) {
  const markers = new Set(store.listUnmatchedMarkers());
  const active = activeResolutionsForTenant(store, tenantId);
  return tenantPayments(store, tenantId).filter((p) => (
    isUnmatchedPayment(p, markers) && !active.some((r) => sameResolutionPayment(r, p))
  ));
}

function reconcileTenant(store, tenantId) {
  const invoices = store.listInvoices(tenantId);
  const payments = tenantPayments(store, tenantId);
  const active = activeResolutionsForTenant(store, tenantId);
  const { invoices: reconciled, unmatched } = reconcileAll(invoices, payments, active);
  const enriched = reconciled.map((inv) => {
    const memo = normalizeMemo(inv.memoCode);
    const manual = active.filter((r) => normalizeMemo(r.invoiceMemoCode) === memo);
    if (manual.length === 0) return inv;
    return {
      ...inv,
      manualResolutions: manual.map(resolutionReportSummary),
    };
  });
  return { invoices: enriched, unmatchedPayments: unmatchedPaymentsFor(payments, unmatched) };
}

function buildTenantReport(store, tenantId) {
  const { invoices, unmatchedPayments } = reconcileTenant(store, tenantId);
  return buildReport(invoices, unmatchedPayments);
}

module.exports = {
  isUnmatchedPayment,
  unmatchedPaymentsFor,
  tenantPayments,
  tenantUnmatched,
  reconcileTenant,
  buildTenantReport,
};
