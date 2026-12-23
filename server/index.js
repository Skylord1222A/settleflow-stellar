'use strict';
// SettleFlow Intelligence - Node server.
// Serves the static dashboard, the JSON API, the buyer payment pages,
// and settlement reports. Single process, single window, this project only.

const http = require('http');
const fs = require('fs');
const path = require('path');
const config = require('./config');
const { Store } = require('./store');
const { createInvoice } = require('./invoices');
const { scanWallets, isValidPublicKey } = require('./horizon');
const { reconcileAll } = require('./engine');
const { buildReport, buildCsv, buildHtml } = require('./report');
const { buildPaymentInstructions, quoteXlmPath } = require('./agent');
const { toStroops, fromStroops } = require('./money');
const { loadOrCreateSecret, buildIntent, signIntent, tokensMatch } = require('./intent');
const { processCrosschainBurn, normalizeBurnTxHash } = require('./crosschain');
const { seedIfEmpty } = require('./seed');
const { paymentKeys, hasOperationIdentity } = require('./payment-identity');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const STORE_PATH = path.resolve(__dirname, '..', config.DATA_DIR, config.STORE_FILE);
function isUnmatchedPayment(payment, markers) {
  if (paymentKeys(payment).some((k) => markers.has(k))) return true;
  return !hasOperationIdentity(payment) && markers.has(payment.txId);
}

function unmatchedPaymentsFor(all, unmatched) {
  const keys = new Set(unmatched.flatMap((p) => paymentKeys(p)));
  return all.filter((p) => paymentKeys(p).some((k) => keys.has(k)));
}

const MAX_BODY_BYTES = 1e6;

const store = new Store(STORE_PATH);

// Intent signing key for agent auto-pay. Order: process.env (tests),
// .env, auto-generated + appended to .env; ephemeral if not writable.
const INTENT_SECRET = config.INTENT_SECRET || loadOrCreateSecret(path.join(process.cwd(), '.env'));

// Hosted demo (e.g. Render free, ephemeral disk): seed public proof data on
// first boot when DEMO_SEED=1 and the store is empty.
if (config.DEMO_SEED === '1') {
  const seedPath = path.join(__dirname, '..', config.SEED_FILE);
  const seeded = seedIfEmpty(store, seedPath);
  if (seeded.seeded) {
    console.log(`[seed] demo state loaded: ${seeded.invoices} invoices (public testnet proof data)`);
  }
}

// Optional seed wallets from .env WATCH_WALLETS (comma-separated).
for (const w of (config.WATCH_WALLETS || '').split(',').map((s) => s.trim()).filter(Boolean)) {
  if (isValidPublicKey(w)) store.addWallet(w);
}

// ---------------------------------------------------------------------------
// tiny helpers

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function sendJson(res, status, body) {
  const data = JSON.stringify(body, null, 2);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    // Accumulate raw Buffers and decode once at the end: decoding per chunk
    // would corrupt multi-byte UTF-8 sequences split across chunk boundaries.
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = (statusCode, message) => {
      if (settled) return;
      settled = true;
      reject(Object.assign(new Error(message), { statusCode }));
    };

    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      fail(413, 'body too large');
      req.resume();
      return;
    }

    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        chunks.length = 0;
        fail(413, 'body too large');
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      if (size === 0) {
        settled = true;
        return resolve({});
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      try {
        const parsed = JSON.parse(raw);
        settled = true;
        resolve(parsed);
      } catch {
        fail(400, 'invalid JSON body');
      }
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function decodeSegment(segment) {
  try { return decodeURIComponent(segment); } catch { return segment; }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function serveStatic(res, filePath) {
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
    res.end(data);
  });
}

// ---------------------------------------------------------------------------
// API routes

