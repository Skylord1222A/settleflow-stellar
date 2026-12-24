'use strict';
// Merchant resolution of unmatched payments: suggestions, confirm, undo, audit.
// Every route here goes through the shared merchant auth gate in api.js.

const path = require('path');
const { isPlainObject, readBody } = require('./shared');
const { DEFAULT_TENANT } = require('../store');
const { tenantUnmatched, reconcileTenant } = require('../tenant');
const { paymentKey, paymentKeys } = require('../payment-identity');
const {
  buildSuggestionsForPayment,
  findTenantUnmatchedByKey,
  confirmResolution,
  undoResolution,
  resolutionView,
} = require('../resolutions');
const { resetDemo } = require('../seed');

function decodePart(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

async function handle(req, res, url, parts, ctx) {
  const {
    store, config, attestation, sendJson, tenantId, views,
  } = ctx;

  // GET /api/unmatched/:key/suggestions
  if (req.method === 'GET' && parts[0] === 'api' && parts[1] === 'unmatched'
    && parts[3] === 'suggestions' && parts.length === 4) {
    const key = decodePart(parts[2]);
    const payment = findTenantUnmatchedByKey(store, tenantId, key);
    if (!payment) {
      await sendJson(res, 404, { error: 'unmatched payment not found' });
      return true;
    }
    const { invoices } = reconcileTenant(store, tenantId);
    const result = buildSuggestionsForPayment(payment, invoices);
    await sendJson(res, 200, {
      payment: {
        key: paymentKey(payment),
        paymentKeys: paymentKeys(payment),
        txId: payment.txId,
        from: payment.from,
        to: payment.to,
        amount: payment.amount,
        asset: payment.asset,
        memo: payment.memo,
        ledgerCreatedAt: payment.ledgerCreatedAt || null,
      },
      suggestions: result.suggestions,
      ambiguous: result.ambiguous,
      warning: result.warning,
    });
    return true;
  }

  // POST /api/unmatched/:key/resolve
  if (req.method === 'POST' && parts[0] === 'api' && parts[1] === 'unmatched'
    && parts[3] === 'resolve' && parts.length === 4) {
    const key = decodePart(parts[2]);
    const body = await readBody(req);
    if (!isPlainObject(body)) {
      await sendJson(res, 400, { error: 'request body must be a JSON object' });
      return true;
    }
    try {
      const result = confirmResolution(store, {
        tenantId,
        paymentKey: key,
        invoiceMemoCode: body.invoiceMemoCode,
        note: body.note,
        idempotencyKey: body.idempotencyKey,
        contractId: config.SETTLEMENT_CONTRACT_ID,
      });
      if (result.created && attestation) {
        try {
          await attestation.processResolution(result.resolution.id);
        } catch (err) {
          console.error(`[attest] resolution queue: ${err.message}`);
        }
      }
      const latest = store.getResolution(result.resolution.id) || result.resolution;
      const invoice = store.getInvoiceByMemo(latest.invoiceMemoCode, tenantId);
      await sendJson(res, result.created ? 201 : 200, {
        resolution: resolutionView(latest, { contractId: config.SETTLEMENT_CONTRACT_ID }),
        invoice: invoice && views ? views.invoiceView(invoice) : invoice || null,
        idempotentReplay: result.idempotentReplay,
      });
    } catch (err) {
      await sendJson(res, err.statusCode || 500, { error: err.message, code: err.code });
    }
    return true;
  }

  // POST /api/resolutions/:id/undo
  if (req.method === 'POST' && parts[0] === 'api' && parts[1] === 'resolutions'
    && parts[3] === 'undo' && parts.length === 4) {
    const id = decodePart(parts[2]);
    const body = await readBody(req);
    if (!isPlainObject(body)) {
      await sendJson(res, 400, { error: 'request body must be a JSON object' });
      return true;
    }
    try {
      const result = undoResolution(store, {
        tenantId,
        resolutionId: id,
        idempotencyKey: body.idempotencyKey,
      });
      const invoice = store.getInvoiceByMemo(result.resolution.invoiceMemoCode, tenantId);
      await sendJson(res, 200, {
        resolution: resolutionView(result.resolution, { contractId: config.SETTLEMENT_CONTRACT_ID }),
        invoice: invoice && views ? views.invoiceView(invoice) : invoice || null,
        idempotentReplay: result.idempotentReplay,
      });
    } catch (err) {
      await sendJson(res, err.statusCode || 500, { error: err.message, code: err.code });
    }
    return true;
  }

  // GET /api/resolutions
  if (req.method === 'GET' && parts[0] === 'api' && parts[1] === 'resolutions' && parts.length === 2) {
    await sendJson(res, 200, {
      resolutions: store.listResolutions(tenantId).map((r) => resolutionView(r, {
        contractId: config.SETTLEMENT_CONTRACT_ID,
      })),
      audit: store.listResolutionAudit(tenantId),
    });
    return true;
  }

  // GET /api/demo/status
  if (req.method === 'GET' && url.pathname === '/api/demo/status') {
    await sendJson(res, 200, { demo: config.DEMO_SEED === '1' });
    return true;
  }

  // POST /api/demo/reset
  if (req.method === 'POST' && url.pathname === '/api/demo/reset') {
    if (config.DEMO_SEED !== '1') {
      await sendJson(res, 403, { error: 'demo reset is only available when DEMO_SEED=1' });
      return true;
    }
    if (tenantId !== DEFAULT_TENANT) {
      await sendJson(res, 403, { error: 'demo reset is only available to the default demo tenant' });
      return true;
    }
    try {
      const seedPath = path.resolve(__dirname, '..', '..', config.SEED_FILE || 'seed/demo-store.json');
      const result = resetDemo(store, seedPath);
      if (!result.seeded) {
        await sendJson(res, 500, { error: `demo reset failed: ${result.reason}` });
        return true;
      }
      await sendJson(res, 200, { reset: true, invoices: result.invoices });
    } catch (err) {
      await sendJson(res, 500, { error: err.message });
    }
    return true;
  }

  return false;
}

module.exports = { handle };
