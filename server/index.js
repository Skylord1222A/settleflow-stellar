'use strict';
// SettleFlow Intelligence - Node server.
// Serves the static dashboard, the JSON API, the buyer payment pages,
// and settlement reports. Single process, single window, this project only.

const http = require('http');
const fs = require('fs');
const path = require('path');
const config = require('./config');
const { Store } = require('./store');
const { PostgresSnapshotStore } = require('./pg-store');
const { createInvoice } = require('./invoices');
const { scanWallets, isValidPublicKey } = require('./horizon');
const { reconcileAll } = require('./engine');
const { buildReport, buildCsv, buildHtml } = require('./report');
const { buildPaymentInstructions, quoteXlmPath } = require('./agent');
const { preparePayment, submitSignedPayment } = require('./freighter');
const { toStroops, fromStroops } = require('./money');
const { loadOrCreateSecret, buildIntent, signIntent, tokensMatch } = require('./intent');
const { processCrosschainBurn, normalizeBurnTxHash } = require('./crosschain');
const { prepareBasePayment, processBasePayment } = require('./base-pay');
const { AttestationService } = require('./attestation');
const { seedIfEmpty } = require('./seed');
const { paymentKeys, hasOperationIdentity } = require('./payment-identity');
const { parseMerchantTokens, authenticateRequest, matchToken } = require('./auth');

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

function buyerPayView(invoice) {
  const { verifyUrl } = attestation.viewFor(invoice);
  return {
    memoCode: invoice.memoCode,
    customer: invoice.customer,
    amount: invoice.amount,
    asset: invoice.asset,
    dueDate: invoice.dueDate,
    receivingWallet: invoice.receivingWallet,
    status: invoice.status,
    receivedAmount: invoice.receivedAmount,
    usdcIssuer: invoice.asset.issuer || config.USDC_ISSUER,
    verifyUrl,
  };
}

function invoiceView(invoice) {
  return { ...invoice, ...attestation.viewFor(invoice) };
}

const MAX_BODY_BYTES = 1e6;

const store = new Store(STORE_PATH);
const MERCHANT_TOKENS = parseMerchantTokens(config.MERCHANT_TOKENS);
const DATABASE_URL = process.env.DATABASE_URL || (config.isTest ? '' : config.DATABASE_URL);
let snapshotStore = null;

// Concurrent requests for the same burn in the same scope (tenant or buyer
// invoice) share one in-flight pipeline, so a retried/resumed request cannot
// invoke mint_and_forward a second time while the first is still working.
const crosschainInFlight = new Map();
function processCrosschainBurnOnce(scope, storeArg, opts, runner = processCrosschainBurn) {
  const txId = normalizeBurnTxHash(opts.burnTxHash) || String(opts.burnTxHash);
  const key = `${scope}:${txId}`;
  if (crosschainInFlight.has(key)) return crosschainInFlight.get(key);
  const pending = Promise.resolve()
    .then(() => runner(storeArg, opts))
    .finally(() => crosschainInFlight.delete(key));
  crosschainInFlight.set(key, pending);
  return pending;
}

// Automatic on-chain attestation. In tests, only an explicitly injected
// process.env.SOROBAN_OPERATOR_SECRET enables it (a local .env key cannot
// trigger outbound Soroban calls from the offline test suite).
const ATTESTATION_OPERATOR_SECRET = process.env.SOROBAN_OPERATOR_SECRET
  || (config.isTest ? '' : config.SOROBAN_OPERATOR_SECRET);
const attestation = new AttestationService({
  store,
  contractId: config.SETTLEMENT_CONTRACT_ID,
  rpcUrl: config.SOROBAN_RPC_URL,
  operatorSecret: ATTESTATION_OPERATOR_SECRET,
  logger: console,
});

// Intent signing key for agent auto-pay. Order: process.env (tests),
// .env, auto-generated + appended to .env; ephemeral if not writable.
const INTENT_SECRET = config.INTENT_SECRET || loadOrCreateSecret(path.join(process.cwd(), '.env'));

// Hosted demo (e.g. Render free, ephemeral disk): seed public proof data on
// first boot when DEMO_SEED=1 and the store is empty (including empty Postgres).
function initializeStoreData() {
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

function writeJson(res, status, body) {
  const data = JSON.stringify(body, null, 2);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(data);
}

async function sendJson(res, status, body) {
  try {
    await store.flush();
  } catch (err) {
    console.error(`[storage] snapshot save failed (${err.code || err.name || 'error'})`);
    if (!res.headersSent) writeJson(res, 503, { error: 'persistence unavailable' });
    return;
  }
  writeJson(res, status, body);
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

function serveStatic(res, filePath, extraHeaders = {}) {
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
      ...extraHeaders,
    });
    res.end(data);
  });
}

