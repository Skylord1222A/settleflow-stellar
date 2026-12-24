'use strict';
const TEST_MERCHANT_TOKEN = 'test-token-a';
// Endpoint audit + regression tests for every HTTP route and static page.
// Offline: the server runs on an ephemeral port with a temp store; outbound
// Horizon/Soroban/Iris fetches are intercepted by withExternalBlock.
// Includes regressions for the buyer pay-page private-token forwarding fix.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const { createInvoice } = require('../server/invoices');

const USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const USDC = { code: 'USDC', issuer: USDC_ISSUER };
const WALLET_A = 'GAKDEMUODSWEDDC65BH3EGAEAU6X6V6CGYS36VWOIY6FIQFEB4U5XCQK';
const WALLET_B = 'GBGZID6BWPKMW2S46JSAJAL5IIF5TFOO5O7EGRLZ33C6U3GTER5RJRZH';
const WALLET_C = 'GBTEHTVE3AVMIGEMFL5QAKGFBURXTIJTG6XLHWMKO3CJ7FX3WXGIPR2E';
const TEST_SECRET = 'sf-endpoint-audit-intent-secret-0123456789';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

let server = null;
let serverStore = null;
let serverTmp = null;
let baseUrl = '';

async function httpReq(pathname, opts = {}) {
  const { method = 'GET', body, headers = {} } = opts;
  const mergedHeaders = { Authorization: `Bearer ${TEST_MERCHANT_TOKEN}`, ...headers };
  const res = await fetch(baseUrl + pathname, { method, body, headers: mergedHeaders });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  return { status: res.status, headers: res.headers, text, json };
}

function jsonReq(pathname, value, method = 'POST') {
  return httpReq(pathname, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(value),
  });
}

// Intercept only outbound (non-test-server) fetches; local client traffic passes.
async function withExternalBlock(handler, fn) {
  const original = global.fetch;
  const calls = [];
  global.fetch = async (url, opts) => {
    if (String(url).startsWith(baseUrl)) return original(url, opts);
    calls.push(String(url));
    if (handler) return handler(url, opts);
    throw new Error(`unexpected external fetch: ${url}`);
  };
  try {
    const result = await fn(calls);
    return { result, calls };
  } finally {
    global.fetch = original;
  }
}

async function newInvoice(patch = {}) {
  return createInvoice(serverStore, {
    customer: 'Endpoint Co',
    amount: '5.00',
    asset: 'USDC',
    dueDate: '2027-01-15',
    receivingWallet: WALLET_A,
    ...patch,
  }, { usdcIssuer: USDC_ISSUER });
}

before(async () => {
  serverTmp = tmpDir('sf-endpoints-');
  process.env.PORT = '0';
  process.env.DATA_DIR = serverTmp;
  process.env.DEMO_SEED = '0';
  process.env.NODE_ENV = 'test';
  process.env.MERCHANT_TOKENS = 'test-token-a=default,test-token-b=tenant-b';
  process.env.WATCH_WALLETS = ',';
  process.env.INTENT_SECRET = TEST_SECRET;
  const mod = require('../server/index');
  server = mod.server;
  serverStore = mod.store;
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://localhost:${server.address().port}`;
});

