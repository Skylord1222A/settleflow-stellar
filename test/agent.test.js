'use strict';
// Tests for the any-asset invoice payment feature (innovation upgrade):
// server/agent.js (instruction builder + Horizon strict-receive quote), the
// agent invoice link GET /api/agent/:memo, and the buyer /pay page chooser.
// All offline: Horizon quote fetches are mocked; the HTTP server runs on an
// ephemeral local port. No network, no secrets.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const agent = require('../server/agent');
const { add5PercentRoundUp, remainingStroops, quoteXlmPath, buildPaymentInstructions } = agent;
const { createInvoice } = require('../server/invoices');

const USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const USDC = { code: 'USDC', issuer: USDC_ISSUER };
const WALLET_A = 'GAKDEMUODSWEDDC65BH3EGAEAU6X6V6CGYS36VWOIY6FIQFEB4U5XCQK';
const HORIZON = 'https://horizon-testnet.stellar.org';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function usdcInvoice(patch = {}) {
  return {
    id: 'inv-agent-1', memoCode: 'SF-AGT001', customer: 'Agent Co', amount: '10.0',
    asset: USDC, dueDate: '2026-12-31', receivingWallet: WALLET_A,
    createdAt: '2026-12-23T00:00:00.000Z', payments: [], receivedAmount: '0.0',
    status: 'UNPAID', ...patch,
  };
}

// ---------------------------------------------------------------------------
// A. pure helpers (7)

test('agent: add5PercentRoundUp rounds UP at stroop precision', () => {
  assert.equal(add5PercentRoundUp('9.4416590'), '9.913742'); // 9.91374195 -> up (trailing zero trimmed)
  assert.equal(add5PercentRoundUp('4.7'), '4.935');
  assert.equal(add5PercentRoundUp('1'), '1.05');
  assert.equal(add5PercentRoundUp('0.1'), '0.105');
  assert.equal(add5PercentRoundUp('0.0000001'), '0.0000002'); // 1.05 stroops -> 2
  assert.equal(add5PercentRoundUp('0'), '0.0');
});

test('agent: remainingStroops is target minus received, negative when overpaid', () => {
  assert.equal(remainingStroops(usdcInvoice()), 100000000n);
  assert.equal(remainingStroops(usdcInvoice({ receivedAmount: '4.0' })), 60000000n);
  assert.equal(remainingStroops(usdcInvoice({ receivedAmount: '10.0000001' })), -1n);
});

test('agent: direct payment instructions for the invoice asset', () => {
  const p = buildPaymentInstructions(usdcInvoice(), 'USDC', null);
  assert.equal(p.op, 'payment');
  assert.equal(p.source, 'USDC');
  assert.equal(p.destination, WALLET_A);
  assert.equal(p.memo, 'SF-AGT001');
  assert.deepEqual(p.asset, USDC);
  assert.equal(p.amount, '10.0');
  assert.ok(!p.sendMax);
});

test('agent: a partially-paid invoice asks only for the remainder', () => {
  const p = buildPaymentInstructions(usdcInvoice({ receivedAmount: '4.0', status: 'PARTIAL' }), 'USDC', null);
  assert.equal(p.amount, '6.0');
});

test('agent: XLM->USDC path instructions carry sendMax (quote x1.05 up), destAmount and path', () => {
  const quote = { sourceAmount: '4.7', destinationAmount: '10.0', path: [] };
  const p = buildPaymentInstructions(usdcInvoice(), 'XLM', quote);
  assert.equal(p.op, 'pathPaymentStrictReceive');
  assert.equal(p.source, 'XLM');
  assert.equal(p.sendMax, '4.935');
  assert.deepEqual(p.sendAsset, { code: 'XLM' });
  assert.deepEqual(p.destAsset, USDC);
  assert.equal(p.destAmount, '10.0');
  assert.equal(p.memo, 'SF-AGT001');
  assert.deepEqual(p.path, []);
  assert.deepEqual(p.quote, { sourceAmount: '4.7', destinationAmount: '10.0' });
  assert.match(p.note, /trustline/i);
});

