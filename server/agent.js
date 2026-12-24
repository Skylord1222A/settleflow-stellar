'use strict';
// Any-asset invoice payment.
//
// A USDC-denominated invoice can be paid by a buyer who only holds XLM:
// Horizon quotes a strict-receive path (native XLM -> destination USDC, i.e.
// the testnet SDEX orderbook) and the buyer submits a pathPaymentStrictReceive
// with sendMax = quote x 1.05 (rounded UP) and the invoice memo. The Horizon
// watcher normalizes path_payment_strict_receive records to the DESTINATION
// asset + amount, so the existing deterministic matcher reconciles the
// invoice to PAID/PARTIAL exactly like a direct payment.
//
// Pure rule-based conversion of an invoice + source asset + quote into
// payment instructions; the HTTP layer (server/index.js) exposes it as the
// agent invoice link (GET /api/agent/:memo?source=XLM|USDC).

const { toStroops, fromStroops } = require('./money');

// Multiply a decimal amount by 1.05 and round UP at stroop (7-decimal)
// precision, so a path payment never fails for being a hair under the quote.
function add5PercentRoundUp(decimalStr) {
  const stroops = toStroops(decimalStr);
  const scaled = (stroops * 105n + 99n) / 100n; // ceil(stroops * 1.05)
  return fromStroops(scaled);
}

// Remaining amount (stroops) still owed on an invoice.
function remainingStroops(invoice) {
  const target = toStroops(invoice.amount);
  const received = toStroops(String(invoice.receivedAmount ?? '0'));
  return target - received;
}

// ---------------------------------------------------------------------------
// Horizon strict-receive quote: cheapest native-XLM source path for paying
// `destinationAmount` of `destinationAsset` ({code:'USDC', issuer:'G...'}).
// Returns { sourceAmount, destinationAmount, path } or null when no path.
// Pure fetch wrapper - tested with mocked fetch, no network in tests.
// ---------------------------------------------------------------------------
async function quoteXlmPath(horizonUrl, { destinationAsset, destinationAmount }) {
  const url = new URL(`${horizonUrl.replace(/\/$/, '')}/paths/strict-receive`);
  url.searchParams.set('source_assets', 'native');
  if (destinationAsset.code === 'XLM') {
    url.searchParams.set('destination_asset_type', 'native');
  } else {
    url.searchParams.set('destination_asset_type', 'credit_alphanum4');
    url.searchParams.set('destination_asset_code', destinationAsset.code);
    url.searchParams.set('destination_asset_issuer', destinationAsset.issuer);
  }
  url.searchParams.set('destination_amount', String(destinationAmount));

  const res = await fetch(url, { headers: { Accept: 'application/hal+json' } });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw Object.assign(new Error(`Horizon path quote ${res.status}: ${body.slice(0, 200)}`), { statusCode: 502 });
  }
  const page = await res.json();
  const records = (page._embedded?.records || []).filter((r) => r.source_asset_type === 'native');
  if (records.length === 0) return null;
  const best = records.sort((a, b) => Number(a.source_amount) - Number(b.source_amount))[0];
  return {
    sourceAmount: String(best.source_amount),
    destinationAmount: String(best.destination_amount),
    path: (best.path || []).map((a) => ({ code: a.asset_code || 'XLM', issuer: a.asset_issuer || null })),
  };
}

// ---------------------------------------------------------------------------
// Build payment instructions for `source` ('XLM' | invoice asset code).
// invoice: store invoice record. quote: output of quoteXlmPath (required only
// when source != invoice asset). Throws Errors with statusCode for bad input.
// ---------------------------------------------------------------------------
function buildPaymentInstructions(invoice, source, quote, options = {}) {
  if (typeof source !== 'string') {
    throw Object.assign(new Error('source must be "XLM" or the invoice asset code'), { statusCode: 400 });
  }
  const src = source.trim().toUpperCase();
  const invAsset = invoice.asset.code;
  const remaining = remainingStroops(invoice);
  if (remaining <= 0n || invoice.toleranceApplied) {
    throw Object.assign(
      new Error(`invoice is already settled (status ${invoice.status}) - nothing left to pay`),
      { statusCode: 409 }
    );
  }
  const requested = options && options.amountStroops;
  const payStroops = requested === undefined || requested === null ? remaining : requested;
  if (typeof payStroops !== 'bigint' || payStroops <= 0n) {
    throw Object.assign(
      new Error('payment amount must be greater than zero'),
      { statusCode: 400, code: 'INVALID_AMOUNT' }
    );
  }
  const destAmount = fromStroops(payStroops);

  // Direct payment in the invoice's own asset.
  if (src === invAsset) {
    return {
      op: 'payment',
      source: src,
      destination: invoice.receivingWallet,
      memo: invoice.memoCode,
      asset: invoice.asset,
      amount: destAmount,
      note: `send exactly ${destAmount} ${invAsset} to the merchant wallet with the exact memo text`,
    };
  }

  // Conversion path: pay a USDC invoice from native XLM via SDEX.
  if (invAsset === 'USDC' && src === 'XLM') {
    if (!quote || typeof quote.sourceAmount !== 'string') {
      throw Object.assign(new Error('no conversion path available right now (try again later)'), { statusCode: 502 });
    }
    const sendMax = add5PercentRoundUp(quote.sourceAmount);
    return {
      op: 'pathPaymentStrictReceive',
      source: 'XLM',
      destination: invoice.receivingWallet,
      memo: invoice.memoCode,
      sendAsset: { code: 'XLM' },
      sendMax,
      destAsset: invoice.asset,
      destAmount,
      path: quote.path || [],
      quote: { sourceAmount: quote.sourceAmount, destinationAmount: quote.destinationAmount },
      note: `pathPaymentStrictReceive: send native XLM (max ${sendMax}), the network converts to exactly ${destAmount} USDC delivered with the exact memo text - no trustline needed on your side`,
    };
  }

  throw Object.assign(
    new Error(`paying a ${invAsset} invoice with ${src} is not supported (supported sources: ${invAsset}, or XLM for USDC invoices)`),
    { statusCode: 400 }
  );
}

module.exports = { add5PercentRoundUp, remainingStroops, quoteXlmPath, buildPaymentInstructions };
