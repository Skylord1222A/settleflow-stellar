'use strict';
// Resolve unmatched payment HTTP integration: merchant auth on every endpoint,
// tenant/shared-wallet isolation, idempotent simultaneous confirmations,
// undo locking rules, buyer/report/CSV agreement and resettable judge demo.
// Offline: ephemeral server, temp store, no outbound network.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TOKEN_DEFAULT = 'token-default';
const TOKEN_A = 'token-a';
const TOKEN_B = 'token-b';
const REAL_DEMO_TX = 'b14f31e306e2e68c5dfea610e7a0ed22ebb8cc18befeb84e17a6c2a7d781eebe';
const DEMO_KEY = 'op:27168610199826433';
const WALLET_A = 'GAKDEMUODSWEDDC65BH3EGAEAU6X6V6CGYS36VWOIY6FIQFEB4U5XCQK';
const PAYER = 'GCUSYQ7SF2IL7E63EBUK2RAG4G2O4IVMK5WLPOJTPD4ABPVCCSCQ766V';

let server = null;
let store = null;
let tmpDir = null;
let baseUrl = '';

async function req(pathname, { token, method = 'GET', body } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(baseUrl + pathname, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  return { status: res.status, text, json, headers: res.headers };
}

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-resolve-api-'));
  process.env.PORT = '0';
  process.env.DATA_DIR = tmpDir;
  process.env.DEMO_SEED = '1';
  process.env.NODE_ENV = 'test';
  process.env.MERCHANT_TOKENS = `${TOKEN_DEFAULT}=default,${TOKEN_A}=tenant-a,${TOKEN_B}=tenant-b`;
  process.env.WATCH_WALLETS = ',';
  process.env.INTENT_SECRET = 'sf-resolve-api-intent-secret-0123456789';
  delete process.env.SOROBAN_OPERATOR_SECRET;
  const mod = require('../server/index');
  server = mod.server;
  store = mod.store;
  await mod.storageReady;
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
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('auth: every suggestion, resolve, undo, resolutions and demo endpoint requires merchant auth', async () => {
  for (const [pathname, method, body] of [
    ['/api/unmatched', 'GET', undefined],
    [`/api/unmatched/${encodeURIComponent(DEMO_KEY)}/suggestions`, 'GET', undefined],
    [`/api/unmatched/${encodeURIComponent(DEMO_KEY)}/resolve`, 'POST', { invoiceMemoCode: 'SF-NOPE98', idempotencyKey: 'x' }],
    ['/api/resolutions', 'GET', undefined],
    ['/api/resolutions/does-not-exist/undo', 'POST', { idempotencyKey: 'x' }],
    ['/api/demo/status', 'GET', undefined],
    ['/api/demo/reset', 'POST', undefined],
  ]) {
    const r = await req(pathname, { method, body });
    assert.equal(r.status, 401, `${method} ${pathname}`);
    assert.match(r.json.error, /merchant authentication required/);
  }
});

test('judge demo: seeded wrong-memo payment appears and suggests SF-NOPE98 first', async () => {
  const status = await req('/api/demo/status', { token: TOKEN_DEFAULT });
  assert.equal(status.status, 200);
  assert.equal(status.json.demo, true);

  const unmatched = await req('/api/unmatched', { token: TOKEN_DEFAULT });
  assert.equal(unmatched.status, 200);
  assert.equal(unmatched.json.unmatched.length, 2);
  const payment = unmatched.json.unmatched.find((p) => p.txId === REAL_DEMO_TX);
  assert.ok(payment, 'seeded wrong-memo payment should be visible to the default merchant');
  assert.match(payment.seededCopyLabel, /Seeded copy of the real Step 2 wrong-memo testnet transaction/);

  const suggestions = await req(`/api/unmatched/${encodeURIComponent(DEMO_KEY)}/suggestions`, { token: TOKEN_DEFAULT });
  assert.equal(suggestions.status, 200);
  assert.equal(suggestions.json.payment.key, DEMO_KEY);
  assert.equal(suggestions.json.payment.memo, 'SF-NOPE99');
  assert.equal(suggestions.json.ambiguous, false);
  assert.equal(suggestions.json.warning, null);
  assert.equal(suggestions.json.suggestions[0].invoiceMemoCode, 'SF-NOPE98');
  assert.equal(suggestions.json.suggestions[0].score, 135);
  assert.equal(suggestions.json.suggestions[0].projectedStatus, 'PAID');
  assert.ok(suggestions.json.suggestions[0].reasons.length > 0);
  assert.ok(suggestions.json.suggestions.length <= 3);

  // Another tenant cannot see the default tenant's unmatched payment or suggestions.
  const otherUnmatched = await req('/api/unmatched', { token: TOKEN_B });
  assert.equal(otherUnmatched.status, 200);
  assert.deepEqual(otherUnmatched.json.unmatched, []);
  const otherSuggestions = await req(`/api/unmatched/${encodeURIComponent(DEMO_KEY)}/suggestions`, { token: TOKEN_B });
  assert.equal(otherSuggestions.status, 404);
  const otherResolve = await req(`/api/unmatched/${encodeURIComponent(DEMO_KEY)}/resolve`, {
    token: TOKEN_B,
    method: 'POST',
    body: { invoiceMemoCode: 'SF-NOPE98', idempotencyKey: 'cross-tenant-resolve' },
  });
  assert.equal(otherResolve.status, 404);
});

test('confirm: simultaneous double-clicks credit exactly once; buyer/report/CSV agree; undo is tenant-scoped', async () => {
  const note = 'Client paid with a typo; API note <b>safe</b>';
  const body = {
    invoiceMemoCode: 'SF-NOPE98',
    note,
    idempotencyKey: 'api-double-click-1',
  };
  const [first, second] = await Promise.all([
    req(`/api/unmatched/${encodeURIComponent(DEMO_KEY)}/resolve`, { token: TOKEN_DEFAULT, method: 'POST', body }),
    req(`/api/unmatched/${encodeURIComponent(DEMO_KEY)}/resolve`, { token: TOKEN_DEFAULT, method: 'POST', body }),
  ]);
  const statuses = [first.status, second.status].sort();
  assert.deepEqual(statuses, [200, 201]);
  assert.equal(first.json.resolution.id, second.json.resolution.id);
  assert.equal(first.json.idempotentReplay !== second.json.idempotentReplay, true);
  assert.equal(first.json.resolution.status, 'CONFIRMED');
  const resolutionId = first.json.resolution.id;
  const success = first.status === 201 ? first : second;
  assert.equal(success.json.resolution.originalMemo, 'SF-NOPE99');
  assert.equal(success.json.resolution.note, note);
  assert.equal(success.json.resolution.txId, REAL_DEMO_TX);
  assert.equal(success.json.resolution.attestation.status, 'NOT_QUEUED');
  assert.equal(success.json.resolution.canUndo, true);
  assert.equal(success.json.invoice.status, 'PAID');
  assert.equal(success.json.invoice.receivedAmount, '7.0');

  const invoices = await req('/api/invoices', { token: TOKEN_DEFAULT });
  const inv = invoices.json.invoices.find((i) => i.memoCode === 'SF-NOPE98');
  assert.equal(inv.status, 'PAID');
  assert.equal(inv.receivedAmount, '7.0');
  assert.equal(inv.resolvedManually, true);
  assert.equal(inv.resolutionLabel, 'resolved manually');
  assert.equal(inv.manualResolutions.length, 1);
  assert.equal(inv.manualResolutions[0].note, note);
  assert.equal(inv.manualResolutions[0].originalMemo, 'SF-NOPE99');
  assert.equal(inv.payments.length, 1, 'simultaneous confirms must not double-credit');
  assert.equal(inv.payments[0].memo, 'SF-NOPE99');
  assert.equal(inv.payments[0].resolvedManually, true);

  const resolutions = await req('/api/resolutions', { token: TOKEN_DEFAULT });
  assert.equal(resolutions.json.resolutions.length, 1);
  assert.equal(resolutions.json.audit.length, 1);
  assert.equal(resolutions.json.audit[0].action, 'confirmed');

  // Unmatched list no longer exposes the resolved payment.
  const unmatched = await req('/api/unmatched', { token: TOKEN_DEFAULT });
  assert.equal(unmatched.json.unmatched.some((p) => p.txId === REAL_DEMO_TX), false);

  // Buyer view agrees on status/amount and never leaks the merchant note or original memo.
  const buyer = await req('/api/pay/SF-NOPE98?token=demo-sf-nope98');
  assert.equal(buyer.status, 200);
  assert.equal(buyer.json.status, 'PAID');
  assert.equal(buyer.json.receivedAmount, '7.0');
  assert.ok(!buyer.text.includes(note));
  assert.ok(!buyer.text.includes('SF-NOPE99'));

  // Report JSON, CSV and HTML agree and label manual resolution.
  const report = await req('/api/report.json', { token: TOKEN_DEFAULT });
  assert.equal(report.status, 200);
  const row = report.json.invoices.find((i) => i.memoCode === 'SF-NOPE98');
  assert.equal(row.status, 'PAID');
  assert.equal(row.receivedAmount, '7.0');
  assert.equal(row.resolvedManually, true);
  assert.equal(row.resolutionLabel, 'resolved manually');
  assert.equal(row.manualResolutions[0].originalMemo, 'SF-NOPE99');
  assert.equal(row.manualResolutions[0].note, note);
  assert.equal(row.manualResolutions[0].txId, REAL_DEMO_TX);
  assert.equal(report.json.summary.totals.PAID >= 1, true);
  assert.equal(report.json.summary.unmatchedPaymentCount, 1);

  const csv = await req('/api/report.csv', { token: TOKEN_DEFAULT });
  assert.equal(csv.status, 200);
  const lines = csv.text.split('\r\n');
  assert.equal(lines[0], 'memo_code,customer,amount,asset,status,received_amount,payment_count,due_date,receiving_wallet,payment_tx_hashes,resolution_label,original_memo,resolution_note');
  const line = lines.find((l) => l.startsWith('SF-NOPE98,'));
  assert.ok(line);
  assert.ok(line.includes(',PAID,7.0,1,'));
  assert.ok(line.includes(`,${REAL_DEMO_TX},resolved manually,SF-NOPE99,`));
  assert.ok(line.includes(note));

  const html = await req('/report.html', { token: TOKEN_DEFAULT });
  assert.equal(html.status, 200);
  assert.ok(html.text.includes('resolved manually'));
  assert.ok(html.text.includes('SF-NOPE99'));
  assert.ok(html.text.includes(REAL_DEMO_TX));
  assert.ok(html.text.includes('&lt;b&gt;safe&lt;/b&gt;'));
  assert.ok(!html.text.includes('<b>safe</b>'));

  // Another tenant cannot undo or even see the resolution.
  const otherUndo = await req(`/api/resolutions/${encodeURIComponent(resolutionId)}/undo`, {
    token: TOKEN_B,
    method: 'POST',
    body: { idempotencyKey: 'cross-tenant-undo' },
  });
  assert.equal(otherUndo.status, 404);
  const otherResolutions = await req('/api/resolutions', { token: TOKEN_B });
  assert.deepEqual(otherResolutions.json.resolutions, []);
  assert.deepEqual(otherResolutions.json.audit, []);

  // Merchant undo before attestation restores unpaid state and keeps audit history.
  const undo = await req(`/api/resolutions/${encodeURIComponent(resolutionId)}/undo`, {
    token: TOKEN_DEFAULT,
    method: 'POST',
    body: { idempotencyKey: 'api-undo-1' },
  });
  assert.equal(undo.status, 200);
  assert.equal(undo.json.resolution.status, 'REVERSED');
  assert.equal(undo.json.invoice.status, 'UNPAID');
  assert.equal(undo.json.invoice.receivedAmount, '0.0');
  const afterUndo = await req('/api/resolutions', { token: TOKEN_DEFAULT });
  assert.equal(afterUndo.json.resolutions.length, 1, 'reversed record is retained');
  assert.deepEqual(afterUndo.json.audit.map((a) => a.action), ['confirmed', 'reversed']);
  const buyerAfter = await req('/api/pay/SF-NOPE98?token=demo-sf-nope98');
  assert.equal(buyerAfter.json.status, 'UNPAID');
  assert.equal(buyerAfter.json.receivedAmount, '0.0');
  const unmatchedAgain = await req('/api/unmatched', { token: TOKEN_DEFAULT });
  assert.equal(unmatchedAgain.json.unmatched.some((p) => p.txId === REAL_DEMO_TX), true);
});

test('shared wallet: two merchants on the same wallet cannot resolve unknown-memo or each other\'s payments', async () => {
  store.addInvoice({
    id: 'inv-shared-a', memoCode: 'SF-SHARA1', tenantId: 'tenant-a', customer: 'Shared A',
    amount: '4.0', asset: { code: 'XLM' }, dueDate: '2027-01-15', receivingWallet: WALLET_A,
    createdAt: '2026-12-24T00:00:00.000Z', payments: [], receivedAmount: '0.0', status: 'UNPAID',
  });
  store.addInvoice({
    id: 'inv-shared-b', memoCode: 'SF-SHARB1', tenantId: 'tenant-b', customer: 'Shared B',
    amount: '4.0', asset: { code: 'XLM' }, dueDate: '2027-01-15', receivingWallet: WALLET_A,
    createdAt: '2026-12-24T00:00:00.000Z', payments: [], receivedAmount: '0.0', status: 'UNPAID',
  });
  const unknown = {
    txId: 'a'.repeat(64), operationId: 'shared-unknown', from: PAYER, to: WALLET_A,
    amount: '4.0', asset: { code: 'XLM' }, memo: 'SF-UNKNOWN', ledgerCreatedAt: '2026-12-24T01:00:00Z',
  };
  const forA = {
    txId: 'b'.repeat(64), operationId: 'shared-for-a', from: PAYER, to: WALLET_A,
    amount: '4.0', asset: { code: 'XLM' }, memo: 'SF-SHARA1', ledgerCreatedAt: '2026-12-24T01:00:00Z',
  };
  store.addPayment(unknown);
  store.markUnmatched('op:shared-unknown');
  store.addPayment(forA);
  store.markUnmatched('op:shared-for-a');
  store.save();

  for (const token of [TOKEN_A, TOKEN_B]) {
    const unmatched = await req('/api/unmatched', { token });
    assert.equal(unmatched.status, 200);
    assert.equal(unmatched.json.unmatched.some((p) => p.operationId === 'shared-unknown'), false);
    const sug = await req('/api/unmatched/op%3Ashared-unknown/suggestions', { token });
    assert.equal(sug.status, 404);
    const resolve = await req('/api/unmatched/op%3Ashared-unknown/resolve', {
      token, method: 'POST', body: { invoiceMemoCode: 'SF-SHARA1', idempotencyKey: `u-${token}` },
    });
    assert.equal(resolve.status, 404);
  }
  const unmatchedA = await req('/api/unmatched', { token: TOKEN_A });
  assert.equal(unmatchedA.json.unmatched.some((p) => p.operationId === 'shared-for-a'), true);
  for (const token of [TOKEN_A, TOKEN_B]) {
    const cross = await req('/api/unmatched/op%3Ashared-for-a/resolve', {
      token,
      method: 'POST',
      body: { invoiceMemoCode: token === TOKEN_A ? 'SF-SHARB1' : 'SF-SHARA1', idempotencyKey: `cross-${token}` },
    });
    assert.equal(cross.status, token === TOKEN_A ? 404 : 404);
  }
  const unmatchedB = await req('/api/unmatched', { token: TOKEN_B });
  assert.equal(unmatchedB.json.unmatched.some((p) => p.operationId === 'shared-for-a'), false);
});

test('verification: reset demo restores the seeded unmatched state for the next judge', async () => {
  const reset = await req('/api/demo/reset', { token: TOKEN_DEFAULT, method: 'POST' });
  assert.equal(reset.status, 200);
  assert.equal(reset.json.reset, true);
  assert.equal(reset.json.invoices, 10);

  const resolutions = await req('/api/resolutions', { token: TOKEN_DEFAULT });
  assert.deepEqual(resolutions.json.resolutions, []);
  assert.deepEqual(resolutions.json.audit, []);
  const invoices = await req('/api/invoices', { token: TOKEN_DEFAULT });
  const inv = invoices.json.invoices.find((i) => i.memoCode === 'SF-NOPE98');
  assert.equal(inv.status, 'UNPAID');
  assert.equal(inv.receivedAmount, '0.0');
  assert.equal(inv.resolvedManually, undefined);
  const unmatched = await req('/api/unmatched', { token: TOKEN_DEFAULT });
  assert.equal(unmatched.json.unmatched.length, 2);
  assert.equal(unmatched.json.unmatched.some((p) => p.txId === REAL_DEMO_TX), true);
  const suggestions = await req(`/api/unmatched/${encodeURIComponent(DEMO_KEY)}/suggestions`, { token: TOKEN_DEFAULT });
  assert.equal(suggestions.status, 200);
  assert.equal(suggestions.json.suggestions[0].invoiceMemoCode, 'SF-NOPE98');
  assert.equal(suggestions.json.suggestions[0].projectedStatus, 'PAID');
});