async function handleApi(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]

  if (req.method === 'GET' && url.pathname === '/api/health') {
    return sendJson(res, 200, { ok: true, horizon: config.HORIZON_URL, network: 'TESTNET' });
  }

  if (req.method === 'GET' && url.pathname === '/api/invoices') {
    return sendJson(res, 200, { invoices: store.listInvoices() });
  }

  if (req.method === 'POST' && url.pathname === '/api/invoices') {
    const body = await readBody(req);
    if (!isPlainObject(body)) {
      return sendJson(res, 400, { error: 'request body must be a JSON object', details: ['request body must be a JSON object'] });
    }
    const invoice = createInvoice(store, body, { usdcIssuer: config.USDC_ISSUER });
    return sendJson(res, 201, {
      invoice,
      payUrl: `/pay/${invoice.memoCode}`,
      privateToken: invoice.privateToken,
      privatePayUrl: `/pay/${invoice.memoCode}?token=${invoice.privateToken}`,
    });
  }

  if (req.method === 'GET' && parts[0] === 'api' && parts[1] === 'invoices' && parts[2] && parts.length === 3) {
    const invoice = store.getInvoiceByMemo(decodeSegment(parts[2]));
    if (!invoice) return sendJson(res, 404, { error: 'invoice not found' });
    return sendJson(res, 200, { invoice });
  }

  // Buyer payment page data. PRIVATE INVOICE LINK: without the invoice's
  // private token only memo + status are exposed; with the token the buyer
  // gets the full (still limited) view. Intentionally no payments/id ever.
  if (req.method === 'GET' && parts[0] === 'api' && parts[1] === 'pay' && parts[2] && parts.length === 3) {
    const invoice = store.getInvoiceByMemo(decodeSegment(parts[2]));
    if (!invoice) return sendJson(res, 404, { error: 'invoice not found' });
    const token = url.searchParams.get('token') || '';
    if (!invoice.privateToken || !tokensMatch(token, invoice.privateToken)) {
      return sendJson(res, 200, {
        memoCode: invoice.memoCode,
        status: invoice.status,
        private: true,
        note: 'private invoice: amount, customer and wallet are hidden - open the private payment link (with token) the merchant sent you',
      });
    }
    return sendJson(res, 200, {
      memoCode: invoice.memoCode,
      customer: invoice.customer,
      amount: invoice.amount,
      asset: invoice.asset,
      dueDate: invoice.dueDate,
      receivingWallet: invoice.receivingWallet,
      status: invoice.status,
      receivedAmount: invoice.receivedAmount,
      usdcIssuer: invoice.asset.issuer || config.USDC_ISSUER,
    });
  }

  // Agent invoice link (PRIVATE): fetch an invoice plus exact payment
  // instructions AND a signed payment intent. Requires the invoice's private
  // token. GET /api/agent/:memo?token=..&source=XLM|USDC
  if (req.method === 'GET' && parts[0] === 'api' && parts[1] === 'agent' && parts[2] && parts.length === 3) {
    const invoice = store.getInvoiceByMemo(decodeSegment(parts[2]));
    if (!invoice) return sendJson(res, 404, { error: 'invoice not found' });
    if (!invoice.privateToken) {
      return sendJson(res, 403, { error: 'invoice has no private token (legacy or seeded invoice) - create a new invoice to get one' });
    }
    const token = url.searchParams.get('token') || '';
    if (!tokensMatch(token, invoice.privateToken)) {
      return sendJson(res, 403, { error: 'invalid or missing private token' });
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
      return sendJson(res, err.statusCode || 500, { error: err.message });
    }
    const intent = buildIntent(payment);
    const { algorithm, signature } = signIntent(intent, INTENT_SECRET);
    return sendJson(res, 200, {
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
  }

  if (req.method === 'GET' && url.pathname === '/api/wallets') {
    return sendJson(res, 200, { wallets: store.listWallets() });
  }

  if (req.method === 'POST' && url.pathname === '/api/wallets') {
    const body = await readBody(req);
    if (!isPlainObject(body)) {
      return sendJson(res, 400, { error: 'request body must be a JSON object', details: ['request body must be a JSON object'] });
    }
    const key = typeof body.wallet === 'string' ? body.wallet.trim() : '';
    if (!isValidPublicKey(key)) {
      return sendJson(res, 400, { error: 'wallet must be a valid Stellar public key (G...)' });
    }
    return sendJson(res, 201, { wallets: store.addWallet(key) });
  }

  if (req.method === 'POST' && url.pathname === '/api/scan') {
    const summary = await scanWallets(store, { horizonUrl: config.HORIZON_URL });
    return sendJson(res, 200, { summary });
  }

  if (req.method === 'GET' && url.pathname === '/api/unmatched') {
    const markers = new Set(store.listUnmatchedMarkers());
    return sendJson(res, 200, { unmatched: store.listPayments().filter((p) => isUnmatchedPayment(p, markers)) });
  }

  // CCTP V2 cross-chain settlement: fetch the Circle sandbox attestation for
  // a Base Sepolia burn, parse the forwarder hook memo, call Stellar
  // CctpForwarder.mint_and_forward, and reconcile by burn tx hash.
  if (req.method === 'POST' && url.pathname === '/api/crosschain/process') {
    const body = await readBody(req);
    if (!isPlainObject(body)) {
      return sendJson(res, 400, { error: 'request body must be a JSON object' });
    }
    if (!normalizeBurnTxHash(body.burnTxHash)) {
      return sendJson(res, 400, { error: 'burnTxHash must be a 32-byte 0x-prefixed transaction hash' });
    }
    if (!config.CROSSCHAIN_RELAYER_SECRET) {
      return sendJson(res, 503, { error: 'cross-chain relayer not configured (CROSSCHAIN_RELAYER_SECRET)' });
    }
    try {
      const result = await processCrosschainBurn(store, {
        burnTxHash: body.burnTxHash,
        irisUrl: config.CROSSCHAIN_IRIS_URL,
        forwarderContractId: config.CCTP_FORWARDER_CONTRACT_ID,
        usdcIssuer: config.USDC_ISSUER,
        rpcUrl: config.SOROBAN_RPC_URL,
        relayerSecret: config.CROSSCHAIN_RELAYER_SECRET,
      });
      return sendJson(res, result.duplicate ? 200 : 201, result);
    } catch (err) {
      return sendJson(res, err.statusCode || 502, { error: err.message });
    }
  }

  if (req.method === 'GET' && url.pathname === '/api/report.json') {
    // Full deterministic recompute from all known payments.
    const all = store.listPayments();
    const { invoices, unmatched } = reconcileAll(store.listInvoices(), all);
    return sendJson(res, 200, buildReport(invoices, unmatchedPaymentsFor(all, unmatched)));
  }

  if (req.method === 'GET' && url.pathname === '/api/report.csv') {
    const { invoices } = reconcileAll(store.listInvoices(), store.listPayments());
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="settleflow-report.csv"',
    });
    return res.end(buildCsv(invoices));
  }

  return sendJson(res, 404, { error: 'not found' });
}