after(async () => {
  if (server) {
    await new Promise((resolve) => {
      server.close(resolve);
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    });
  }
  if (serverTmp) fs.rmSync(serverTmp, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// static pages / routing

test('static: dashboard, pricing, assets, report, pay page and pay-route validation', async () => {
  const home = await httpReq('/');
  assert.equal(home.status, 200);
  assert.match(home.headers.get('content-type'), /text\/html/);
  assert.match(home.text, /SettleFlow/);

  const index = await httpReq('/index.html');
  assert.equal(index.status, 200);
  assert.equal(index.text, home.text);

  const pricing = await httpReq('/pricing');
  assert.equal(pricing.status, 200);
  assert.match(pricing.headers.get('content-type'), /text\/html/);
  assert.match(pricing.text, /Pricing|pricing/);

  const js = await httpReq('/app.js');
  assert.equal(js.status, 200);
  assert.match(js.headers.get('content-type'), /javascript/);
  assert.match(js.text, /\/api\/invoices/);

  const css = await httpReq('/style.css');
  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-type'), /text\/css/);

  const report = await httpReq('/report.html');
  assert.equal(report.status, 200);
  assert.match(report.headers.get('content-type'), /text\/html/);
  assert.match(report.text, /Settlement Report/);

  const pay = await httpReq('/pay/SF-ABC234');
  assert.equal(pay.status, 200);
  assert.match(pay.headers.get('content-type'), /text\/html/);
  assert.match(pay.text, /Pay invoice/);
  assert.equal((await httpReq('/pay/SF-ABC234?token=abc')).status, 200);

  for (const bad of ['/pay/SF-ABC23', '/pay/XX-ABC234', '/pay/SF-ABC234/extra', '/nope', '/app.js/extra']) {
    const r = await httpReq(bad);
    assert.equal(r.status, 404, bad);
    assert.equal(r.headers.get('content-type'), 'text/plain');
  }
});

test('health: GET returns testnet status; non-GET is 404 JSON', async () => {
  const r = await httpReq('/api/health');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /application\/json/);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.network, 'TESTNET');
  assert.match(r.json.horizon, /^https:\/\//);

  const post = await httpReq('/api/health', { method: 'POST' });
  assert.equal(post.status, 404);
  assert.equal(post.json.error, 'not found');
});

test('routing: unknown API paths and wrong methods return JSON 404', async () => {
  for (const [method, pathname] of [
    ['GET', '/api/nope'],
    ['GET', '/api/scan'],
    ['POST', '/api/report.json'],
    ['POST', '/api/report.csv'],
    ['PUT', '/api/wallets'],
    ['DELETE', '/api/invoices'],
    ['GET', '/api/pay'],
    ['GET', '/api/agent'],
  ]) {
    const r = await httpReq(pathname, { method });
    assert.equal(r.status, 404, `${method} ${pathname}`);
    assert.match(r.headers.get('content-type'), /application\/json/);
    assert.equal(r.json.error, 'not found');
  }
});

// ---------------------------------------------------------------------------
// invoices

test('POST /api/invoices: validation covers malformed bodies, fields, dates and assets', async () => {
  const base = {
    customer: 'Validation Co',
    amount: '12.50',
    asset: 'USDC',
    dueDate: '2028-02-29',
    receivingWallet: WALLET_A,
  };
  const malformed = await httpReq('/api/invoices', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{',
  });
  assert.equal(malformed.status, 400);
  assert.match(malformed.json.error, /invalid JSON/);

  const arrayBody = await jsonReq('/api/invoices', []);
  assert.equal(arrayBody.status, 400);
  assert.match(arrayBody.json.error, /JSON object/);

  const empty = await jsonReq('/api/invoices', {});
  assert.equal(empty.status, 400);
  for (const field of ['customer', 'amount', 'asset', 'receivingWallet', 'dueDate']) {
    assert.match(empty.json.error, new RegExp(field));
  }
  assert.ok(Array.isArray(empty.json.details));
  assert.equal(empty.json.details.length, 5);

  for (const [patch, pattern] of [
    [{ amount: '0' }, /greater than 0/],
    [{ amount: '-1' }, /positive decimal|greater than 0/],
    [{ amount: '0.00000001' }, /positive decimal/],
    [{ amount: 'abc' }, /positive decimal/],
    [{ dueDate: '2027-02-29' }, /dueDate/],
    [{ dueDate: '2028-13-01' }, /dueDate/],
    [{ dueDate: '01-01-2028' }, /dueDate/],
    [{ receivingWallet: 'GABC' }, /receivingWallet/],
    [{ asset: 'EURC' }, /unsupported asset/],
    [{ customer: '   ' }, /customer is required/],
  ]) {
    const r = await jsonReq('/api/invoices', { ...base, ...patch });
    assert.equal(r.status, 400, JSON.stringify(patch));
    assert.match(r.json.error, pattern);
  }
});

test('POST /api/invoices: valid invoice returns normalized fields, links and private token', async () => {
  const r = await jsonReq('/api/invoices', {
    customer: '  Audit Co  ',
    amount: '12.50',
    asset: 'usdc',
    dueDate: '2028-02-29',
    receivingWallet: WALLET_B,
  });
  assert.equal(r.status, 201);
  const inv = r.json.invoice;
  assert.match(inv.memoCode, /^SF-[A-Z2-9]{6}$/);
  assert.equal(inv.customer, 'Audit Co');
  assert.equal(inv.amount, '12.5');
  assert.deepEqual(inv.asset, USDC);
  assert.equal(inv.dueDate, '2028-02-29');
  assert.equal(inv.receivingWallet, WALLET_B);
  assert.equal(inv.status, 'UNPAID');
  assert.equal(inv.receivedAmount, '0.0');
  assert.deepEqual(inv.payments, []);
  assert.match(inv.privateToken, /^[0-9a-f]{48}$/);
  assert.equal(r.json.payUrl, `/pay/${inv.memoCode}`);
  assert.equal(r.json.privatePayUrl, `/pay/${inv.memoCode}?token=${inv.privateToken}`);
  assert.ok(serverStore.listWallets().includes(WALLET_B), 'receiving wallet auto-watched');

  const html = await httpReq('/pay/' + inv.memoCode);
  assert.equal(html.status, 200);
  assert.match(html.text, /Pay invoice/);
});

test('POST /api/invoices: oversized body is rejected with 413', async () => {
  const r = await httpReq('/api/invoices', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ customer: 'x'.repeat(1_000_050) }),
  });
  assert.equal(r.status, 413);
  assert.match(r.json.error, /too large/);
});

