'use strict';
// Merchant invoice routes: list, create, detail.

const { createInvoice } = require('../invoices');
const { decodeSegment, isPlainObject, readBody } = require('./shared');

async function handle(req, res, url, parts, ctx) {
  const { store, config, attestation, views, sendJson, tenantId } = ctx;

  if (req.method === 'GET' && url.pathname === '/api/invoices') {
    await sendJson(res, 200, { invoices: store.listInvoices(tenantId).map(views.invoiceView) });
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/invoices') {
    const body = await readBody(req);
    if (!isPlainObject(body)) {
      await sendJson(res, 400, { error: 'request body must be a JSON object', details: ['request body must be a JSON object'] });
      return true;
    }
    const invoice = createInvoice(store, body, { usdcIssuer: config.USDC_ISSUER, tenantId });
    try {
      await attestation.registerInvoice(invoice);
    } catch (err) {
      console.error(`[attest] register_invoice ${invoice.memoCode}: ${err.message}`);
    }
    const saved = store.getInvoiceByMemo(invoice.memoCode, tenantId) || invoice;
    await sendJson(res, 201, {
      invoice: views.invoiceView(saved),
      payUrl: `/pay/${invoice.memoCode}`,
      privateToken: invoice.privateToken,
      privatePayUrl: `/pay/${invoice.memoCode}?token=${invoice.privateToken}`,
    });
    return true;
  }

  if (req.method === 'GET' && parts[0] === 'api' && parts[1] === 'invoices' && parts[2] && parts.length === 3) {
    const invoice = store.getInvoiceByMemo(decodeSegment(parts[2]), tenantId);
    if (!invoice) {
      await sendJson(res, 404, { error: 'invoice not found' });
      return true;
    }
    await sendJson(res, 200, { invoice: views.invoiceView(invoice) });
    return true;
  }

  return false;
}

module.exports = { handle };