function cookieHeaders(url) {
  const token = url.searchParams.get('token');
  if (!token || !matchToken(token, MERCHANT_TOKENS)) return {};
  return {
    'Set-Cookie': `sf_merchant=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=604800`,
  };
}

function sendMerchantPageAuthRequired(res, isHtml) {
  if (isHtml) {
    res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!DOCTYPE html><html><body><h1>Merchant authentication required</h1>'
      + '<p>Open this dashboard with a valid token: <code>/?token=YOUR_TOKEN</code> '
      + '(or send Authorization: Bearer YOUR_TOKEN for API calls).</p></body></html>');
    return;
  }
  writeJson(res, 401, { error: 'merchant authentication required' });
}

// ---------------------------------------------------------------------------
// API routes

async function handleApi(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]

  if (req.method === 'GET' && url.pathname === '/api/health') {
    return sendJson(res, 200, { ok: true, horizon: config.HORIZON_URL, network: 'TESTNET' });
  }

  // Buyer routes stay public/private-token-gated; every other API route
  // requires a configured merchant token.
  const isBuyerView = req.method === 'GET'
    && parts[0] === 'api'
    && (parts[1] === 'pay' || parts[1] === 'agent')
    && parts[2] && parts.length === 3;
  const isBuyerPayAction = req.method === 'POST'
    && parts[0] === 'api'
    && parts[1] === 'pay'
    && parts[2]
    && (parts[3] === 'prepare' || parts[3] === 'submit')
    && parts.length === 4;
  const isBuyerBaseAction = req.method === 'POST'
    && parts[0] === 'api'
    && parts[1] === 'pay'
    && parts[2]
    && parts[3] === 'base'
    && (parts[4] === 'prepare' || parts[4] === 'process')
    && parts.length === 5;
  const isBuyerApi = isBuyerView || isBuyerPayAction || isBuyerBaseAction;
  let tenantId = null;
  if (url.pathname !== '/api/health' && !isBuyerApi) {
    const auth = authenticateRequest(req, url, MERCHANT_TOKENS);
    if (!auth) return sendMerchantPageAuthRequired(res, false);
    tenantId = auth.tenantId;
  }

  if (req.method === 'GET' && url.pathname === '/api/invoices') {
    return sendJson(res, 200, { invoices: store.listInvoices(tenantId).map(invoiceView) });
  }

  if (req.method === 'POST' && url.pathname === '/api/invoices') {
    const body = await readBody(req);
    if (!isPlainObject(body)) {
      return sendJson(res, 400, { error: 'request body must be a JSON object', details: ['request body must be a JSON object'] });
    }
    const invoice = createInvoice(store, body, { usdcIssuer: config.USDC_ISSUER, tenantId });
    try {
      await attestation.registerInvoice(invoice);
    } catch (err) {
      console.error(`[attest] register_invoice ${invoice.memoCode}: ${err.message}`);
    }
    const saved = store.getInvoiceByMemo(invoice.memoCode, tenantId) || invoice;
    return sendJson(res, 201, {
      invoice: invoiceView(saved),
      payUrl: `/pay/${invoice.memoCode}`,
      privateToken: invoice.privateToken,
      privatePayUrl: `/pay/${invoice.memoCode}?token=${invoice.privateToken}`,
    });
  }

  if (req.method === 'GET' && parts[0] === 'api' && parts[1] === 'invoices' && parts[2] && parts.length === 3) {
    const invoice = store.getInvoiceByMemo(decodeSegment(parts[2]), tenantId);
    if (!invoice) return sendJson(res, 404, { error: 'invoice not found' });
    return sendJson(res, 200, { invoice: invoiceView(invoice) });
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
    return sendJson(res, 200, buyerPayView(invoice));
  }

  // Freighter pay button: build an unsigned testnet transaction for this
  // invoice (exact memo included) after checking the payer's account funds.
  // Both POST routes require the invoice's private token.
  if (req.method === 'POST' && parts[0] === 'api' && parts[1] === 'pay'
    && parts[2] && (parts[3] === 'prepare' || parts[3] === 'submit') && parts.length === 4) {
    const invoice = store.getInvoiceByMemo(decodeSegment(parts[2]));
    if (!invoice) return sendJson(res, 404, { error: 'invoice not found' });
    if (!invoice.privateToken) {
      return sendJson(res, 403, { error: 'invoice has no private token (legacy or seeded invoice) - create a new invoice to get one' });
    }
    const token = url.searchParams.get('token') || '';
    if (!tokensMatch(token, invoice.privateToken)) {
      return sendJson(res, 403, { error: 'invalid or missing private token' });
    }
    const body = await readBody(req);
    if (!isPlainObject(body)) {
      return sendJson(res, 400, { error: 'request body must be a JSON object', details: ['request body must be a JSON object'] });
    }

    if (parts[3] === 'prepare') {
      const source = typeof body.source === 'string' ? body.source : invoice.asset.code;
      const publicKey = typeof body.publicKey === 'string' ? body.publicKey.trim() : '';
      try {
        const prepared = await preparePayment({
          invoice,
          source,
          publicKey,
          horizonUrl: config.HORIZON_URL,
        });
        return sendJson(res, 200, prepared);
      } catch (err) {
        return sendJson(res, err.statusCode || 500, { error: err.message, code: err.code });
      }
    }

    try {
      const result = await submitSignedPayment({
        invoice,
        xdr: body.xdr,
        horizonUrl: config.HORIZON_URL,
      });
      await scanWallets(store, {
        horizonUrl: config.HORIZON_URL,
        wallets: [invoice.receivingWallet],
        logger: null,
        attestation,
      });
      const updated = store.getInvoiceByMemo(invoice.memoCode) || invoice;
      return sendJson(res, 200, { ...result, invoice: buyerPayView(updated) });
    } catch (err) {
      return sendJson(res, err.statusCode || 502, {
        error: err.message,
        code: err.code,
        ...(err.txHash ? { txHash: err.txHash } : {}),
      });
    }
  }

  // Phase 4: pay a USDC invoice from a Base Sepolia browser wallet through
  // CCTP V2. Both routes require the invoice's private token. `prepare`
  // returns the fee-grossed burn plan + wallet calldata; `process` is
  // idempotent by Base burn hash and resumes an interrupted payment.
  if (req.method === 'POST' && parts[0] === 'api' && parts[1] === 'pay'
    && parts[2] && parts[3] === 'base'
    && (parts[4] === 'prepare' || parts[4] === 'process') && parts.length === 5) {
    const invoice = store.getInvoiceByMemo(decodeSegment(parts[2]));
    if (!invoice) return sendJson(res, 404, { error: 'invoice not found' });
    if (!invoice.privateToken) {
      return sendJson(res, 403, { error: 'invoice has no private token (legacy or seeded invoice) - create a new invoice to get one' });
    }
    const token = url.searchParams.get('token') || '';
    if (!tokensMatch(token, invoice.privateToken)) {
      return sendJson(res, 403, { error: 'invalid or missing private token' });
    }
    const body = await readBody(req);
    if (!isPlainObject(body)) {
      return sendJson(res, 400, { error: 'request body must be a JSON object', details: ['request body must be a JSON object'] });
    }

    if (parts[4] === 'prepare') {
      try {
        const plan = await prepareBasePayment({
          invoice,
          irisUrl: config.CROSSCHAIN_IRIS_URL,
          forwarderContractId: config.CCTP_FORWARDER_CONTRACT_ID,
        });
        return sendJson(res, 200, plan);
      } catch (err) {
        return sendJson(res, err.statusCode || 500, { error: err.message, code: err.code });
      }
    }

    if (!normalizeBurnTxHash(body.burnTxHash)) {
      return sendJson(res, 400, { error: 'burnTxHash must be a 32-byte 0x-prefixed transaction hash' });
    }
    if (!config.CROSSCHAIN_RELAYER_SECRET) {
      return sendJson(res, 503, { error: 'cross-chain relayer not configured (CROSSCHAIN_RELAYER_SECRET)' });
    }
    try {
      const result = await processCrosschainBurnOnce(`invoice:${invoice.memoCode}`, store, {
        invoice,
        burnTxHash: body.burnTxHash,
        irisUrl: config.CROSSCHAIN_IRIS_URL,
        forwarderContractId: config.CCTP_FORWARDER_CONTRACT_ID,
        usdcIssuer: config.USDC_ISSUER,
        rpcUrl: config.SOROBAN_RPC_URL,
        relayerSecret: config.CROSSCHAIN_RELAYER_SECRET,
      }, processBasePayment);
      let updated = store.getInvoiceByMemo(invoice.memoCode) || invoice;
      if (result.status !== 'UNMATCHED') {
        try {
          await attestation.syncInvoice(updated);
          updated = store.getInvoiceByMemo(invoice.memoCode) || updated;
        } catch (err) {
          console.error(`[attest] crosschain ${invoice.memoCode}: ${err.message}`);
        }
      }
      return sendJson(res, result.duplicate ? 200 : 201, {
        ...result,
        invoice: buyerPayView(updated),
      });
    } catch (err) {
      return sendJson(res, err.statusCode || 502, { error: err.message, code: err.code });
    }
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
    return sendJson(res, 200, { wallets: store.listWallets(tenantId) });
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
    store.addWallet(key, tenantId);
    return sendJson(res, 201, { wallets: store.listWallets(tenantId) });
  }

  if (req.method === 'POST' && url.pathname === '/api/scan') {
    const summary = await scanWallets(store, {
      horizonUrl: config.HORIZON_URL,
      wallets: store.listWallets(tenantId),
      attestation,
    });
    try {
      await attestation.processPending();
    } catch (err) {
      console.error(`[attest] retry pass: ${err.message}`);
    }
    return sendJson(res, 200, { summary });
  }

  if (req.method === 'GET' && url.pathname === '/api/unmatched') {
    return sendJson(res, 200, { unmatched: tenantUnmatched(store, tenantId) });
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
      const result = await processCrosschainBurnOnce(`tenant:${tenantId}`, store, {
        burnTxHash: body.burnTxHash,
        irisUrl: config.CROSSCHAIN_IRIS_URL,
        forwarderContractId: config.CCTP_FORWARDER_CONTRACT_ID,
        usdcIssuer: config.USDC_ISSUER,
        rpcUrl: config.SOROBAN_RPC_URL,
        relayerSecret: config.CROSSCHAIN_RELAYER_SECRET,
        tenantId,
      });
      return sendJson(res, result.duplicate ? 200 : 201, result);
    } catch (err) {
      return sendJson(res, err.statusCode || 502, { error: err.message });
    }
  }

  if (req.method === 'GET' && url.pathname === '/api/report.json') {
    // Deterministic recompute scoped to the authenticated tenant.
    return sendJson(res, 200, buildTenantReport(store, tenantId));
  }

  if (req.method === 'GET' && url.pathname === '/api/report.csv') {
    const { invoices } = reconcileTenant(store, tenantId);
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
      const auth = authenticateRequest(req, url, MERCHANT_TOKENS);
      if (!auth) return sendMerchantPageAuthRequired(res, true);
      return serveStatic(res, path.join(PUBLIC_DIR, 'index.html'), cookieHeaders(url));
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
      const auth = authenticateRequest(req, url, MERCHANT_TOKENS);
      if (!auth) return sendMerchantPageAuthRequired(res, true);
      const report = buildTenantReport(store, auth.tenantId);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...cookieHeaders(url) });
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
    return sendJson(res, err.statusCode || 500, { error: err.message, details: err.details });
  }
});

