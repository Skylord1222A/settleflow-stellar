'use strict';
// Merchant token auth, tenant isolation, Soroban proof artifacts and atomic
// persistence + restart recovery. All offline; HTTP server on ephemeral port.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { Store, DEFAULT_TENANT } = require('../server/store');
const auth = require('../server/auth');

const ROOT = path.join(__dirname, '..');
const WALLET_A = 'GAKDEMUODSWEDDC65BH3EGAEAU6X6V6CGYS36VWOIY6FIQFEB4U5XCQK';
const WALLET_B = 'GBGZID6BWPKMW2S46JSAJAL5IIF5TFOO5O7EGRLZ33C6U3GTER5RJRZH';
const WALLET_C = 'GBTEHTVE3AVMIGEMFL5QAKGFBURXTIJTG6XLHWMKO3CJ7FX3WXGIPR2E';
const TOKEN_A = 'tenant-a-token';
const TOKEN_B = 'tenant-b-token';
const USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const XLM = { code: 'XLM' };

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeInvoice(memoCode = 'SF-REC001', customer = 'Recovery Co') {
  return {
    id: `inv-${memoCode}`,
    memoCode,
    customer,
    amount: '5.0',
    asset: XLM,
    dueDate: '2026-12-31',
    receivingWallet: WALLET_A,
    createdAt: '2026-12-23T00:00:00.000Z',
    payments: [],
    receivedAmount: '0.0',
    status: 'UNPAID',
  };
}

// ---------------------------------------------------------------------------
// A. pure token parsing / extraction

test('auth: parseMerchantTokens parses token=tenant pairs and ignores malformed entries', () => {
  const tokens = auth.parseMerchantTokens(' alpha-token=tenant-a , broken , =no-token, no-tenant= , == ');
  assert.equal(tokens.size, 1);
  assert.equal(tokens.get('alpha-token'), 'tenant-a');
  assert.equal(tokens.get('broken'), undefined);
  assert.equal(auth.matchToken('alpha-token', tokens), 'tenant-a');
  assert.equal(auth.matchToken('wrong', tokens), null);
  assert.equal(auth.parseMerchantTokens('').size, 0);
  assert.equal(auth.parseMerchantTokens(undefined).size, 0);
});

test('auth: tokens may contain = (split on last =) and last duplicate wins', () => {
  const tokens = auth.parseMerchantTokens('a=b=tenant-x,tok=tenant-a,tok=tenant-b');
  assert.equal(tokens.get('a=b'), 'tenant-x');
  assert.equal(tokens.get('tok'), 'tenant-b');
});

test('auth: constantTimeEqual and matchToken reject empty, non-string and wrong length', () => {
  const tokens = auth.parseMerchantTokens('abcdef=one');
  assert.equal(auth.constantTimeEqual('abc', 'abc'), true);
  assert.equal(auth.constantTimeEqual('abc', 'abd'), false);
  assert.equal(auth.constantTimeEqual('abc', 'abcd'), false);
  assert.equal(auth.matchToken('', tokens), null);
  assert.equal(auth.matchToken(null, tokens), null);
  assert.equal(auth.matchToken(123, tokens), null);
  assert.equal(auth.matchToken('abcde', tokens), null);
  assert.equal(auth.matchToken('abcdef', tokens), 'one');
});

test('auth: tokenFromRequest precedence is Bearer, X-Merchant-Token, query, cookie', () => {
  const url = new URL('http://x/api/invoices?token=querytok');
  assert.equal(auth.tokenFromRequest({ headers: {
    authorization: 'Bearer bearertok', 'x-merchant-token': 'headertok', cookie: 'sf_merchant=cookietok',
  } }, url), 'bearertok');
  assert.equal(auth.tokenFromRequest({ headers: { 'x-merchant-token': 'headertok', cookie: 'sf_merchant=cookietok' } }, url), 'headertok');
  assert.equal(auth.tokenFromRequest({ headers: { cookie: 'sf_merchant=cookietok' } }, url), 'querytok');
  assert.equal(auth.tokenFromRequest({ headers: { cookie: 'other=1; sf_merchant=cookietok' } }, new URL('http://x/api/invoices')), 'cookietok');
  assert.equal(auth.tokenFromRequest({ headers: {} }, new URL('http://x/api/invoices')), '');
});

test('auth: authenticateRequest maps a valid token to its tenant and rejects unknown', () => {
  const tokens = auth.parseMerchantTokens(`${TOKEN_A}=default,${TOKEN_B}=tenant-b`);
  const res = auth.authenticateRequest({ headers: { authorization: `Bearer ${TOKEN_B}` } }, new URL('http://x/'), tokens);
  assert.deepEqual(res, { tenantId: 'tenant-b', token: TOKEN_B });
  assert.equal(auth.authenticateRequest({ headers: { authorization: 'Bearer nope' } }, new URL('http://x/'), tokens), null);
  assert.equal(auth.authenticateRequest({ headers: {} }, new URL('http://x/'), tokens), null);
});

