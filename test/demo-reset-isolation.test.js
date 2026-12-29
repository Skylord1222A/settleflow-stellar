'use strict';
// Adversarial demo reset isolation: a public/default demo reset must restore
// only the default tenant and leave another tenant (including shared-wallet
// records, cursors, payments, resolutions, attestations and reports) unchanged.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sdk = require('@stellar/stellar-sdk');

const TOKEN_DEFAULT = 'reset-default-token';
const TOKEN_B = 'reset-tenant-b-token';
const SHARED_WALLET = 'GB2PEOPZIZZTFATI3ZVRGFN43ENHHTQ7ABJFEIR2EHMYKWOYR4FZBCDR';
const DEFAULT_ONLY_WALLET = 'GBTEHTVE3AVMIGEMFL5QAKGFBURXTIJTG6XLHWMKO3CJ7FX3WXGIPR2E';
const PAYER = 'GCUSYQ7SF2IL7E63EBUK2RAG4G2O4IVMK5WLPOJTPD4ABPVCCSCQ766V';
const CANONICAL_CONTRACT_ID = 'CBKYCYPWWD73MBXB5ZD3UEUKTDV45JSB6SA5UTJUMPW546YWXL6E2HLT';
const SEED_RECORD_PAYMENT_TX = 'e5232f6f3064c51d88f2959b43356a6abb7836936f85d0a8d0c7e2b0d1cd7c9e';

let server = null;
let store = null;
let tmpDir = null;
let baseUrl = '';
let tenantB = null;
let walletUniqueB = '';
let walletExtraB = '';
let walletDefaultCustom = '';
let crosschainHash = '';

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
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-reset-isolation-'));
  process.env.PORT = '0';
  process.env.DATA_DIR = tmpDir;
  process.env.DEMO_SEED = '1';
  process.env.NODE_ENV = 'test';
  process.env.MERCHANT_TOKENS = `${TOKEN_DEFAULT}=default,${TOKEN_B}=tenant-b`;
  process.env.WATCH_WALLETS = ',';
  process.env.INTENT_SECRET = 'sf-reset-isolation-intent-secret-0123456789';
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

function tenantBMarkers(payments) {
  const keys = new Set();
  for (const p of payments) {
    if (p.operationId) keys.add(`op:${p.operationId}`);
    if (p.pagingToken) keys.add(`op:${p.pagingToken}`);
    if (p.txId) keys.add(String(p.txId));
  }
  return store.listUnmatchedMarkers().filter((marker) => keys.has(String(marker)));
}

function rawTenantBSnapshot() {
  const paymentsForB = store.listPayments().filter((p) => store.paymentBelongsToTenant(p, 'tenant-b'));
  const tenantWallets = Object.fromEntries(
    Object.entries(store.data.tenantWallets || {})
      .filter(([, owners]) => Array.isArray(owners) && owners.includes('tenant-b'))
  );
  return {
    invoices: JSON.stringify(store.listInvoices('tenant-b')),
    wallets: JSON.stringify(store.listWallets('tenant-b')),
    tenantWallets: JSON.stringify(tenantWallets),
    payments: JSON.stringify(paymentsForB),
    unmatchedMarkers: JSON.stringify(tenantBMarkers(paymentsForB)),
    resolutions: JSON.stringify(store.listResolutions('tenant-b')),
    audit: JSON.stringify(store.listResolutionAudit('tenant-b')),
    attestation: JSON.stringify(store.getAttestation(tenantB.memoCode)),
    crosschain: JSON.stringify(store.getCrosschain(crosschainHash)),
    cursors: JSON.stringify({
      shared: store.getCursor(SHARED_WALLET),
      unique: store.getCursor(walletUniqueB),
      extra: store.getCursor(walletExtraB),
    }),
  };
}

async function apiTenantBSnapshot() {
  const paths = {
    invoices: '/api/invoices',
    wallets: '/api/wallets',
    unmatched: '/api/unmatched',
    resolutions: '/api/resolutions',
    reportJson: '/api/report.json',
    reportCsv: '/api/report.csv',
    reportHtml: '/report.html',
  };
  const out = {};
  for (const [name, pathname] of Object.entries(paths)) {
    const r = await req(pathname, { token: TOKEN_B });
    assert.equal(r.status, 200, `${name} should succeed`);
    if (name === 'reportJson') {
      assert.ok(r.json && typeof r.json.generatedAt === 'string');
      const { generatedAt, ...stable } = r.json;
      out.reportJson = JSON.stringify(stable);
    } else if (name === 'reportHtml') {
      out.reportHtml = r.text.replace(/Generated [^<]+/, 'Generated <timestamp>');
    } else {
      out[name] = r.text;
    }
  }
  return out;
}

