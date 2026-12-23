'use strict';
// Tenant-scoped reconciliation/report helpers.

const { reconcileAll } = require('./engine');
const { buildReport } = require('./report');
const { paymentKeys, hasOperationIdentity } = require('./payment-identity');

function isUnmatchedPayment(payment, markers) {
  if (paymentKeys(payment).some((k) => markers.has(k))) return true;
  return !hasOperationIdentity(payment) && markers.has(payment.txId);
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
  return tenantPayments(store, tenantId).filter((p) => isUnmatchedPayment(p, markers));
}

function reconcileTenant(store, tenantId) {
  const invoices = store.listInvoices(tenantId);
  const payments = tenantPayments(store, tenantId);
  const { invoices: reconciled, unmatched } = reconcileAll(invoices, payments);
  return { invoices: reconciled, unmatchedPayments: unmatchedPaymentsFor(payments, unmatched) };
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