server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

const PORT = Number(config.PORT);
function listen() {
  server.listen(PORT, () => {
    console.log(`SettleFlow Intelligence (testnet scaffold) running at http://localhost:${PORT}`);
    console.log(`  Horizon:  ${config.HORIZON_URL}`);
    console.log(`  Soroban:  ${config.SOROBAN_RPC_URL}${config.SETTLEMENT_CONTRACT_ID ? ` (registry: ${config.SETTLEMENT_CONTRACT_ID})` : ' (no registry configured)'}`);
    console.log(`  Persistence: ${snapshotStore ? 'Postgres snapshot (durable)' : 'local JSON file'}`);
    console.log(`  Auto-attestation: ${attestation.enabled ? 'enabled (operator key configured)' : `disabled (${attestation.disabledReason})`}`);
    console.log(`  Merchant auth: ${MERCHANT_TOKENS.size > 0 ? `${MERCHANT_TOKENS.size} merchant token(s) configured` : 'NOT CONFIGURED - dashboard/API fail closed'}`);
    console.log(`  Watching ${store.listWallets().length} wallet(s). POST /api/scan to poll Horizon.`);
  });
}

let storageReady;
if (DATABASE_URL) {
  storageReady = (async () => {
    snapshotStore = new PostgresSnapshotStore({ connectionString: DATABASE_URL });
    const persisted = await snapshotStore.load();
    if (persisted) store.hydrate(persisted);
    store.attachRemote(snapshotStore);
    initializeStoreData();
    listen();
  })().catch((err) => {
    console.error(`[storage] Postgres initialization failed (${err.code || err.name || 'error'})`);
    if (!config.isTest) process.exit(1);
    throw err;
  });
} else {
  initializeStoreData();
  storageReady = Promise.resolve();
  listen();
}

server.on('close', () => {
  if (snapshotStore) snapshotStore.close().catch(() => {});
});

// Background watcher: poll Horizon for all watched wallets every 60s.
// Matched payments are attested on-chain; pending failures are retried on
// every cycle. Disable in tests.
if (!config.isTest) {
  if (attestation.enabled) {
    attestation.processPending().catch((err) => {
      console.error(`[attest] startup retry: ${err.message}`);
    });
  }
  setInterval(async () => {
    try {
      const summary = await scanWallets(store, {
        horizonUrl: config.HORIZON_URL,
        logger: null,
        attestation,
      });
      await attestation.processPending();
      if (summary.applied || summary.unmatched) {
        console.log(`[watcher] applied=${summary.applied} unmatched=${summary.unmatched} dup=${summary.duplicates}`);
      }
    } catch (err) {
      console.error(`[watcher] ${err.message}`);
    }
  }, 60_000).unref();
}

module.exports = { server, store, storageReady };