test('agent: settled invoice, missing quote and unsupported sources throw with status codes', () => {
  assert.throws(() => buildPaymentInstructions(usdcInvoice({ status: 'PAID', receivedAmount: '10.0' }), 'USDC', null),
    (e) => e.statusCode === 409 && /already settled/.test(e.message));
  assert.throws(() => buildPaymentInstructions(usdcInvoice(), 'XLM', null),
    (e) => e.statusCode === 502 && /no conversion path/.test(e.message));
  assert.throws(() => buildPaymentInstructions(usdcInvoice({ asset: { code: 'XLM' } }), 'USDC', null),
    (e) => e.statusCode === 400 && /not supported/.test(e.message));
  assert.throws(() => buildPaymentInstructions(usdcInvoice(), 'EURC', null),
    (e) => e.statusCode === 400 && /not supported/.test(e.message));
  assert.throws(() => buildPaymentInstructions(usdcInvoice(), 42, null),
    (e) => e.statusCode === 400 && /source must be/i.test(e.message));
});

test('agent: quoteXlmPath picks the cheapest native path and builds the right URL', async () => {
  const seen = [];
  const fakeFetch = async (url) => {
    seen.push(String(url));
    return {
      ok: true, status: 200,
      json: async () => ({ _embedded: { records: [
        { source_asset_type: 'native', source_amount: '5.2', destination_amount: '10.0', path: [] },
        { source_asset_type: 'native', source_amount: '4.9', destination_amount: '10.0', path: [{ asset_code: 'FOO', asset_issuer: 'GISSUER' }] },
        { source_asset_type: 'credit_alphanum4', source_asset_code: 'USDC', source_amount: '9.9', destination_amount: '10.0', path: [] },
      ] } }),
    };
  };
  const original = global.fetch;
  global.fetch = fakeFetch;
  try {
    const q = await quoteXlmPath(HORIZON, { destinationAsset: USDC, destinationAmount: '10.0' });
    assert.equal(q.sourceAmount, '4.9');
    assert.deepEqual(q.path, [{ code: 'FOO', issuer: 'GISSUER' }]);
    assert.equal(seen.length, 1);
    const u = new URL(seen[0]);
    assert.equal(u.searchParams.get('source_assets'), 'native');
    assert.equal(u.searchParams.get('destination_asset_type'), 'credit_alphanum4');
    assert.equal(u.searchParams.get('destination_asset_code'), 'USDC');
    assert.equal(u.searchParams.get('destination_asset_issuer'), USDC_ISSUER);
    assert.equal(u.searchParams.get('destination_amount'), '10.0');
  } finally { global.fetch = original; }
});

// ---------------------------------------------------------------------------
// B. agent invoice link over HTTP (7)

let server = null;
let serverStore = null;
let serverTmp = null;
let baseUrl = '';
let port = 0;

async function httpReq(pathname) {
  const res = await fetch(baseUrl + pathname);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  return { status: res.status, headers: res.headers, text, json };
}

// Mock fetch ONLY for outbound Horizon calls; local test-server requests pass through.
async function withHorizonMock(handler, fn) {
  const original = global.fetch;
  global.fetch = (url, opts) => (String(url).startsWith(baseUrl) ? original(url, opts) : handler(url, opts));
  try { return await fn(); } finally { global.fetch = original; }
}