// ---------------------------------------------------------------------------
// B. HTTP merchant auth + tenant isolation + buyer routes

let server = null;
let store = null;
let serverTmp = null;
let baseUrl = '';

async function request(pathname, { method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(baseUrl + pathname, { method, body, headers });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  return { status: res.status, headers: res.headers, text, json };
}

const bearer = (token) => ({ Authorization: `Bearer ${token}` });
const jsonBody = (obj) => JSON.stringify(obj);
const invoiceBody = (wallet, patch = {}) => ({
  customer: 'Tenant Co', amount: '5.00', asset: 'XLM',
  dueDate: '2026-12-31', receivingWallet: wallet, ...patch,
});

before(async () => {
  serverTmp = tmpDir('sf-auth-persist-');
  process.env.PORT = '0';
  process.env.DATA_DIR = serverTmp;
  process.env.DEMO_SEED = '0';
  process.env.NODE_ENV = 'test';
  process.env.MERCHANT_TOKENS = `${TOKEN_A}=tenant-a,${TOKEN_B}=tenant-b`;
  process.env.WATCH_WALLETS = ',';
  process.env.INTENT_SECRET = 'test-intent-secret-for-auth-tests';
  const mod = require('../server/index');
  server = mod.server;
  store = mod.store;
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

test('http auth: unauthenticated dashboard, report and merchant API fail closed with 401', async () => {
  for (const p of ['/', '/index.html', '/report.html']) {
    const r = await request(p);
    assert.equal(r.status, 401, p);
    assert.match(r.headers.get('content-type') || '', /text\/html/, p);
  }
  for (const p of ['/api/invoices', '/api/invoices/SF-ABC234', '/api/wallets', '/api/unmatched', '/api/report.json', '/api/report.csv']) {
    const r = await request(p);
    assert.equal(r.status, 401, p);
    assert.match(r.headers.get('content-type') || '', /application\/json/, p);
    assert.equal(r.json.error, 'merchant authentication required');
  }
  for (const [p, method] of [
    ['/api/invoices', 'POST'], ['/api/wallets', 'POST'], ['/api/scan', 'POST'],
    ['/api/crosschain/process', 'POST'],
  ]) {
    const r = await request(p, { method, body: jsonBody({}) });
    assert.equal(r.status, 401, `${method} ${p}`);
  }
  assert.equal((await request('/api/health')).status, 200);
});

test('http auth: public assets, self-hosted Varial SDK + notice and buyer pages stay public', async () => {
  for (const p of [
    '/pricing', '/app.js', '/style.css', '/pay/SF-ABC234',
    '/vendor/varial-sdk-7.0.0.min.js', '/vendor/varial-sdk-7.0.0.NOTICE.md',
  ]) {
    const r = await request(p);
    assert.equal(r.status, 200, p);
  }
  const sdk = await request('/vendor/varial-sdk-7.0.0.min.js');
  assert.match(sdk.headers.get('content-type') || '', /javascript/);
  assert.match(sdk.text, /freighterApi/);
  const notice = await request('/vendor/varial-sdk-7.0.0.NOTICE.md');
  assert.match(notice.text, /Apache|Stellar Development Foundation/);
  assert.match(notice.text, /MIT License/);
});

test('http auth: wrong tokens are rejected across all auth carriers without echoing them', async () => {
  const wrong = 'definitely-wrong-token';
  const cases = [
    ['/api/invoices', { headers: bearer(wrong) }],
    ['/api/invoices', { headers: { 'X-Merchant-Token': wrong } }],
    [`/api/invoices?token=${wrong}`, {}],
    ['/api/invoices', { headers: { Cookie: `sf_merchant=${wrong}` } }],
    [`/?token=${wrong}`, {}],
    [`/report.html?token=${wrong}`, {}],
  ];
  for (const [p, opts] of cases) {
    const r = await request(p, opts);
    assert.equal(r.status, 401, p);
    assert.ok(!r.text.includes(wrong), `token echoed for ${p}`);
  }
});

test('http auth: Bearer, X-Merchant-Token, query and cookie all authenticate', async () => {
  assert.equal((await request('/api/invoices', { headers: bearer(TOKEN_A) })).status, 200);
  assert.equal((await request('/api/invoices', { headers: { 'X-Merchant-Token': TOKEN_A } })).status, 200);
  assert.equal((await request(`/api/invoices?token=${TOKEN_A}`)).status, 200);
  const dash = await request(`/?token=${TOKEN_A}`);
  assert.equal(dash.status, 200);
  const setCookie = dash.headers.get('set-cookie') || '';
  assert.match(setCookie, /^sf_merchant=/);
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Lax/i);
  const cookie = setCookie.split(';')[0];
  assert.equal((await request('/api/invoices', { headers: { Cookie: cookie } })).status, 200);
  assert.equal((await request('/report.html', { headers: { Cookie: cookie } })).status, 200);
});

test('http auth: dashboard without a valid token does not set a cookie', async () => {
  const r = await request('/?token=bad-token');
  assert.equal(r.status, 401);
  assert.equal(r.headers.get('set-cookie'), null);
});

test('tenant isolation: invoices are create/list/get scoped per token tenant', async () => {
  const bodyA = invoiceBody(WALLET_A, { customer: 'Alpha Tenant', tenantId: 'tenant-b' });
  const a = await request('/api/invoices', { method: 'POST', headers: bearer(TOKEN_A), body: jsonBody(bodyA) });
  assert.equal(a.status, 201);
  assert.equal(a.json.invoice.tenantId, 'tenant-a', 'body tenantId must not override token tenant');
  const memoA = a.json.invoice.memoCode;
  const b = await request('/api/invoices', { method: 'POST', headers: bearer(TOKEN_B), body: jsonBody(invoiceBody(WALLET_B, { customer: 'Beta Tenant' })) });
  assert.equal(b.status, 201);
  assert.equal(b.json.invoice.tenantId, 'tenant-b');
  const memoB = b.json.invoice.memoCode;

  const listA = await request('/api/invoices', { headers: bearer(TOKEN_A) });
  assert.ok(listA.json.invoices.some((i) => i.memoCode === memoA));
  assert.ok(!listA.json.invoices.some((i) => i.memoCode === memoB));
  const listB = await request('/api/invoices', { headers: bearer(TOKEN_B) });
  assert.ok(listB.json.invoices.some((i) => i.memoCode === memoB));
  assert.ok(!listB.json.invoices.some((i) => i.memoCode === memoA));

  assert.equal((await request(`/api/invoices/${memoA}`, { headers: bearer(TOKEN_A) })).status, 200);
  assert.equal((await request(`/api/invoices/${memoA}`, { headers: bearer(TOKEN_B) })).status, 404);
  assert.equal((await request(`/api/invoices/${memoB}`, { headers: bearer(TOKEN_A) })).status, 404);
  assert.equal((await request(`/api/invoices/${memoB}`, { headers: bearer(TOKEN_B) })).status, 200);
});

let invoiceA = null;
let invoiceB = null;

test('tenant isolation: wallets are watched and listed only for their owner tenant', async () => {
  const listA = await request('/api/wallets', { headers: bearer(TOKEN_A) });
  assert.ok(listA.json.wallets.includes(WALLET_A));
  assert.ok(!listA.json.wallets.includes(WALLET_B));
  const listB = await request('/api/wallets', { headers: bearer(TOKEN_B) });
  assert.ok(listB.json.wallets.includes(WALLET_B));
  assert.ok(!listB.json.wallets.includes(WALLET_A));

  const addC = await request('/api/wallets', {
    method: 'POST', headers: bearer(TOKEN_A), body: jsonBody({ wallet: WALLET_C }),
  });
  assert.equal(addC.status, 201);
  assert.ok(addC.json.wallets.includes(WALLET_C));
  assert.ok(!addC.json.wallets.includes(WALLET_B));
  const listB2 = await request('/api/wallets', { headers: bearer(TOKEN_B) });
  assert.ok(!listB2.json.wallets.includes(WALLET_C));
});

test('tenant isolation: scan polls only the authenticated tenant wallets', async () => {
  const original = global.fetch;
  const seen = [];
  global.fetch = async (url, opts) => {
    if (String(url).startsWith(baseUrl)) return original(url, opts);
    seen.push(String(url));
    const body = JSON.stringify({ _embedded: { records: [] } });
    return { ok: true, status: 200, json: async () => JSON.parse(body), text: async () => body };
  };
  try {
    const scanA = await request('/api/scan', { method: 'POST', headers: bearer(TOKEN_A) });
    assert.equal(scanA.status, 200);
    assert.ok(seen.length >= 1);
    assert.ok(seen.every((u) => u.includes(WALLET_A) || u.includes(WALLET_C)));
    assert.ok(!seen.some((u) => u.includes(WALLET_B)));

    seen.length = 0;
    const scanB = await request('/api/scan', { method: 'POST', headers: bearer(TOKEN_B) });
    assert.equal(scanB.status, 200);
    assert.ok(seen.length >= 1);
    assert.ok(seen.every((u) => u.includes(WALLET_B)));
    assert.ok(!seen.some((u) => u.includes(WALLET_A) || u.includes(WALLET_C)));
  } finally {
    global.fetch = original;
  }
});

test('tenant isolation: payments, unmatched, reports, CSV and HTML are scoped', async () => {
  const createdA = await request('/api/invoices', {
    method: 'POST', headers: bearer(TOKEN_A), body: jsonBody(invoiceBody(WALLET_A, { customer: 'Alpha Report Co' })),
  });
  invoiceA = createdA.json.invoice;
  const createdB = await request('/api/invoices', {
    method: 'POST', headers: bearer(TOKEN_B), body: jsonBody(invoiceBody(WALLET_B, { customer: 'Beta Report Co' })),
  });
  invoiceB = createdB.json.invoice;

  store.addPayment({
    txId: 'tx-tenant-a-pay', operationId: 'op-tenant-a-pay', from: 'GPAYER',
    to: WALLET_A, amount: '2.0', asset: XLM, memo: invoiceA.memoCode,
    ledgerCreatedAt: '2026-12-23T01:00:00Z',
  });
  store.addPayment({
    txId: 'tx-tenant-b-unmatched', from: 'GPAYER',
    to: WALLET_B, amount: '1.0', asset: XLM, memo: 'SF-NOPE22',
    ledgerCreatedAt: '2026-12-23T01:00:00Z',
  });
  store.markUnmatched('tx-tenant-b-unmatched');

  const repA = await request('/api/report.json', { headers: bearer(TOKEN_A) });
  const repB = await request('/api/report.json', { headers: bearer(TOKEN_B) });
  assert.equal(repA.status, 200);
  assert.equal(repB.status, 200);
  const aInv = repA.json.invoices.find((i) => i.memoCode === invoiceA.memoCode);
  assert.ok(aInv, 'tenant A report own invoice');
  assert.equal(aInv.receivedAmount, '2.0');
  assert.equal(aInv.status, 'PARTIAL');
  assert.ok(!repA.json.invoices.some((i) => i.memoCode === invoiceB.memoCode));
  assert.ok(!repB.json.invoices.some((i) => i.memoCode === invoiceA.memoCode));
  assert.ok(repB.json.invoices.some((i) => i.memoCode === invoiceB.memoCode));

  const unmatchedA = await request('/api/unmatched', { headers: bearer(TOKEN_A) });
  const unmatchedB = await request('/api/unmatched', { headers: bearer(TOKEN_B) });
  assert.ok(!unmatchedA.json.unmatched.some((p) => p.txId === 'tx-tenant-b-unmatched'));
  assert.ok(unmatchedB.json.unmatched.some((p) => p.txId === 'tx-tenant-b-unmatched'));
  assert.ok(repA.json.unmatchedPayments.every((p) => p.txId !== 'tx-tenant-b-unmatched'));
  assert.ok(repB.json.unmatchedPayments.some((p) => p.txId === 'tx-tenant-b-unmatched'));

  const csvA = await request('/api/report.csv', { headers: bearer(TOKEN_A) });
  const csvB = await request('/api/report.csv', { headers: bearer(TOKEN_B) });
  assert.ok(csvA.text.includes(invoiceA.memoCode));
  assert.ok(!csvA.text.includes(invoiceB.memoCode));
  assert.ok(csvB.text.includes(invoiceB.memoCode));
  assert.ok(!csvB.text.includes(invoiceA.memoCode));

  const htmlA = await request('/report.html', { headers: bearer(TOKEN_A) });
  const htmlB = await request('/report.html', { headers: bearer(TOKEN_B) });
  assert.ok(htmlA.text.includes('Alpha Report Co'));
  assert.ok(!htmlA.text.includes('Beta Report Co'));
  assert.ok(htmlB.text.includes('Beta Report Co'));
  assert.ok(!htmlB.text.includes('Alpha Report Co'));
  assert.ok(!htmlB.text.includes('Alpha Report Co'));
});

test('http buyer: private pay and agent routes work without merchant auth', async () => {
  const created = await request('/api/invoices', {
    method: 'POST', headers: bearer(TOKEN_A), body: jsonBody(invoiceBody(WALLET_A, { customer: 'Private Buyer Co' })),
  });
  assert.equal(created.status, 201);
  const memo = created.json.invoice.memoCode;
  const privateToken = created.json.privateToken;
  assert.match(privateToken, /^[0-9a-f]{48}$/);

  const pub = await request(`/api/pay/${memo}`);
  assert.equal(pub.status, 200);
  assert.equal(pub.json.private, true);
  assert.equal(pub.json.customer, undefined);
  assert.equal(pub.json.amount, undefined);

  const priv = await request(`/api/pay/${memo}?token=${privateToken}`);
  assert.equal(priv.status, 200);
  assert.equal(priv.json.customer, 'Private Buyer Co');
  assert.equal(priv.json.amount, '5.0');
  assert.equal(priv.json.private, undefined);

  const agentRes = await request(`/api/agent/${memo}?token=${privateToken}`);
  assert.equal(agentRes.status, 200);
  assert.equal(agentRes.json.invoice.memoCode, memo);
  assert.match(agentRes.json.signature, /^[0-9a-f]{64}$/);
  assert.equal(agentRes.json.payment.destination, WALLET_A);
});

// ---------------------------------------------------------------------------
// C. Soroban proof artifacts: new contract + legacy CDZ3 preserved

test('soroban proof: canonical deployment/proof use the new auth contract and 18/18 checks', () => {
  const deploy = JSON.parse(fs.readFileSync(path.join(ROOT, 'proofs', 'soroban-deploy.json'), 'utf8'));
  const onchain = JSON.parse(fs.readFileSync(path.join(ROOT, 'proofs', 'onchain-registry.json'), 'utf8'));
  const legacyDeploy = JSON.parse(fs.readFileSync(path.join(ROOT, 'proofs', 'soroban-deploy-legacy-cdz3.json'), 'utf8'));
  const legacyOnchain = JSON.parse(fs.readFileSync(path.join(ROOT, 'proofs', 'onchain-registry-legacy-cdz3.json'), 'utf8'));
  const oldId = 'CDZ3QBNDYO62IMO2H5KRNVRBUCKRE5RQUN4NWPUAL3AVI2L7QFDQQUEE';

  assert.match(deploy.contractId, /^C[A-Z2-7]{55}$/);
  assert.notEqual(deploy.contractId, oldId);
  assert.equal(deploy.uploadTxHash.length, 64);
  assert.equal(deploy.deployTxHash.length, 64);
  assert.equal(onchain.contractId, deploy.contractId);
  assert.equal(onchain.allMatch, true);
  assert.ok(onchain.checks.length >= 18);
  assert.ok(onchain.checks.every((c) => c.ok === true));
  const names = onchain.checks.map((c) => c.name);
  for (const name of [
    'merchant', 'payment_operation_count', 'payment_operation_id[0]',
    'duplicate_attestation_rejected', 'unauthorized_operator_rejected',
    'received_unchanged_after_rejections', 'payment_count_unchanged_after_rejections',
  ]) assert.ok(names.includes(name), name);

  assert.equal(legacyDeploy.legacy, true);
  assert.equal(legacyDeploy.contractId, oldId);
  assert.match(legacyDeploy.label, /LEGACY/);
  assert.equal(legacyOnchain.legacy, true);
  assert.equal(legacyOnchain.contractId, oldId);
  assert.match(legacyOnchain.label, /LEGACY/);
  assert.equal(legacyOnchain.checks.length, 11);
  assert.ok(legacyOnchain.checks.every((c) => c.ok === true));
});

test('soroban source: auth, operation identity and duplicate attestation protections are present', () => {
  const src = fs.readFileSync(path.join(ROOT, 'contracts', 'settlement-registry', 'src', 'lib.rs'), 'utf8');
  assert.match(src, /pub fn __constructor\(env: Env, operator: Address\)/);
  assert.match(src, /fn require_operator\(env: &Env, operator: &Address\) -> Result<\(\), Error>/);
  assert.match(src, /Unauthorized = 6/);
  assert.match(src, /require_operator\(&env, &operator\)\?/);
  assert.match(src, /operator\.require_auth\(\)/);
  assert.doesNotMatch(src, /merchant\.require_auth\(\)/);
  assert.doesNotMatch(src, /invoice\.merchant\.require_auth\(\)/);
  assert.match(src, /operation_id/);
  assert.match(src, /payment_operation_ids/);
  assert.match(src, /DuplicatePayment/);
  for (const testName of [
    'attacker_with_own_signature_cannot_call_any_write',
    'register_requires_operator_auth_and_stores_merchant_without_signature',
    'record_payment_and_hash_commits_require_auth',
    'duplicate_operation_attestation_rejected',
    'duplicate_legacy_txid_attestation_rejected',
    'multi_op_single_tx_both_count_and_replay_rejected',
    'legacy_fallback_after_modern_op_same_tx_rejected',
  ]) assert.ok(src.includes(testName), testName);
});

// ---------------------------------------------------------------------------
// D. atomic persistence + restart recovery

test('store: addWallet/save keep defaults and unowned global wallets belong to default tenant', () => {
  const dir = tmpDir('sf-store-tenant-');
  try {
    const s = new Store(path.join(dir, 'store.json'));
    assert.equal(s.tenantOfInvoice(makeInvoice()), DEFAULT_TENANT);
    s.addInvoice({ ...makeInvoice('SF-DEF001'), tenantId: 'tenant-a' });
    assert.equal(s.tenantOfInvoice(s.getInvoiceByMemo('SF-DEF001')), 'tenant-a');
    assert.equal(s.listInvoices('tenant-a').length, 1);
    assert.equal(s.listInvoices(DEFAULT_TENANT).length, 0);
    const legacyPay = { txId: 'tx-legacy', to: WALLET_C, memo: 'SF-NOMATCH' };
    assert.equal(s.paymentBelongsToTenant(legacyPay, DEFAULT_TENANT), true);
    assert.equal(s.paymentBelongsToTenant(legacyPay, 'tenant-a'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('persistence: atomic save writes valid JSON, rotates .bak and leaves no temp files', () => {
  const dir = tmpDir('sf-store-atomic-');
  const file = path.join(dir, 'store.json');
  try {
    const s = new Store(file);
    s.data.invoices.push(makeInvoice('SF-ATOM01', 'First Co'));
    s.save();
    assert.equal(fs.existsSync(`${file}.bak`), false, 'no backup before a previous main exists');
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).invoices.map((i) => i.customer), ['First Co']);

    s.data.invoices = [makeInvoice('SF-ATOM01', 'Second Co')];
    s.save();
    assert.equal(fs.existsSync(`${file}.bak`), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(`${file}.bak`, 'utf8')).invoices.map((i) => i.customer), ['First Co']);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).invoices.map((i) => i.customer), ['Second Co']);

    for (let i = 0; i < 5; i++) {
      s.data.invoices = [makeInvoice('SF-ATOM01', `Version ${i}`)];
      s.save();
    }
    const leftovers = fs.readdirSync(dir).filter((f) => f.includes('.tmp'));
    assert.deepEqual(leftovers, []);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['store.json', 'store.json.bak']);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).invoices.map((i) => i.customer), ['Version 4']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('persistence: restart reloads the latest main state from disk', () => {
  const dir = tmpDir('sf-store-restart-');
  const file = path.join(dir, 'store.json');
  try {
    const s = new Store(file);
    s.data.invoices.push(makeInvoice('SF-REST01', 'Persisted Co'));
    s.data.wallets.push(WALLET_A);
    s.setCursor(WALLET_A, 'cursor-42');
    s.save();
    const s2 = new Store(file);
    assert.equal(s2.getInvoiceByMemo('SF-REST01').customer, 'Persisted Co');
    assert.deepEqual(s2.listWallets(), [WALLET_A]);
    assert.equal(s2.getCursor(WALLET_A), 'cursor-42');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('persistence: corrupt main file recovers from valid .bak and rewrites main atomically', () => {
  const dir = tmpDir('sf-store-recover-');
  const file = path.join(dir, 'store.json');
  try {
    const s = new Store(file);
    s.data.invoices.push(makeInvoice('SF-REC001', 'Good Backup Co'));
    s.save();
    s.data.invoices = [makeInvoice('SF-REC001', 'Latest Co')];
    s.save(); // .bak = Good Backup Co

    fs.writeFileSync(file, '{ this is not valid JSON', 'utf8');
    const recovered = new Store(file);
    assert.equal(recovered.getInvoiceByMemo('SF-REC001').customer, 'Good Backup Co');
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).invoices.map((i) => i.customer), ['Good Backup Co']);

    const restarted = new Store(file);
    assert.equal(restarted.getInvoiceByMemo('SF-REC001').customer, 'Good Backup Co');
    assert.equal(fs.readdirSync(dir).filter((f) => f.includes('.tmp')).length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('persistence: missing main file recovers from valid .bak', () => {
  const dir = tmpDir('sf-store-missing-');
  const file = path.join(dir, 'store.json');
  try {
    const s = new Store(file);
    s.data.invoices.push(makeInvoice('SF-REC002', 'Backup Only Co'));
    s.save();
    s.data.invoices = [makeInvoice('SF-REC002', 'Next Co')];
    s.save();
    fs.unlinkSync(file);
    const recovered = new Store(file);
    assert.equal(recovered.getInvoiceByMemo('SF-REC002').customer, 'Backup Only Co');
    assert.ok(fs.existsSync(file), 'main file restored from backup');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).invoices[0].customer, 'Backup Only Co');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('persistence: corrupt main with no valid backup still throws SyntaxError', () => {
  const dir = tmpDir('sf-store-corrupt-');
  const file = path.join(dir, 'store.json');
  try {
    fs.writeFileSync(file, '{ nope', 'utf8');
    assert.throws(() => new Store(file), SyntaxError);
    fs.writeFileSync(`${file}.bak`, '{ also nope', 'utf8');
    assert.throws(() => new Store(file), SyntaxError);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('store: default tenant helpers keep legacy unscoped callers working', () => {
  const dir = tmpDir('sf-store-legacy-');
  try {
    const s = new Store(path.join(dir, 'store.json'));
    s.addWallet(WALLET_A);
    s.addWallet(WALLET_B, 'tenant-b');
    assert.deepEqual(s.listWallets(), [WALLET_A, WALLET_B]);
    assert.deepEqual(s.listWallets(DEFAULT_TENANT), [WALLET_A]);
    assert.deepEqual(s.listWallets('tenant-b'), [WALLET_B]);
    s.removeWallet(WALLET_B, 'tenant-b');
    assert.deepEqual(s.listWallets(), [WALLET_A]);
    assert.deepEqual(s.listWallets('tenant-b'), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('store: shared wallet ownership resolves only unique invoice memos and fails closed otherwise', () => {
  const dir = tmpDir('sf-store-shared-');
  try {
    const s = new Store(path.join(dir, 'store.json'));
    const invT = { ...makeInvoice('SF-SHAR01'), receivingWallet: WALLET_A, tenantId: 'tenant-x' };
    s.addInvoice(invT);
    s.addWallet(WALLET_A, 'tenant-y');
    assert.equal(s.paymentBelongsToTenant({ to: WALLET_A, memo: 'SF-SHAR01' }, 'tenant-x'), true);
    assert.equal(s.paymentBelongsToTenant({ to: WALLET_A, memo: 'SF-SHAR01' }, 'tenant-y'), false);
    // Unknown, missing and ambiguous memos are hidden from both shared-wallet owners.
    assert.equal(s.paymentBelongsToTenant({ to: WALLET_A }, 'tenant-x'), false);
    assert.equal(s.paymentBelongsToTenant({ to: WALLET_A }, 'tenant-y'), false);
    assert.equal(s.paymentBelongsToTenant({ to: WALLET_A, memo: 'SF-NOPE99' }, 'tenant-x'), false);
    assert.equal(s.paymentBelongsToTenant({ to: WALLET_A, memo: 'SF-NOPE99' }, 'tenant-y'), false);

    s.addInvoice({ ...makeInvoice('SF-AMB001'), receivingWallet: WALLET_A, tenantId: 'tenant-x' });
    s.addInvoice({ ...makeInvoice('SF-AMB001'), receivingWallet: WALLET_A, tenantId: 'tenant-y' });
    assert.equal(s.paymentBelongsToTenant({ to: WALLET_A, memo: 'SF-AMB001' }, 'tenant-x'), false);
    assert.equal(s.paymentBelongsToTenant({ to: WALLET_A, memo: 'SF-AMB001' }, 'tenant-y'), false);

    assert.equal(s.paymentBelongsToTenant({ to: WALLET_B }, DEFAULT_TENANT), true);
    assert.equal(s.paymentBelongsToTenant({ to: WALLET_B }, 'tenant-x'), false);
    assert.equal(s.paymentBelongsToTenant({ to: '' }, DEFAULT_TENANT), false);
    assert.equal(s.paymentBelongsToTenant(null, DEFAULT_TENANT), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('tenant isolation: two merchants sharing a wallet cannot see each other or unknown/ambiguous payments', async () => {
  // Both tenants watch/use the same merchant wallet.
  for (const token of [TOKEN_A, TOKEN_B]) {
    const add = await request('/api/wallets', {
      method: 'POST', headers: bearer(token), body: jsonBody({ wallet: WALLET_C }),
    });
    assert.equal(add.status, 201);
  }
  const createdA = await request('/api/invoices', {
    method: 'POST',
    headers: bearer(TOKEN_A),
    body: jsonBody(invoiceBody(WALLET_C, { customer: 'Shared Alpha Co' })),
  });
  const createdB = await request('/api/invoices', {
    method: 'POST',
    headers: bearer(TOKEN_B),
    body: jsonBody(invoiceBody(WALLET_C, { customer: 'Shared Beta Co' })),
  });
  assert.equal(createdA.status, 201);
  assert.equal(createdB.status, 201);
  const sharedA = createdA.json.invoice;
  const sharedB = createdB.json.invoice;

  // Duplicate/ambiguous memo exists for both tenants on the shared wallet.
  const ambiguousA = {
    ...makeInvoice('SF-AMB234', 'Ambiguous Alpha Co'),
    receivingWallet: WALLET_C, tenantId: 'tenant-a',
  };
  const ambiguousB = {
    ...makeInvoice('SF-AMB234', 'Ambiguous Beta Co'),
    receivingWallet: WALLET_C, tenantId: 'tenant-b',
  };
  store.addInvoice(ambiguousA);
  store.addInvoice(ambiguousB);

  const addPayment = (txId, patch = {}) => store.addPayment({
    txId, from: 'GSHAREDPAYER', to: WALLET_C, amount: '2.0', asset: XLM,
    ledgerCreatedAt: '2026-12-23T02:00:00Z', ...patch,
  });
  addPayment('tx-shared-own-a', { memo: sharedA.memoCode });
  addPayment('tx-shared-own-b', { memo: sharedB.memoCode });
  for (const [txId, memo] of [
    ['tx-shared-unknown', 'SF-NOPE99'],
    ['tx-shared-missing', ''],
    ['tx-shared-ambiguous', 'SF-AMB234'],
  ]) {
    addPayment(txId, { memo });
    store.markUnmatched(txId);
  }

  const repA = await request('/api/report.json', { headers: bearer(TOKEN_A) });
  const repB = await request('/api/report.json', { headers: bearer(TOKEN_B) });
  assert.equal(repA.status, 200);
  assert.equal(repB.status, 200);

  const aInvoice = repA.json.invoices.find((i) => i.memoCode === sharedA.memoCode);
  const bInvoice = repB.json.invoices.find((i) => i.memoCode === sharedB.memoCode);
  assert.equal(aInvoice.receivedAmount, '2.0');
  assert.equal(aInvoice.status, 'PARTIAL');
  assert.equal(bInvoice.receivedAmount, '2.0');
  assert.equal(bInvoice.status, 'PARTIAL');
  assert.ok(!repA.json.invoices.some((i) => i.memoCode === sharedB.memoCode));
  assert.ok(!repB.json.invoices.some((i) => i.memoCode === sharedA.memoCode));
  const ambA = repA.json.invoices.find((i) => i.memoCode === 'SF-AMB234');
  const ambB = repB.json.invoices.find((i) => i.memoCode === 'SF-AMB234');
  assert.equal(ambA.customer, 'Ambiguous Alpha Co');
  assert.equal(ambB.customer, 'Ambiguous Beta Co');
  assert.equal(ambA.receivedAmount, '0.0');
  assert.equal(ambB.receivedAmount, '0.0');

  const hiddenTxIds = ['tx-shared-unknown', 'tx-shared-missing', 'tx-shared-ambiguous'];
  for (const txId of hiddenTxIds) {
    assert.ok(!repA.json.unmatchedPayments.some((p) => p.txId === txId), `A leaked ${txId}`);
    assert.ok(!repB.json.unmatchedPayments.some((p) => p.txId === txId), `B leaked ${txId}`);
  }
  assert.ok(!repA.json.unmatchedPayments.some((p) => p.txId === 'tx-shared-own-b'));
  assert.ok(!repB.json.unmatchedPayments.some((p) => p.txId === 'tx-shared-own-a'));
  assert.ok(!repA.json.invoices.some((i) => (i.payments || []).some((p) => p.txId === 'tx-shared-own-b')));
  assert.ok(!repB.json.invoices.some((i) => (i.payments || []).some((p) => p.txId === 'tx-shared-own-a')));

  const unmatchedA = await request('/api/unmatched', { headers: bearer(TOKEN_A) });
  const unmatchedB = await request('/api/unmatched', { headers: bearer(TOKEN_B) });
  for (const txId of hiddenTxIds) {
    assert.ok(!unmatchedA.json.unmatched.some((p) => p.txId === txId), `A unmatched leaked ${txId}`);
    assert.ok(!unmatchedB.json.unmatched.some((p) => p.txId === txId), `B unmatched leaked ${txId}`);
  }

  const csvA = await request('/api/report.csv', { headers: bearer(TOKEN_A) });
  const csvB = await request('/api/report.csv', { headers: bearer(TOKEN_B) });
  assert.ok(csvA.text.includes('tx-shared-own-a'));
  assert.ok(!csvA.text.includes('tx-shared-own-b'));
  assert.ok(csvB.text.includes('tx-shared-own-b'));
  assert.ok(!csvB.text.includes('tx-shared-own-a'));
  for (const txId of hiddenTxIds) {
    assert.ok(!csvA.text.includes(txId), `A CSV leaked ${txId}`);
    assert.ok(!csvB.text.includes(txId), `B CSV leaked ${txId}`);
  }
  const htmlA = await request('/report.html', { headers: bearer(TOKEN_A) });
  const htmlB = await request('/report.html', { headers: bearer(TOKEN_B) });
  assert.ok(htmlA.text.includes('Shared Alpha Co'));
  assert.ok(!htmlA.text.includes('Shared Beta Co'));
  assert.ok(htmlB.text.includes('Shared Beta Co'));
  assert.ok(!htmlB.text.includes('Shared Alpha Co'));
});