test('GET /api/invoices and /api/invoices/:memo: list, detail, case-insensitive lookup, 404s', async () => {
  const inv = await newInvoice({ customer: 'Detail Co', amount: '6.25' });
  const list = await httpReq('/api/invoices');
  assert.equal(list.status, 200);
  assert.ok(Array.isArray(list.json.invoices));
  assert.ok(list.json.invoices.some((i) => i.memoCode === inv.memoCode));

  const upper = await httpReq(`/api/invoices/${inv.memoCode}`);
  assert.equal(upper.status, 200);
  assert.equal(upper.json.invoice.memoCode, inv.memoCode);
  assert.equal(upper.json.invoice.customer, 'Detail Co');
  assert.equal(upper.json.invoice.privateToken, inv.privateToken);

  const lower = await httpReq(`/api/invoices/${inv.memoCode.toLowerCase()}`);
  assert.equal(lower.status, 200);
  assert.equal(lower.json.invoice.memoCode, inv.memoCode);

  assert.equal((await httpReq('/api/invoices/SF-NOPE99')).status, 404);
  assert.equal((await httpReq(`/api/invoices/${inv.memoCode}/extra`)).status, 404);
  assert.equal((await httpReq('/api/invoices/SF-NOPE99/extra')).status, 404);
});

// ---------------------------------------------------------------------------
// buyer pay view + agent link

test('GET /api/pay/:memo: private view hides details; token unlocks full view without internals', async () => {
  const inv = await newInvoice({ customer: 'Private Co', amount: '9.50' });

  const hidden = await httpReq(`/api/pay/${inv.memoCode}`);
  assert.equal(hidden.status, 200);
  assert.equal(hidden.json.private, true);
  assert.equal(hidden.json.memoCode, inv.memoCode);
  assert.equal(hidden.json.status, 'UNPAID');
  for (const key of ['customer', 'amount', 'asset', 'receivingWallet', 'usdcIssuer', 'payments', 'privateToken', 'id', 'dueDate']) {
    assert.equal(hidden.json[key], undefined, key);
  }

  const wrong = await httpReq(`/api/pay/${inv.memoCode}?token=wrong-token`);
  assert.equal(wrong.status, 200);
  assert.equal(wrong.json.private, true);
  assert.equal(wrong.json.amount, undefined);

  const full = await httpReq(`/api/pay/${inv.memoCode}?token=${inv.privateToken}`);
  assert.equal(full.status, 200);
  assert.equal(full.json.private, undefined);
  assert.equal(full.json.customer, 'Private Co');
  assert.equal(full.json.amount, '9.5');
  assert.deepEqual(full.json.asset, USDC);
  assert.equal(full.json.receivingWallet, WALLET_A);
  assert.equal(full.json.usdcIssuer, USDC_ISSUER);
  assert.equal(full.json.dueDate, '2027-01-15');
  assert.equal(full.json.payments, undefined);
  assert.equal(full.json.id, undefined);
  assert.equal(full.json.privateToken, undefined);

  assert.equal((await httpReq('/api/pay/SF-NOPE99')).status, 404);
});