before(async () => {
  serverTmp = tmpDir('sf-agent-');
  process.env.PORT = '0';
  process.env.DATA_DIR = serverTmp;
  process.env.DEMO_SEED = '0';
  process.env.NODE_ENV = 'test';
  process.env.MERCHANT_TOKENS = 'test-token-a=default,test-token-b=tenant-b';
  process.env.WATCH_WALLETS = ',';
  const mod = require('../server/index');
  server = mod.server;
  serverStore = mod.store;
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  port = server.address().port;
  baseUrl = `http://localhost:${port}`;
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

test('api agent: unknown memo is 404 and extra path segments are 404', async () => {
  assert.equal((await httpReq('/api/agent/SF-NOPE99')).status, 404);
  assert.equal((await httpReq('/api/agent/SF-NOPE99/extra?token=test-token-a')).status, 404);
});

test('api agent: default source returns the invoice plus direct payment instructions', async () => {
  const inv = await createInvoice(serverStore, {
    customer: 'Agent Direct Co', amount: '12.50', asset: 'USDC', dueDate: '2026-12-31', receivingWallet: WALLET_A,
  }, { usdcIssuer: USDC_ISSUER });
  const r = await httpReq(`/api/agent/${inv.memoCode}?token=${inv.privateToken}`);
  assert.equal(r.status, 200);
  assert.equal(r.json.network, 'TESTNET');
  assert.equal(r.json.invoice.memoCode, inv.memoCode);
  assert.equal(r.json.invoice.status, 'UNPAID');
  assert.equal(r.json.payment.op, 'payment');
  assert.equal(r.json.payment.amount, '12.5');
  assert.equal(r.json.payment.memo, inv.memoCode);
  assert.equal(r.json.payment.destination, WALLET_A);
  assert.equal(r.json.payment.asset.issuer, USDC_ISSUER);
});

test('api agent: ?source=XLM returns live-quoted pathPaymentStrictReceive instructions', async () => {
  const inv = await createInvoice(serverStore, {
    customer: 'Agent Convert Co', amount: '10.00', asset: 'USDC', dueDate: '2026-12-31', receivingWallet: WALLET_A,
  }, { usdcIssuer: USDC_ISSUER });
  const r = await withHorizonMock(async () => ({
    ok: true, status: 200,
    json: async () => ({ _embedded: { records: [
      { source_asset_type: 'native', source_amount: '4.7', destination_amount: '10.0', path: [] },
    ] } }),
  }), () => httpReq(`/api/agent/${inv.memoCode}?token=${inv.privateToken}&source=XLM`));
  assert.equal(r.status, 200);
  const p = r.json.payment;
  assert.equal(p.op, 'pathPaymentStrictReceive');
  assert.equal(p.source, 'XLM');
  assert.equal(p.sendMax, '4.935');
  assert.equal(p.destAmount, '10.0');
  assert.deepEqual(p.destAsset, { code: 'USDC', issuer: USDC_ISSUER });
  assert.equal(p.memo, inv.memoCode);
  assert.equal(p.destination, WALLET_A);
  assert.deepEqual(p.path, []);
});

test('api agent: ?source=XLM with no available path is a clean 502', async () => {
  const inv = await createInvoice(serverStore, {
    customer: 'Agent NoPath Co', amount: '5.00', asset: 'USDC', dueDate: '2026-12-31', receivingWallet: WALLET_A,
  }, { usdcIssuer: USDC_ISSUER });
  const r = await withHorizonMock(async () => ({ ok: true, status: 200, json: async () => ({ _embedded: { records: [] } }) }),
    () => httpReq(`/api/agent/${inv.memoCode}?token=${inv.privateToken}&source=XLM`));
  assert.equal(r.status, 502);
  assert.match(r.json.error, /no conversion path/i);
});

test('api agent: unsupported source asset is 400; source is case-insensitive', async () => {
  const inv = await createInvoice(serverStore, {
    customer: 'Agent Case Co', amount: '3.00', asset: 'USDC', dueDate: '2026-12-31', receivingWallet: WALLET_A,
  }, { usdcIssuer: USDC_ISSUER });
  assert.equal((await httpReq(`/api/agent/${inv.memoCode}?token=${inv.privateToken}&source=EURC`)).status, 400);
  const r = await httpReq(`/api/agent/${inv.memoCode}?token=${inv.privateToken}&source=usdc`);
  assert.equal(r.status, 200);
  assert.equal(r.json.payment.op, 'payment');
});

test('api agent: a settled invoice returns 409, a partial invoice asks for the remainder', async () => {
  const inv = createInvoice(serverStore, {
    customer: 'Agent Settled Co', amount: '8.00', asset: 'USDC', dueDate: '2026-12-31', receivingWallet: WALLET_A,
  }, { usdcIssuer: USDC_ISSUER });
  // simulate a settled invoice directly in the live server's store
  const live = serverStore.getInvoiceByMemo(inv.memoCode);
  live.receivedAmount = '8.0';
  live.status = 'PAID';
  live.payments = [{ txId: 'tx-agent-settled', from: 'PAYER', amount: '8.0', asset: USDC, memo: inv.memoCode, ledgerCreatedAt: null }];
  serverStore.save();
  const r409 = await httpReq(`/api/agent/${inv.memoCode}?token=${inv.privateToken}`);
  assert.equal(r409.status, 409);
  assert.match(r409.json.error, /already settled/i);

  const part = createInvoice(serverStore, {
    customer: 'Agent Partial Co', amount: '9.00', asset: 'USDC', dueDate: '2026-12-31', receivingWallet: WALLET_A,
  }, { usdcIssuer: USDC_ISSUER });
  part.receivedAmount = '5.0';
  part.status = 'PARTIAL';
  serverStore.save();
  const r = await withHorizonMock(async () => ({
    ok: true, status: 200,
    json: async () => ({ _embedded: { records: [
      { source_asset_type: 'native', source_amount: '1.9', destination_amount: '4.0', path: [] },
    ] } }),
  }), () => httpReq(`/api/agent/${part.memoCode}?token=${part.privateToken}&source=XLM`));
  assert.equal(r.status, 200);
  assert.equal(r.json.payment.destAmount, '4.0'); // remainder, not the full 9.0
  assert.equal(r.json.payment.sendMax, '1.995'); // 1.9 * 1.05
});

test('api agent: an XLM invoice cannot be path-converted from USDC', async () => {
  const inv = await createInvoice(serverStore, {
    customer: 'Agent Xlm Co', amount: '7.00', asset: 'XLM', dueDate: '2026-12-31', receivingWallet: WALLET_A,
  }, { usdcIssuer: USDC_ISSUER });
  assert.equal((await httpReq(`/api/agent/${inv.memoCode}?token=${inv.privateToken}&source=USDC`)).status, 400);
  const r = await httpReq(`/api/agent/${inv.memoCode}?token=${inv.privateToken}`);
  assert.equal(r.status, 200);
  assert.equal(r.json.payment.op, 'payment');
  assert.equal(r.json.payment.asset.code, 'XLM');
});

// ---------------------------------------------------------------------------
// C. buyer pay page (2)

test('pay page: asset chooser with XLM option, agent link, path instructions UI', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'pay.html'), 'utf8');
  assert.match(html, /<select id="source-select"/);
  assert.match(html, /<option value="XLM">XLM \(auto-convert to USDC via testnet SDEX\)<\/option>/);
  assert.match(html, /\/api\/agent\//);
  assert.match(html, /pathPaymentStrictReceive/);
  assert.match(html, /sendMax/);
  assert.match(html, /instr-sendmax/);
  assert.match(html, /\/paths\/strict-receive/);
  assert.match(html, /Include this exact memo text/); // unchanged memo callout
  assert.match(html, /Testnet only/i);
});

test('pay page: inline script stays syntactically valid and quotes via the agent link', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'pay.html'), 'utf8');
  const m = /<script>([\s\S]*?)<\/script>/.exec(html);
  assert.ok(m);
  assert.doesNotThrow(() => new vm.Script(m[1], { filename: 'pay.html' }));
  assert.match(m[1], /\/api\/pay\//); // original limited buyer view still used
  assert.match(m[1], /loadInstructions/);
});
