'use strict';
// Payment operation identity.
// Horizon returns one record per payment operation; a single Stellar
// transaction can contain multiple payment operations. Dedup on the
// operation id / paging token so distinct operations in one tx all count.
// Only legacy/synthetic records without either identity fall back to txId
// (e.g. CCTP cross-chain payments keyed by the Base burn tx hash).

function operationKeys(payment) {
  const keys = [];
  if (!payment || typeof payment !== 'object') return keys;
  const opId = payment.operationId ?? payment.operation_id;
  const paging = payment.pagingToken ?? payment.paging_token;
  for (const value of [opId, paging]) {
    if (value === undefined || value === null) continue;
    const text = String(value);
    if (!text) continue;
    const key = `op:${text}`;
    if (!keys.includes(key)) keys.push(key);
  }
  return keys;
}

function hasOperationIdentity(payment) {
  return operationKeys(payment).length > 0;
}

function paymentKeys(payment) {
  const keys = operationKeys(payment);
  if (keys.length > 0) return keys;
  if (payment && payment.txId !== undefined && payment.txId !== null && String(payment.txId) !== '') {
    return [String(payment.txId)];
  }
  return [];
}

function paymentKey(payment) {
  return paymentKeys(payment)[0] || '';
}

// True when two records describe the same payment operation, or when either
// side is a legacy identity-less record sharing the same txId.
function paymentsConflict(a, b) {
  const aKeys = new Set(paymentKeys(a));
  if (paymentKeys(b).some((k) => aKeys.has(k))) return true;
  return Boolean(a && b && a.txId !== undefined && a.txId === b.txId
    && (!hasOperationIdentity(a) || !hasOperationIdentity(b)));
}

module.exports = {
  operationKeys,
  hasOperationIdentity,
  paymentKeys,
  paymentKey,
  paymentsConflict,
};
