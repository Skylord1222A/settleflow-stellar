'use strict';
// Agent invoice link (private): invoice + payment instructions + signed intent.

const { buildPaymentInstructions, quoteXlmPath } = require('../agent');
const { toStroops, fromStroops } = require('../money');
const { buildIntent, signIntent, tokensMatch } = require('../intent');
const { decodeSegment } = require('./shared');

async function handle(req, res, url, parts, ctx) {
  const { store, config, sendJson, intentSecret } = ctx;

  if (!(req.method === 'GET' && parts[0] === 'api' && parts[1] === 'agent' && parts[2] && parts.length === 3)) {
    return false;
  }

  const invoice = store.getInvoiceByMemo(decodeSegment(parts[2]));
  if (!invoice) {
    await sendJson(res, 404, { error: 'invoice not found' });
    return true;
  }
  if (!invoice.privateToken) {
    await sendJson(res, 403, { error: 'invoice has no private token (legacy or seeded invoice) - create a new invoice to get one' });
    return true;
  }
  const token = url.searchParams.get('token') || '';
  if (!tokensMatch(token, invoice.privateToken)) {
    await sendJson(res, 403, { error: 'invalid or missing private token' });
    return true;
  }
  const source = (url.searchParams.get('source') || invoice.asset.code).trim().toUpperCase();
  let payment;
  try {
    let quote = null;
    // Only quote when the conversion is supported and there is a remainder
    // to pay; avoids a Horizon call for unsupported/settled invoices.
    if (source === 'XLM' && invoice.asset.code === 'USDC') {
      const remaining = toStroops(invoice.amount) - toStroops(String(invoice.receivedAmount ?? '0'));
      if (remaining > 0n) {
        quote = await quoteXlmPath(config.HORIZON_URL, {
          destinationAsset: invoice.asset,
          destinationAmount: fromStroops(remaining),
        });
      }
    }
    payment = buildPaymentInstructions(invoice, source, quote);
  } catch (err) {
    await sendJson(res, err.statusCode || 500, { error: err.message });
    return true;
  }
  const intent = buildIntent(payment);
  const { algorithm, signature } = signIntent(intent, intentSecret);
  await sendJson(res, 200, {
    network: 'TESTNET',
    invoice: {
      memoCode: invoice.memoCode,
      customer: invoice.customer,
      amount: invoice.amount,
      asset: invoice.asset,
      dueDate: invoice.dueDate,
      receivingWallet: invoice.receivingWallet,
      status: invoice.status,
      receivedAmount: invoice.receivedAmount,
    },
    payment,
    intent,
    signature,
    signatureAlgorithm: algorithm,
  });
  return true;
}

module.exports = { handle };
