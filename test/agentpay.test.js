'use strict';
const TEST_MERCHANT_TOKEN = 'test-token-a';
// Tests for innovation 2: agent auto-pay (signed payment intents) and the
// private invoice link. Covers server/intent.js (canonical JSON, HMAC signing,
// verification, tamper/expiry rejection), the token-gated buyer view
// (GET /api/pay/:memo) and agent link (GET /api/agent/:memo?token=...),
// privacy of reports, the buyer pay page, and the demo agent script.
// All offline: Horizon quotes are mocked; the HTTP server runs on an
// ephemeral local port with an injected INTENT_SECRET. No network, no secrets.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const intent = require('../server/intent');
const { canonicalJson, buildIntent, signIntent, verifyIntent, tokensMatch, loadOrCreateSecret } = intent;
const { createInvoice } = require('../server/invoices');

const USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const USDC = { code: 'USDC', issuer: USDC_ISSUER };
const WALLET_A = 'GAKDEMUODSWEDDC65BH3EGAEAU6X6V6CGYS36VWOIY6FIQFEB4U5XCQK';
const TEST_SECRET = 'sf-test-intent-secret-0123456789abcdef';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// ---------------------------------------------------------------------------
// A. intent signing core (5)

test('intent: canonicalJson sorts keys recursively and keeps array order', () => {
  assert.equal(canonicalJson({ b: 1, a: { d: [3, 1, 2], c: 'x' } }), '{"a":{"c":"x","d":[3,1,2]},"b":1}');
  assert.equal(canonicalJson({ a: 1, b: 2 }), canonicalJson({ b: 2, a: 1 }));
  assert.notEqual(canonicalJson({ a: 1, b: 2 }), canonicalJson({ a: 2, b: 1 }));
});

test('intent: sign/verify roundtrip, tamper and wrong-secret detection', () => {
  const payment = { op: 'payment', source: 'USDC', destination: WALLET_A, memo: 'SF-AGT001',
    asset: USDC, amount: '10.0', note: 'n' };
  const i = buildIntent(payment);
  const { algorithm, signature } = signIntent(i, TEST_SECRET);
  assert.equal(algorithm, 'hmac-sha256');
  assert.match(signature, /^[0-9a-f]{64}$/);
  assert.equal(verifyIntent(i, signature, TEST_SECRET), true);
  // tampered payload fails
  assert.equal(verifyIntent({ ...i, destAmount: '0.1' }, signature, TEST_SECRET), false);
  // wrong secret fails
  assert.equal(verifyIntent(i, signature, 'other-secret'), false);
  // malformed signatures fail fast
  assert.equal(verifyIntent(i, 'nothex', TEST_SECRET), false);
  assert.equal(verifyIntent(i, null, TEST_SECRET), false);
  assert.equal(verifyIntent(i, 'a'.repeat(64), TEST_SECRET), false);
  // different intents -> different signatures
  const s2 = signIntent(buildIntent({ ...payment, amount: '11.0' }), TEST_SECRET).signature;
  assert.notEqual(s2, signature);
});

test('intent: buildIntent carries instruction fields and a 600s validity window', () => {
  const now = Date.parse('2026-12-23T01:00:00Z');
  const payment = { op: 'pathPaymentStrictReceive', source: 'XLM', destination: WALLET_A, memo: 'SF-AGT002',
    sendAsset: { code: 'XLM' }, sendMax: '4.935', destAsset: USDC, destAmount: '10.0', path: [], note: 'n' };
  const i = buildIntent(payment, { now });
  assert.equal(i.v, 1);
  assert.equal(i.network, 'TESTNET');
  assert.equal(i.op, 'pathPaymentStrictReceive');
  assert.equal(i.memo, 'SF-AGT002');
  assert.equal(i.memoCode, 'SF-AGT002');
  assert.equal(i.sendMax, '4.935');
  assert.deepEqual(i.destAsset, USDC);
  assert.equal(i.destAmount, '10.0');
  assert.deepEqual(i.path, []);
  assert.equal(i.issuedAt, '2026-12-23T01:00:00.000Z');
  assert.equal(i.expiresAt, '2026-12-23T01:10:00.000Z'); // +600s
});

