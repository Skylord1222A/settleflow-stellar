'use strict';
// Offline Horizon fixture for AttestationService tests. Builds transaction and
// operation responses from the test store's known payments/resolutions so the
// real verification code runs without network access.

function assetFields(asset) {
  if (!asset || asset.code === 'XLM') return { asset_type: 'native' };
  return {
    asset_type: asset.code.length <= 4 ? 'credit_alphanum4' : 'credit_alphanum12',
    asset_code: asset.code,
    asset_issuer: asset.issuer,
  };
}

function txKey(value) {
  return String(value || '').toLowerCase();
}

function collectTxPayments(store) {
  const byTx = new Map();
  const add = (payment) => {
    if (!payment || !payment.txId) return;
    const txId = txKey(payment.txId);
    if (!byTx.has(txId)) byTx.set(txId, { memo: String(payment.memo ?? ''), ops: new Map() });
    const tx = byTx.get(txId);
    const opId = String(payment.operationId ?? payment.pagingToken ?? payment.txId);
    if (!tx.ops.has(opId)) {
      const pagingToken = String(payment.pagingToken ?? payment.operationId ?? payment.txId);
      tx.ops.set(opId, {
        id: opId,
        paging_token: pagingToken,
        transaction_hash: String(payment.txId),
        transaction_successful: true,
        type: 'payment',
        from: payment.from,
        to: payment.to,
        amount: String(payment.amount),
        ...assetFields(payment.asset),
      });
    }
  };
  for (const inv of store.listInvoices()) {
    for (const payment of inv.payments || []) {
      add({ ...payment, to: payment.to || inv.receivingWallet });
    }
  }
  for (const resolution of store.listResolutions ? store.listResolutions() : []) {
    if (!resolution || !resolution.txId) continue;
    add({
      txId: resolution.txId,
      operationId: resolution.operationId || undefined,
      pagingToken: resolution.pagingToken || undefined,
      from: resolution.from,
      to: resolution.to,
      amount: resolution.amount,
      asset: resolution.asset,
      memo: resolution.originalMemo,
    });
  }
  if (typeof store.listPayments === 'function') {
    for (const payment of store.listPayments()) add(payment);
  }
  return byTx;
}

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function makeHorizonFetch(store) {
  return async (input) => {
    const url = new URL(String(input));
    const opsMatch = /\/transactions\/([^/]+)\/operations$/.exec(url.pathname);
    const txMatch = /\/transactions\/([^/]+)$/.exec(url.pathname);
    const txId = txKey(decodeURIComponent((opsMatch || txMatch || [])[1] || ''));
    const tx = collectTxPayments(store).get(txId);
    if (!tx) return jsonResponse({ message: 'transaction not found' }, 404);
    if (opsMatch) {
      return jsonResponse({
        _embedded: { records: [...tx.ops.values()] },
      });
    }
    return jsonResponse({
      hash: txId,
      successful: true,
      ledger: 100,
      memo_type: 'text',
      memo: tx.memo,
      operation_count: tx.ops.size,
    });
  };
}

module.exports = { makeHorizonFetch };