test('adversarial: default demo reset restores default only and leaves tenant-b byte-for-byte unchanged', async () => {
  walletUniqueB = sdk.Keypair.random().publicKey();
  walletExtraB = sdk.Keypair.random().publicKey();
  walletDefaultCustom = sdk.Keypair.random().publicKey();

  // Tenant B: one invoice on the shared wallet (GB2PE is also a default-alert
  // wallet), one invoice on a tenant-B-only wallet, plus an extra watched
  // wallet. All have tenant-B ownership and cursor state.
  tenantB = {
    id: 'inv-tenant-b-shared',
    memoCode: 'SF-BSHR01',
    tenantId: 'tenant-b',
    customer: 'Tenant B Shared',
    amount: '6.0',
    asset: { code: 'XLM' },
    dueDate: '2027-01-31',
    receivingWallet: SHARED_WALLET,
    createdAt: '2026-12-24T00:00:00.000Z',
    payments: [{
      txId: '1'.repeat(64),
      operationId: 'op-b-shared-001',
      from: PAYER,
      amount: '6.0000000',
      asset: { code: 'XLM' },
      memo: 'SF-BSHR01',
      ledgerCreatedAt: '2026-12-24T01:00:00Z',
    }],
    receivedAmount: '6.0',
    status: 'PAID',
  };
  const tenantBUniqueInvoice = {
    id: 'inv-tenant-b-unique',
    memoCode: 'SF-BUNQ02',
    tenantId: 'tenant-b',
    customer: 'Tenant B Unique',
    amount: '4.0',
    asset: { code: 'XLM' },
    dueDate: '2027-01-31',
    receivingWallet: walletUniqueB,
    createdAt: '2026-12-24T00:00:00.000Z',
    payments: [],
    receivedAmount: '0.0',
    status: 'UNPAID',
  };
  store.addInvoice(tenantB);
  store.addInvoice(tenantBUniqueInvoice);
  store.addWallet(SHARED_WALLET, 'tenant-b');
  store.addWallet(walletUniqueB, 'tenant-b');
  store.addWallet(walletExtraB, 'tenant-b');

  const sharedPayment = {
    txId: '1'.repeat(64),
    operationId: 'op-b-shared-001',
    from: PAYER,
    to: SHARED_WALLET,
    amount: '6.0000000',
    asset: { code: 'XLM' },
    memo: 'SF-BSHR01',
    ledgerCreatedAt: '2026-12-24T01:00:00Z',
    pagingToken: '900001',
  };
  const resolvePayment = {
    txId: '2'.repeat(64),
    operationId: 'op-b-resolve-002',
    from: PAYER,
    to: walletUniqueB,
    amount: '4.0000000',
    asset: { code: 'XLM' },
    memo: 'SF-WRONG1',
    ledgerCreatedAt: '2026-12-24T01:01:00Z',
    pagingToken: '900002',
  };
  const openPayment = {
    txId: '3'.repeat(64),
    operationId: 'op-b-open-003',
    from: PAYER,
    to: walletUniqueB,
    amount: '7.0000000',
    asset: { code: 'XLM' },
    memo: 'SF-BAD003',
    ledgerCreatedAt: '2026-12-24T01:02:00Z',
    pagingToken: '900003',
  };
  assert.equal(store.addPayment(sharedPayment), true);
  assert.equal(store.addPayment(resolvePayment), true);
  assert.equal(store.addPayment(openPayment), true);
  store.markUnmatched('op:op-b-resolve-002');
  store.markUnmatched('op:op-b-open-003');

  const resolved = await req('/api/unmatched/op%3Aop-b-resolve-002/resolve', {
    token: TOKEN_B,
    method: 'POST',
    body: {
      invoiceMemoCode: tenantBUniqueInvoice.memoCode,
      note: 'tenant-b resolution must survive default reset',
      idempotencyKey: 'tenant-b-resolve-before-reset',
    },
  });
  assert.equal(resolved.status, 201);
  assert.equal(resolved.json.invoice.status, 'PAID');

  store.setAttestation(tenantB.memoCode, {
    contractId: CANONICAL_CONTRACT_ID,
    network: 'TESTNET',
    status: 'FAILED',
    attempts: 0,
    lastError: 'tenant-b attestation sentinel',
    lastAttemptAt: null,
    registeredAt: null,
    registerTxHash: null,
    payments: {},
  });
  crosschainHash = 'f'.repeat(64);
  store.setCrosschain(crosschainHash, {
    txId: crosschainHash,
    status: 'pending',
    memo: tenantB.memoCode,
    forwardRecipient: SHARED_WALLET,
    payment: {
      txId: crosschainHash,
      to: SHARED_WALLET,
      amount: '1.0',
      asset: { code: 'XLM' },
      memo: tenantB.memoCode,
    },
  });
  store.setCursor(SHARED_WALLET, 'cursor-shared-tenant-b');
  store.setCursor(walletUniqueB, 'cursor-unique-tenant-b');
  store.setCursor(walletExtraB, 'cursor-extra-tenant-b');
  store.save();

  // Default tenant: make dirty demo state that reset must restore, including a
  // stale default-only cursor, a custom default invoice/wallet, default
  // resolution, and default attestation/crosschain records.
  const defaultResolve = await req('/api/unmatched/op%3A27168610199826433/resolve', {
    token: TOKEN_DEFAULT,
    method: 'POST',
    body: {
      invoiceMemoCode: 'SF-NOPE98',
      note: 'default demo state to reset',
      idempotencyKey: 'default-resolve-before-reset',
    },
  });
  assert.equal(defaultResolve.status, 201);
  assert.equal(defaultResolve.json.invoice.status, 'PAID');

  store.addInvoice({
    id: 'inv-default-custom',
    memoCode: 'SF-DCUST1',
    customer: 'Default Custom',
    amount: '2.0',
    asset: { code: 'XLM' },
    dueDate: '2027-01-31',
    receivingWallet: walletDefaultCustom,
    createdAt: '2026-12-24T02:00:00.000Z',
    payments: [],
    receivedAmount: '0.0',
    status: 'UNPAID',
  });
  store.addWallet(walletDefaultCustom, 'default');
  store.setCursor(DEFAULT_ONLY_WALLET, 'stale-default-only-cursor');
  store.setCursor(walletDefaultCustom, 'stale-default-custom-cursor');
  store.setAttestation('SF-DCUST1', {
    contractId: CANONICAL_CONTRACT_ID,
    network: 'TESTNET',
    status: 'FAILED',
    attempts: 0,
    lastError: 'default custom attestation sentinel',
    lastAttemptAt: null,
    registeredAt: null,
    registerTxHash: null,
    payments: {},
  });
  store.setCrosschain('e'.repeat(64), {
    txId: 'e'.repeat(64),
    status: 'pending',
    memo: 'SF-DCUST1',
    forwardRecipient: walletDefaultCustom,
    payment: {
      txId: 'e'.repeat(64),
      to: walletDefaultCustom,
      amount: '1.0',
      asset: { code: 'XLM' },
      memo: 'SF-DCUST1',
    },
  });
  store.save();

  // Sanity: tenant B sees its own two invoices, shared payment, resolution and
  // open unmatched payment; it does not see default demo invoices.
  const bReportBefore = await req('/api/report.json', { token: TOKEN_B });
  assert.equal(bReportBefore.status, 200);
  assert.deepEqual(
    bReportBefore.json.invoices.map((i) => i.memoCode).sort(),
    ['SF-BSHR01', 'SF-BUNQ02']
  );
  assert.equal(bReportBefore.json.invoices.find((i) => i.memoCode === 'SF-BSHR01').status, 'PAID');
  assert.equal(bReportBefore.json.invoices.find((i) => i.memoCode === 'SF-BUNQ02').status, 'PAID');
  const bUnmatchedBefore = await req('/api/unmatched', { token: TOKEN_B });
  assert.equal(bUnmatchedBefore.json.unmatched.length, 1);
  assert.equal(bUnmatchedBefore.json.unmatched[0].operationId, 'op-b-open-003');
  const bResolutionsBefore = await req('/api/resolutions', { token: TOKEN_B });
  assert.equal(bResolutionsBefore.json.resolutions.length, 1);
  assert.equal(bResolutionsBefore.json.resolutions[0].status, 'CONFIRMED');
  assert.equal(bResolutionsBefore.json.audit.length, 1);

  const rawBefore = rawTenantBSnapshot();
  const apiBefore = await apiTenantBSnapshot();

  // A non-default token must not be able to reset the default demo tenant.
  const forbidden = await req('/api/demo/reset', { token: TOKEN_B, method: 'POST' });
  assert.equal(forbidden.status, 403);
  assert.match(forbidden.json.error, /only available to the default demo tenant/);
  assert.equal(store.getInvoiceByMemo('SF-NOPE98', 'default').status, 'PAID');
  assert.ok(store.getInvoiceByMemo('SF-DCUST1', 'default'));
  assert.equal(store.listResolutions('default').length, 1);
  assert.equal(store.getCursor(DEFAULT_ONLY_WALLET), 'stale-default-only-cursor');

  // Default demo reset succeeds and restores only default demo state.
  const reset = await req('/api/demo/reset', { token: TOKEN_DEFAULT, method: 'POST' });
  assert.equal(reset.status, 200);
  assert.deepEqual(reset.json, { reset: true, invoices: 10 });

  // Tenant B raw state and deterministic HTTP/report payloads are unchanged
  // byte-for-byte (only the generated-at report metadata timestamp is stripped).
  const rawAfter = rawTenantBSnapshot();
  const apiAfter = await apiTenantBSnapshot();
  assert.deepEqual(rawAfter, rawBefore, 'tenant-b raw data must be byte-for-byte unchanged');
  assert.deepEqual(apiAfter, apiBefore, 'tenant-b API/reports must be byte-for-byte unchanged');

  assert.equal(store.getCursor(SHARED_WALLET), 'cursor-shared-tenant-b');
  assert.equal(store.getCursor(walletUniqueB), 'cursor-unique-tenant-b');
  assert.equal(store.getCursor(walletExtraB), 'cursor-extra-tenant-b');
  assert.equal(store.getAttestation(tenantB.memoCode).lastError, 'tenant-b attestation sentinel');
  assert.ok(store.getCrosschain(crosschainHash));

  // Default demo state is restored.
  const defaultInvoices = await req('/api/invoices', { token: TOKEN_DEFAULT });
  assert.equal(defaultInvoices.status, 200);
  assert.equal(defaultInvoices.json.invoices.length, 10);
  const defaultMemos = defaultInvoices.json.invoices.map((i) => i.memoCode);
  assert.deepEqual(defaultMemos.sort(), [
    'SF-37YYNJ', 'SF-DMUSDC', 'SF-E3TN9S', 'SF-H7TEXP', 'SF-KTBXNV',
    'SF-NOPE98', 'SF-RMHH7G', 'SF-UGCMXZ', 'SF-VYDS2N', 'SF-ZG3QH9',
  ]);
  const nope98 = defaultInvoices.json.invoices.find((i) => i.memoCode === 'SF-NOPE98');
  assert.equal(nope98.status, 'UNPAID');
  assert.equal(nope98.receivedAmount, '0.0');
  assert.equal(nope98.resolvedManually, undefined);
  const ktbxnv = defaultInvoices.json.invoices.find((i) => i.memoCode === 'SF-KTBXNV');
  assert.equal(ktbxnv.attestation.status, 'REGISTERED');
  assert.equal(
    ktbxnv.verifyUrl,
    `https://stellar.expert/explorer/testnet/tx/${SEED_RECORD_PAYMENT_TX}`
  );
  const buyerKtbxnv = await req('/api/pay/SF-KTBXNV?token=demo-sf-ktbxnv');
  assert.equal(buyerKtbxnv.status, 200);
  assert.equal(
    buyerKtbxnv.json.verifyUrl,
    `https://stellar.expert/explorer/testnet/tx/${SEED_RECORD_PAYMENT_TX}`
  );

  const defaultResolutions = await req('/api/resolutions', { token: TOKEN_DEFAULT });
  assert.deepEqual(defaultResolutions.json.resolutions, []);
  assert.deepEqual(defaultResolutions.json.audit, []);
  const defaultWallets = await req('/api/wallets', { token: TOKEN_DEFAULT });
  assert.deepEqual(defaultWallets.json.wallets, [DEFAULT_ONLY_WALLET, SHARED_WALLET]);
  assert.equal(store.getCursor(DEFAULT_ONLY_WALLET), 'now');
  assert.equal(store.getCursor(walletDefaultCustom), null);
  assert.equal(store.listWallets().includes(walletDefaultCustom), false);
  assert.equal(store.getAttestation('SF-DCUST1'), null);
  assert.equal(store.getCrosschain('e'.repeat(64)), null);

  // The judge demo payment/suggestion still works after reset, with the
  // shared-wallet fail-closed policy hiding only the unrelated mismatched
  // seed payment on the shared wallet.
  const defaultUnmatched = await req('/api/unmatched', { token: TOKEN_DEFAULT });
  assert.equal(defaultUnmatched.json.unmatched.some((p) => p.txId === 'b14f31e306e2e68c5dfea610e7a0ed22ebb8cc18befeb84e17a6c2a7d781eebe'), true);
  const suggestions = await req('/api/unmatched/op%3A27168610199826433/suggestions', { token: TOKEN_DEFAULT });
  assert.equal(suggestions.status, 200);
  assert.equal(suggestions.json.suggestions[0].invoiceMemoCode, 'SF-NOPE98');
  assert.equal(suggestions.json.suggestions[0].score, 135);
  assert.equal(store.listUnmatchedMarkers().length >= 2, true);
});