test('intent: tokensMatch is exact and rejects non-strings', () => {
  assert.equal(tokensMatch('abc', 'abc'), true);
  assert.equal(tokensMatch('abc', 'abd'), false);
  assert.equal(tokensMatch('', ''), true);
  assert.equal(tokensMatch(null, 'abc'), false);
  assert.equal(tokensMatch('abc', undefined), false);
});

test('intent: loadOrCreateSecret prefers process.env, then .env, then appends', () => {
  const dir = tmpDir('sf-intent-env-');
  const envPath = path.join(dir, '.env');
  const saved = process.env.INTENT_SECRET;
  try {
    process.env.INTENT_SECRET = 'from-process-env';
    assert.equal(loadOrCreateSecret(envPath), 'from-process-env');
    delete process.env.INTENT_SECRET;
    fs.writeFileSync(envPath, 'INTENT_SECRET=from-file\n');
    assert.equal(loadOrCreateSecret(envPath), 'from-file');
    fs.rmSync(envPath);
    const generated = loadOrCreateSecret(envPath);
    assert.match(generated, /^[0-9a-f]{64}$/);
    assert.ok(fs.readFileSync(envPath, 'utf8').includes(`INTENT_SECRET=${generated}`));
  } finally {
    if (saved === undefined) delete process.env.INTENT_SECRET; else process.env.INTENT_SECRET = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// B. private invoice link + signed intent over HTTP (8)

let server = null;
let serverStore = null;
let serverTmp = null;
let baseUrl = '';
let port = 0;

async function httpReq(pathname, opts = {}) {
  const { method = 'GET', body, headers = {} } = opts;
  const mergedHeaders = { Authorization: `Bearer ${TEST_MERCHANT_TOKEN}`, ...headers };
  const res = await fetch(baseUrl + pathname, { method, body, headers: mergedHeaders });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  return { status: res.status, headers: res.headers, text, json };
}

async function withHorizonMock(handler, fn) {
  const original = global.fetch;
  global.fetch = (url, opts) => (String(url).startsWith(baseUrl) ? original(url, opts) : handler(url, opts));
  try { return await fn(); } finally { global.fetch = original; }
}

async function newInvoice(patch = {}) {
  return createInvoice(serverStore, {
    customer: 'Pay Co', amount: '8.00', asset: 'USDC', dueDate: '2026-12-31', receivingWallet: WALLET_A, ...patch,
  }, { usdcIssuer: USDC_ISSUER });
}

before(async () => {
  serverTmp = tmpDir('sf-agentpay-');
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
  delete process.env.INTENT_SECRET;
});

test('api: invoice creation returns a private token and private link', async () => {
  const r = await httpReq('/api/invoices', {
    method: 'POST', body: JSON.stringify({ customer: 'Private Co', amount: '5.00', asset: 'USDC', dueDate: '2026-12-31', receivingWallet: WALLET_A }),
    headers: { 'Content-Type': 'application/json' },
  });
  assert.equal(r.status, 201);
  assert.match(r.json.privateToken, /^[0-9a-f]{48}$/);
  assert.equal(r.json.privatePayUrl, `/pay/${r.json.invoice.memoCode}?token=${r.json.privateToken}`);
  assert.equal(r.json.payUrl, `/pay/${r.json.invoice.memoCode}`);
  const b = await newInvoice();
  assert.notEqual(b.privateToken, r.json.privateToken); // unique per invoice
});

test('api: /api/pay/:memo hides amount/customer/wallet without the token', async () => {
  const inv = await newInvoice();
  const r = await httpReq(`/api/pay/${inv.memoCode}`);
  assert.equal(r.status, 200);
  assert.equal(r.json.private, true);
  assert.equal(r.json.memoCode, inv.memoCode);
  assert.equal(r.json.status, 'UNPAID');
  assert.equal(r.json.amount, undefined);
  assert.equal(r.json.customer, undefined);
  assert.equal(r.json.receivingWallet, undefined);
  assert.equal(r.json.asset, undefined);
  assert.equal(r.json.dueDate, undefined);
  assert.match(r.json.note, /private/i);
  // wrong token is treated like no token (minimal view)
  const wrong = await httpReq(`/api/pay/${inv.memoCode}?token=deadbeef`);
  assert.equal(wrong.status, 200);
  assert.equal(wrong.json.private, true);
  assert.equal(wrong.json.amount, undefined);
});

test('api: /api/pay/:memo with the private token returns the full buyer view', async () => {
  const inv = await newInvoice({ customer: 'Full View Co' });
  const r = await httpReq(`/api/pay/${inv.memoCode}?token=${inv.privateToken}`);
  assert.equal(r.status, 200);
  assert.equal(r.json.private, undefined);
  assert.equal(r.json.customer, 'Full View Co');
  assert.equal(r.json.amount, '8.0');
  assert.deepEqual(r.json.asset, USDC);
  assert.equal(r.json.receivingWallet, WALLET_A);
  assert.equal(r.json.usdcIssuer, USDC_ISSUER);
  assert.equal(r.json.payments, undefined);
  assert.equal(r.json.id, undefined);
});

test('api: /api/agent/:memo requires the private token (403 otherwise)', async () => {
  const inv = await newInvoice();
  assert.equal((await httpReq(`/api/agent/${inv.memoCode}`)).status, 403);
  assert.equal((await httpReq(`/api/agent/${inv.memoCode}?token=deadbeef`)).status, 403);
  const ok = await httpReq(`/api/agent/${inv.memoCode}?token=${inv.privateToken}`);
  assert.equal(ok.status, 200);
  assert.equal(ok.json.signatureAlgorithm, 'hmac-sha256');
  assert.match(ok.json.signature, /^[0-9a-f]{64}$/);
  assert.equal(verifyIntent(ok.json.intent, ok.json.signature, TEST_SECRET), true);
  assert.equal(ok.json.intent.op, 'payment');
  assert.equal(ok.json.intent.memo, inv.memoCode);
  assert.equal(ok.json.intent.destAmount, '8.0');
  // the endpoint never echoes the private token itself
  assert.equal(JSON.stringify(ok.json).includes(inv.privateToken), false);
});

test('api: /api/agent/:memo signs path intents (verified) for XLM->USDC conversion', async () => {
  const inv = await newInvoice({ amount: '10.00' });
  const r = await withHorizonMock(async () => ({
    ok: true, status: 200,
    json: async () => ({ _embedded: { records: [
      { source_asset_type: 'native', source_amount: '4.7', destination_amount: '10.0', path: [] },
    ] } }),
  }), () => httpReq(`/api/agent/${inv.memoCode}?token=${inv.privateToken}&source=XLM`));
  assert.equal(r.status, 200);
  assert.equal(r.json.intent.op, 'pathPaymentStrictReceive');
  assert.equal(r.json.intent.sendMax, '4.935');
  assert.deepEqual(r.json.intent.sendAsset, { code: 'XLM' });
  assert.equal(r.json.intent.destAmount, '10.0');
  assert.equal(verifyIntent(r.json.intent, r.json.signature, TEST_SECRET), true);
  // tampering with the returned intent breaks verification
  assert.equal(verifyIntent({ ...r.json.intent, sendMax: '0.01' }, r.json.signature, TEST_SECRET), false);
});

test('api: a partial invoice intent quotes only the remainder (still signed)', async () => {
  const inv = await newInvoice({ amount: '9.00' });
  inv.receivedAmount = '5.0';
  inv.status = 'PARTIAL';
  serverStore.save();
  const r = await withHorizonMock(async () => ({
    ok: true, status: 200,
    json: async () => ({ _embedded: { records: [
      { source_asset_type: 'native', source_amount: '1.9', destination_amount: '4.0', path: [] },
    ] } }),
  }), () => httpReq(`/api/agent/${inv.memoCode}?token=${inv.privateToken}&source=XLM`));
  assert.equal(r.status, 200);
  assert.equal(r.json.intent.destAmount, '4.0');
  assert.equal(verifyIntent(r.json.intent, r.json.signature, TEST_SECRET), true);
});

test('api: legacy/seeded invoices without a token are refused by the agent link', async () => {
  const inv = await newInvoice();
  delete inv.privateToken;
  serverStore.save();
  const agent = await httpReq(`/api/agent/${inv.memoCode}?token=whatever`);
  assert.equal(agent.status, 403);
  assert.match(agent.json.error, /no private token/i);
  const pay = await httpReq(`/api/pay/${inv.memoCode}`);
  assert.equal(pay.status, 200);
  assert.equal(pay.json.private, true);
});

test('api: reports never leak the private token', async () => {
  await newInvoice({ customer: 'Report Co' });
  const report = await httpReq('/api/report.json');
  assert.equal(report.status, 200);
  const csv = await (await httpReq('/api/report.csv')).text;
  const html = await (await httpReq('/report.html')).text;
  for (const body of [JSON.stringify(report.json), csv, html]) {
    for (const inv of serverStore.listInvoices()) {
      if (inv.privateToken) assert.ok(!body.includes(inv.privateToken), 'private token leaked in a report');
    }
  }
});

// ---------------------------------------------------------------------------
// C. buyer pay page + demo agent script (3)

test('pay page: private notice, token handling, full view for token holders', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'pay.html'), 'utf8');
  assert.match(html, /id="private-notice"/);
  assert.match(html, /Private invoice/i);
  assert.match(html, /token=…/);
  const m = /<script>([\s\S]*?)<\/script>/.exec(html);
  assert.ok(m);
  assert.doesNotThrow(() => new vm.Script(m[1], { filename: 'pay.html' }));
  assert.match(m[1], /URLSearchParams\(location\.search\)/);
  assert.match(m[1], /inv\.private/);
  assert.match(m[1], /\/api\/pay\//);
  assert.match(m[1], /loadInstructions/); // asset chooser still wired in the full view
});

test('agent script: exists, is valid CommonJS, verifies intents and refuses bad ones', async () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'agent-autopay.js'), 'utf8');
  assert.doesNotThrow(() => new vm.Script(src, { filename: 'agent-autopay.js' }));
  const mod = require('../scripts/agent-autopay');
  assert.equal(typeof mod.fetchIntent, 'function');
  assert.equal(typeof mod.payIntent, 'function');
  assert.match(src, /verifyIntent/);
  assert.match(src, /TESTNET/);
  assert.match(src, /INTENT_SECRET/);

  const inv = await newInvoice({ amount: '6.00' });
  const link = await httpReq(`/api/agent/${inv.memoCode}?token=${inv.privateToken}`);
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => link.json });
  const body = await mod.fetchIntent({ base: baseUrl, memo: inv.memoCode, token: inv.privateToken, source: 'USDC', intentSecret: TEST_SECRET, fetchImpl });
  assert.equal(body.intent.memo, inv.memoCode);

  // tampered intent -> refusal
  const tampered = { ok: true, status: 200, json: async () => ({ ...link.json, intent: { ...link.json.intent, destAmount: '0.01' } }) };
  await assert.rejects(
    () => mod.fetchIntent({ base: baseUrl, memo: inv.memoCode, token: inv.privateToken, source: 'USDC', intentSecret: TEST_SECRET, fetchImpl: async () => tampered }),
    /signature verification FAILED|intent expired|Error/i
  );
  // expired (but correctly signed) intent -> refusal
  const expiredIntent = { ...link.json.intent, issuedAt: '2020-01-01T00:00:00.000Z', expiresAt: '2020-01-01T00:10:00.000Z' };
  const expiredSig = signIntent(expiredIntent, TEST_SECRET).signature;
  const expired = { ok: true, status: 200, json: async () => ({ ...link.json, intent: expiredIntent, signature: expiredSig }) };
  await assert.rejects(
    () => mod.fetchIntent({ base: baseUrl, memo: inv.memoCode, token: inv.privateToken, source: 'USDC', intentSecret: TEST_SECRET, fetchImpl: async () => expired }),
    /intent expired/i
  );
  // HTTP error from the link -> refusal
  const denied = { ok: false, status: 403, json: async () => ({ error: 'invalid or missing private token' }) };
  await assert.rejects(
    () => mod.fetchIntent({ base: baseUrl, memo: inv.memoCode, token: 'bad', source: 'USDC', intentSecret: TEST_SECRET, fetchImpl: async () => denied }),
    /agent link 403/i
  );
});

test('agent script: payIntent refuses unknown ops before touching the network', async () => {
  const mod = require('../scripts/agent-autopay');
  const kp = require('@stellar/stellar-sdk').Keypair.random();
  await assert.rejects(
    () => mod.payIntent({ op: 'bogusOp', destination: WALLET_A, memo: 'SF-XXX234', destAsset: USDC, destAmount: '1.0' },
      { payerSecret: kp.secret(), horizonUrl: 'https://h.example' }),
    /unknown intent op/i
  );
});