test('GET /api/agent/:memo: unsupported/settled conversions never call Horizon (regression)', async () => {
  const xlmInv = await newInvoice({ asset: 'XLM', customer: 'XLM Co' });
  const xlmWithUsdc = await withExternalBlock(null, () =>
    httpReq(`/api/agent/${xlmInv.memoCode}?token=${xlmInv.privateToken}&source=USDC`));
  assert.equal(xlmWithUsdc.result.status, 400);
  assert.match(xlmWithUsdc.result.json.error, /not supported/);
  assert.equal(xlmWithUsdc.calls.length, 0);

  const settled = await newInvoice({ customer: 'Settled Co', amount: '5.00' });
  settled.receivedAmount = '5.0';
  settled.status = 'PAID';
  serverStore.save();
  const settledXlm = await withExternalBlock(null, () =>
    httpReq(`/api/agent/${settled.memoCode}?token=${settled.privateToken}&source=XLM`));
  assert.equal(settledXlm.result.status, 409);
  assert.match(settledXlm.result.json.error, /already settled/);
  assert.equal(settledXlm.calls.length, 0);

  const usdcInv = await newInvoice({ customer: 'Unsupported Co' });
  const eurc = await withExternalBlock(null, () =>
    httpReq(`/api/agent/${usdcInv.memoCode}?token=${usdcInv.privateToken}&source=EURC`));
  assert.equal(eurc.result.status, 400);
  assert.match(eurc.result.json.error, /not supported/);
  assert.equal(eurc.calls.length, 0);
});

test('GET /api/agent/:memo: supported partial XLM quote calls Horizon once for the remainder', async () => {
  const inv = await newInvoice({ customer: 'Partial Quote Co', amount: '9.00' });
  inv.receivedAmount = '5.0';
  inv.status = 'PARTIAL';
  serverStore.save();
  const seen = [];
  const wrapped = await withExternalBlock(async (url) => {
    seen.push(String(url));
    return {
      ok: true, status: 200,
      json: async () => ({ _embedded: { records: [
        { source_asset_type: 'native', source_amount: '1.9', destination_amount: '4.0', path: [] },
      ] } }),
    };
  }, () => httpReq(`/api/agent/${inv.memoCode}?token=${inv.privateToken}&source=XLM`));
  assert.equal(wrapped.result.status, 200);
  assert.equal(wrapped.calls.length, 1);
  const quoteUrl = new URL(seen[0]);
  assert.equal(quoteUrl.pathname, '/paths/strict-receive');
  assert.equal(quoteUrl.searchParams.get('destination_amount'), '4.0');
  const p = wrapped.result.json.payment;
  assert.equal(p.op, 'pathPaymentStrictReceive');
  assert.equal(p.destAmount, '4.0');
  assert.equal(p.sendMax, '1.995');
  assert.match(wrapped.result.json.signature, /^[0-9a-f]{64}$/);
});

test('GET /api/agent/:memo: Horizon quote failure is a clean 502 and missing token is 403', async () => {
  const inv = await newInvoice({ customer: 'Quote Error Co' });
  assert.equal((await httpReq(`/api/agent/${inv.memoCode}`)).status, 403);
  assert.equal((await httpReq(`/api/agent/${inv.memoCode}?token=bad`)).status, 403);
  const r = await withExternalBlock(async () => ({
    ok: false, status: 503, text: async () => 'horizon unavailable',
  }), () => httpReq(`/api/agent/${inv.memoCode}?token=${inv.privateToken}&source=XLM`));
  assert.equal(r.result.status, 502);
  assert.match(r.result.json.error, /Horizon path quote 503/);
  assert.equal(r.calls.length, 1);
});