// ---------------------------------------------------------------------------
// server

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/' || url.pathname === '/index.html') {
      return serveStatic(res, path.join(PUBLIC_DIR, 'index.html'));
    }
    if (url.pathname === '/pricing') {
      return serveStatic(res, path.join(PUBLIC_DIR, 'pricing.html'));
    }
    if (url.pathname === '/app.js') {
      return serveStatic(res, path.join(PUBLIC_DIR, 'app.js'));
    }
    if (url.pathname === '/style.css') {
      return serveStatic(res, path.join(PUBLIC_DIR, 'style.css'));
    }
    if (url.pathname === '/report.html') {
      const all = store.listPayments();
      const { invoices, unmatched } = reconcileAll(store.listInvoices(), all);
      const report = buildReport(invoices, unmatchedPaymentsFor(all, unmatched));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(buildHtml(report));
    }
    // Buyer payment page /pay/SF-XXXXXX
    const payMatch = url.pathname.match(/^\/pay\/(SF-[A-Z2-9]{6})$/i);
    if (payMatch) {
      return serveStatic(res, path.join(PUBLIC_DIR, 'pay.html'));
    }
    if (url.pathname.startsWith('/api/')) {
      return await handleApi(req, res, url);
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  } catch (err) {
    if (res.headersSent) return res.end();
    sendJson(res, err.statusCode || 500, { error: err.message, details: err.details });
  }
});

const PORT = Number(config.PORT);
server.listen(PORT, () => {
  console.log(`SettleFlow Intelligence (testnet scaffold) running at http://localhost:${PORT}`);
  console.log(`  Horizon:  ${config.HORIZON_URL}`);
  console.log(`  Soroban:  ${config.SOROBAN_RPC_URL}${config.SETTLEMENT_CONTRACT_ID ? ` (registry: ${config.SETTLEMENT_CONTRACT_ID})` : ' (no registry configured)'}`);
  console.log(`  Watching ${store.listWallets().length} wallet(s). POST /api/scan to poll Horizon.`);
});

// Background watcher: poll Horizon for all watched wallets every 60s.
// Read-only. Disable in tests.
if (!config.isTest) {
  setInterval(async () => {
    try {
      const summary = await scanWallets(store, { horizonUrl: config.HORIZON_URL, logger: null });
      if (summary.applied || summary.unmatched) {
        console.log(`[watcher] applied=${summary.applied} unmatched=${summary.unmatched} dup=${summary.duplicates}`);
      }
    } catch (err) {
      console.error(`[watcher] ${err.message}`);
    }
  }, 60_000).unref();
}

module.exports = { server, store };