// ---------------------------------------------------------------------------
// wallets, scan, unmatched

test('GET/POST /api/wallets: validation, add, duplicate no-op, list', async () => {
  const postBad = await jsonReq('/api/wallets', { wallet: 'not-a-key' });
  assert.equal(postBad.status, 400);
  const empty = await jsonReq('/api/wallets', {});
  assert.equal(empty.status, 400);
  const array = await jsonReq('/api/wallets', []);
  assert.equal(array.status, 400);

  const added = await jsonReq('/api/wallets', { wallet: ` ${WALLET_C} ` });
  assert.equal(added.status, 201);
  assert.ok(added.json.wallets.includes(WALLET_C));
  const countAfterAdd = serverStore.listWallets().filter((w) => w === WALLET_C).length;
  assert.equal(countAfterAdd, 1);

  const dup = await jsonReq('/api/wallets', { wallet: WALLET_C });
  assert.equal(dup.status, 201);
  assert.equal(serverStore.listWallets().filter((w) => w === WALLET_C).length, 1);

  const list = await httpReq('/api/wallets');
  assert.equal(list.status, 200);
  assert.ok(list.json.wallets.includes(WALLET_C));
});

test('POST /api/scan: empty watch list and Horizon error both return a summary, not a crash', async () => {
  const saved = serverStore.listWallets();
  for (const w of saved) serverStore.removeWallet(w);
  try {
    const empty = await httpReq('/api/scan', { method: 'POST' });
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.json.summary, { checked: 0, applied: 0, unmatched: 0, duplicates: 0, errors: [] });

    serverStore.addWallet(WALLET_A);
    const failed = await withExternalBlock(async () => ({
      ok: false, status: 500, text: async () => 'boom',
    }), () => httpReq('/api/scan', { method: 'POST' }));
    assert.equal(failed.result.status, 200);
    assert.equal(failed.result.json.summary.errors.length, 1);
    assert.equal(failed.result.json.summary.errors[0].wallet, WALLET_A);
    assert.match(failed.result.json.summary.errors[0].message, /Horizon 500/);
    assert.equal(failed.calls.length, 1);
  } finally {
    for (const w of serverStore.listWallets()) serverStore.removeWallet(w);
    for (const w of saved) serverStore.addWallet(w);
  }
});

test('GET /api/unmatched: returns only payments marked unmatched', async () => {
  const unmatched = {
    txId: 'tx-endpoint-unmatched-1', from: WALLET_C, to: WALLET_A, amount: '1.0',
    asset: USDC, memo: 'SF-NOPE22', ledgerCreatedAt: '2026-12-23T00:00:00Z',
  };
  const matched = {
    txId: 'tx-endpoint-matched-1', from: WALLET_C, to: WALLET_A, amount: '2.0',
    asset: USDC, memo: 'SF-MATCHED', ledgerCreatedAt: '2026-12-23T00:00:00Z',
  };
  serverStore.addPayment(unmatched);
  serverStore.markUnmatched(unmatched.txId);
  serverStore.addPayment(matched);
  try {
    const r = await httpReq('/api/unmatched');
    assert.equal(r.status, 200);
    assert.ok(r.json.unmatched.some((p) => p.txId === unmatched.txId));
    assert.ok(!r.json.unmatched.some((p) => p.txId === matched.txId));
  } finally {
    serverStore.data.payments = serverStore.data.payments.filter((p) => p.txId !== matched.txId);
    serverStore.clearUnmatched(unmatched.txId);
    serverStore.data.payments = serverStore.data.payments.filter((p) => p.txId !== unmatched.txId);
    serverStore.save();
  }
});

// ---------------------------------------------------------------------------
// reports

test('reports: JSON, CSV and HTML shapes, escaping, privacy and notes', async () => {
  const formula = await newInvoice({ customer: '=1+1', amount: '3.00', asset: 'XLM' });
  const htmlCo = await newInvoice({ customer: '<script>alert(1)</script>', amount: '4.00' });
  const commaCo = await newInvoice({ customer: 'Acme, "North"', amount: '5.00' });

  const j = await httpReq('/api/report.json');
  assert.equal(j.status, 200);
  assert.match(j.headers.get('content-type'), /application\/json/);
  assert.equal(j.json.summary.invoiceCount, serverStore.listInvoices().length);
  assert.equal(typeof j.json.generatedAt, 'string');
  assert.ok(!Number.isNaN(Date.parse(j.json.generatedAt)));
  const totals = j.json.summary.totals;
  assert.equal(totals.UNPAID + totals.PARTIAL + totals.PAID + totals.OVERPAID, j.json.summary.invoiceCount);
  assert.equal(j.json.summary.unmatchedPaymentCount, serverStore.listUnmatchedTxIds().length);
  const formulaRow = j.json.invoices.find((i) => i.memoCode === formula.memoCode);
  assert.equal(formulaRow.asset, 'XLM');
  assert.equal(formulaRow.paymentCount, 0);
  assert.ok(j.json.notes.some((n) => /TESTNET/i.test(n)));
  assert.ok(j.json.notes.some((n) => /rule-based/i.test(n)));
  assert.ok(!JSON.stringify(j.json).includes(formula.privateToken));

  const csvReq = await httpReq('/api/report.csv');
  assert.equal(csvReq.status, 200);
  assert.match(csvReq.headers.get('content-type'), /text\/csv/);
  assert.match(csvReq.headers.get('content-disposition'), /settleflow-report\.csv/);
  const lines = csvReq.text.split('\r\n');
  assert.equal(lines[0], 'memo_code,customer,amount,asset,status,received_amount,payment_count,due_date,receiving_wallet,payment_tx_hashes,resolution_label,original_memo,resolution_note');
  assert.ok(lines.some((l) => l.startsWith(`${formula.memoCode},'=1+1,3.0,XLM,UNPAID,`)));
  assert.ok(lines.some((l) => l.startsWith(`${commaCo.memoCode},"Acme, ""North""",5.0,USDC,UNPAID,`)));
  assert.ok(!csvReq.text.includes(formula.privateToken));

  const h = await httpReq('/report.html');
  assert.equal(h.status, 200);
  assert.match(h.headers.get('content-type'), /text\/html/);
  assert.ok(h.text.includes(formula.memoCode));
  assert.ok(h.text.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(!h.text.includes('<script>alert(1)</script>'));
  assert.ok(!h.text.includes(formula.privateToken));
});

// ---------------------------------------------------------------------------
// cross-chain process endpoint (unconfigured relayer)

test('POST /api/crosschain/process: validates body and hash before relayer configuration', async () => {
  const badJson = await httpReq('/api/crosschain/process', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{',
  });
  assert.equal(badJson.status, 400);
  assert.match(badJson.json.error, /invalid JSON/);

  const arrayBody = await jsonReq('/api/crosschain/process', []);
  assert.equal(arrayBody.status, 400);
  assert.match(arrayBody.json.error, /JSON object/);

  for (const value of [{}, { burnTxHash: '0x1234' }, { burnTxHash: 42 }, { burnTxHash: `0x${'z'.repeat(64)}` }]) {
    const r = await jsonReq('/api/crosschain/process', value);
    assert.equal(r.status, 400, JSON.stringify(value));
    assert.match(r.json.error, /burnTxHash/);
  }

  const valid = await jsonReq('/api/crosschain/process', { burnTxHash: `0x${'a'.repeat(64)}` });
  assert.equal(valid.status, 503);
  assert.match(valid.json.error, /relayer not configured/);

  const upper = await jsonReq('/api/crosschain/process', { burnTxHash: `0X${'B'.repeat(64)}` });
  assert.equal(upper.status, 503);

  for (const method of ['GET', 'PUT', 'DELETE']) {
    const r = await httpReq('/api/crosschain/process', { method });
    assert.equal(r.status, 404, method);
  }
});

// ---------------------------------------------------------------------------
// buyer pay page regression: private token must be forwarded to /api/agent

test('pay page script forwards the private token when requesting XLM instructions (regression)', async () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'pay.html'), 'utf8');
  const m = /<script>([\s\S]*?)<\/script>/.exec(html);
  assert.ok(m);

  const elements = new Map();
  function makeEl(id, extra = {}) {
    const el = {
      id, hidden: false, textContent: '', listeners: {},
      addEventListener(evt, fn) { this.listeners[evt] = fn; },
      querySelector() { return null; },
      ...extra,
    };
    elements.set(id, el);
    return el;
  }
  const memoBox = makeEl('memo-box');
  memoBox.parentElement = { parentElement: { hidden: false } };
  for (const id of [
    'invoice-card', 'memo', 'private-notice', 'pay-details', 'wallet', 'amount', 'asset',
    'issuer', 'due', 'status-line', 'source-heading', 'not-found', 'convert-card',
    'quote-error', 'instr-op', 'instr-sendmax', 'instr-dest', 'instr-path',
    'instr-dest-wallet', 'instr-note',
  ]) makeEl(id);

  const xlmOption = { disabled: false, textContent: '' };
  makeEl('source-select', {
    value: 'XLM',
    querySelector(selector) { return selector.includes('option[value="XLM"]') ? xlmOption : null; },
  });

  const calls = [];
  const invoice = {
    memoCode: 'SF-ABCDEF', customer: 'Pay Page Co', amount: '10.0', asset: USDC,
    dueDate: '2027-01-15', receivingWallet: WALLET_A, status: 'UNPAID',
    receivedAmount: '0.0', usdcIssuer: USDC_ISSUER,
  };
  const fetchMock = async (url) => {
    calls.push(String(url));
    if (String(url).startsWith('/api/pay/')) {
      return { ok: true, status: 200, json: async () => invoice };
    }
    if (String(url).startsWith('/api/agent/')) {
      return {
        ok: true, status: 200,
        json: async () => ({
          payment: {
            op: 'pathPaymentStrictReceive', source: 'XLM', sendMax: '4.935',
            destAmount: '10.0', destAsset: USDC, path: [],
            destination: WALLET_A, note: 'path note',
          },
        }),
      };
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  const context = vm.createContext({
    document: { getElementById: (id) => elements.get(id) || null },
    location: { pathname: '/pay/SF-ABCDEF', search: '?token=priv-token-123' },
    URLSearchParams,
    fetch: fetchMock,
    encodeURIComponent,
    Error,
    console,
  });
  vm.runInContext(m[1], context, { filename: 'pay.html' });

  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  assert.ok(calls.some((u) => u === '/api/pay/SF-ABCDEF?token=priv-token-123'), calls.join(', '));
  assert.equal(elements.get('invoice-card').hidden, false);
  assert.equal(elements.get('amount').textContent, '10.0');
  assert.equal(typeof elements.get('source-select').listeners.change, 'function');

  elements.get('source-select').listeners.change();
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  const agentUrl = calls.find((u) => u.startsWith('/api/agent/'));
  assert.ok(agentUrl, `expected agent request, got ${calls.join(', ')}`);
  assert.match(agentUrl, /^\/api\/agent\/SF-ABCDEF\?source=XLM&token=priv-token-123$/);
  assert.equal(elements.get('convert-card').hidden, false);
  assert.equal(elements.get('instr-op').textContent, 'pathPaymentStrictReceive');
  assert.match(elements.get('instr-sendmax').textContent, /4\.935 XLM/);
  assert.match(elements.get('instr-dest').textContent, /10\.0 USDC/);
  assert.equal(elements.get('instr-path').textContent, 'direct (no intermediaries)');
  assert.equal(elements.get('instr-dest-wallet').textContent, WALLET_A);
  assert.equal(elements.get('instr-note').textContent, 'path note');
});
