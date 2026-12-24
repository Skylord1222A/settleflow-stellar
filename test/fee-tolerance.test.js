'use strict';
// Task 7: optional per-invoice fee tolerance (off by default).

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const { reconcile, computeStatus } = require('../server/engine');
const { createInvoice } = require('../server/invoices');
const { Store } = require('../server/store');
const { buildReport, buildHtml, buildCsv } = require('../server/report');
const { createViews } = require('../server/views');
const { canonicalReportRecord, invoiceHash, reportHash } = require('../scripts/lib/attest');
const { buildPaymentInstructions } = require('../server/agent');
const { basePaymentTarget } = require('../server/base-pay');

const MERCHANT = 'GBTEHTVE3AVMIGEMFL5QAKGFBURXTIJTG6XLHWMKO3CJ7FX3WXGIPR2E';
const USDC_ISSUER = 'GBBD47IF6LWK7K7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const USDC = { code: 'USDC', issuer: USDC_ISSUER };
const XLM = { code: 'XLM' };

function makeInvoice(patch = {}) {
  return {
    id: 'fee-1',
    memoCode: 'SF-ABC234',
    customer: 'Fee Tolerance Co',
    amount: '10.0',
    asset: USDC,
    dueDate: '2027-01-15',
    receivingWallet: MERCHANT,
    payments: [],
    receivedAmount: '0.0',
    status: 'UNPAID',
    ...patch,
  };
}

function makePayment(amount, txId = 'tx-1', patch = {}) {
  return {
    txId,
    from: 'GPAYER',
    to: MERCHANT,
    amount,
    asset: USDC,
    memo: 'SF-ABC234',
    ledgerCreatedAt: '2026-12-24T00:00:00.000Z',
    ...patch,
  };
}

test('fee tolerance: off by default keeps a shortfall PARTIAL and shows the shortfall', () => {
  const inv = reconcile([makeInvoice()], [makePayment('9.99')]).invoices[0];
  assert.equal(inv.status, 'PARTIAL');
  assert.equal(inv.contractStatus, 'PARTIAL');
  assert.equal(inv.toleranceApplied, false);
  assert.equal(inv.feeTolerance, '0.0');
  assert.equal(inv.shortfallAmount, '0.01');
});

test('fee tolerance: a shortfall at or under the tolerance settles PAID while contract status stays PARTIAL', () => {
  const boundary = reconcile(
    [makeInvoice({ feeTolerance: '0.01' })],
    [makePayment('9.99')]
  ).invoices[0];
  assert.equal(boundary.status, 'PAID');
  assert.equal(boundary.contractStatus, 'PARTIAL');
  assert.equal(boundary.toleranceApplied, true);
  assert.equal(boundary.feeTolerance, '0.01');
  assert.equal(boundary.shortfallAmount, '0.01');
  assert.equal(boundary.receivedAmount, '9.99');

  const under = reconcile(
    [makeInvoice({ feeTolerance: '0.01' })],
    [makePayment('9.995')]
  ).invoices[0];
  assert.equal(under.status, 'PAID');
  assert.equal(under.toleranceApplied, true);
  assert.equal(under.shortfallAmount, '0.005');
});

test('fee tolerance: one stroop past the tolerance stays PARTIAL', () => {
  const inv = reconcile(
    [makeInvoice({ feeTolerance: '0.01' })],
    [makePayment('9.9899999')]
  ).invoices[0];
  assert.equal(inv.status, 'PARTIAL');
  assert.equal(inv.contractStatus, 'PARTIAL');
  assert.equal(inv.toleranceApplied, false);
  assert.equal(inv.shortfallAmount, '0.0100001');
});

test('fee tolerance: partial payments accumulate before tolerance is applied', () => {
  const inv = reconcile(
    [makeInvoice({ feeTolerance: '0.01' })],
    [makePayment('5.0', 'tx-a'), makePayment('4.99', 'tx-b')]
  ).invoices[0];
  assert.equal(inv.payments.length, 2);
  assert.equal(inv.status, 'PAID');
  assert.equal(inv.toleranceApplied, true);
  assert.equal(inv.shortfallAmount, '0.01');
  assert.equal(inv.contractStatus, 'PARTIAL');
});

test('fee tolerance: exact and overpaid invoices are unchanged and never tolerance-flagged', () => {
  const exact = reconcile(
    [makeInvoice({ feeTolerance: '0.01' })],
    [makePayment('10.0')]
  ).invoices[0];
  assert.equal(exact.status, 'PAID');
  assert.equal(exact.toleranceApplied, false);
  assert.equal(exact.contractStatus, 'PAID');
  assert.equal(exact.shortfallAmount, '0.0');

  const over = reconcile(
    [makeInvoice({ feeTolerance: '0.01' })],
    [makePayment('10.01')]
  ).invoices[0];
  assert.equal(over.status, 'OVERPAID');
  assert.equal(over.toleranceApplied, false);
  assert.equal(over.contractStatus, 'OVERPAID');
  assert.equal(over.shortfallAmount, '0.0');
});

test('fee tolerance: zero received stays UNPAID and invalid stored tolerance is ignored', () => {
  const unpaid = reconcile([makeInvoice({ amount: '1.0', feeTolerance: '0.5' })], []).invoices[0];
  assert.equal(unpaid.status, 'UNPAID');
  assert.equal(unpaid.toleranceApplied, false);
  assert.equal(unpaid.shortfallAmount, '1.0');

  const forged = reconcile(
    [makeInvoice({ amount: '1.0', feeTolerance: '1.0' })],
    [makePayment('0.5')]
  ).invoices[0];
  assert.equal(forged.status, 'PARTIAL');
  assert.equal(forged.toleranceApplied, false);
  assert.equal(forged.feeTolerance, '0.0');
});

test('fee tolerance: computeStatus optional tolerance boundary and XLM invoices', () => {
  const target = 100000000n;
  const tol = 1000000n; // 0.01
  assert.equal(computeStatus('10.0', target - tol, tol), 'PAID');
  assert.equal(computeStatus('10.0', target - tol - 1n, tol), 'PARTIAL');
  assert.equal(computeStatus('10.0', 0n, tol), 'UNPAID');
  assert.equal(computeStatus('10.0', target, tol), 'PAID');

  const xlm = reconcile(
    [makeInvoice({ asset: XLM, amount: '5.0', feeTolerance: '0.005' })],
    [makePayment('4.995', 'tx-xlm', { asset: XLM })]
  ).invoices[0];
  assert.equal(xlm.status, 'PAID');
  assert.equal(xlm.toleranceApplied, true);
  assert.equal(xlm.contractStatus, 'PARTIAL');
});

test('fee tolerance: invoice creation validation and defaults', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-fee-create-'));
  try {
    const store = new Store(path.join(tmp, 'store.json'));
    const base = {
      customer: 'Fee Co', amount: '10.00', asset: 'USDC',
      dueDate: '2027-01-15', receivingWallet: MERCHANT,
    };
    const off = createInvoice(store, base, { usdcIssuer: USDC_ISSUER });
    assert.equal(off.feeTolerance, '0.0');
    assert.equal(off.shortfallAmount, '10.0');
    assert.equal(off.toleranceApplied, false);
    assert.equal(off.contractStatus, 'UNPAID');
    assert.equal(off.status, 'UNPAID');

    const tol = createInvoice(store, { ...base, feeTolerance: '0.01' }, { usdcIssuer: USDC_ISSUER });
    assert.equal(tol.feeTolerance, '0.01');
    const zero = createInvoice(store, { ...base, feeTolerance: '0' }, { usdcIssuer: USDC_ISSUER });
    assert.equal(zero.feeTolerance, '0.0');

    for (const bad of ['-0.01', 'abc', '0.00000001', '10', '10.0', '11']) {
      assert.throws(
        () => createInvoice(store, { ...base, feeTolerance: bad }, { usdcIssuer: USDC_ISSUER }),
        (err) => err.statusCode === 400 && /feeTolerance/.test(err.message),
        `expected feeTolerance rejection for ${bad}`
      );
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('fee tolerance: on-chain canonical report status remains strict Partial', () => {
  const inv = makeInvoice({
    feeTolerance: '0.01',
    status: 'PAID',
    receivedAmount: '9.99',
    toleranceApplied: true,
    contractStatus: 'PARTIAL',
    payments: [makePayment('9.99', 'tx-tol')],
  });
  const reportRecord = canonicalReportRecord(inv);
  assert.equal(reportRecord.status, 'Partial');
  assert.equal(reportRecord.received_stroops, '99900000');
  assert.equal(reportRecord.amount_stroops, '100000000');
  assert.equal(reportHash(inv), reportHash({ ...inv, feeTolerance: '0.0', status: 'PARTIAL', toleranceApplied: false }));
  assert.equal(invoiceHash(inv), invoiceHash({ ...inv, feeTolerance: '0.0' }));
});

test('fee tolerance: settled-with-tolerance invoices cannot be paid again', () => {
  const inv = {
    ...makeInvoice({ feeTolerance: '0.01' }),
    status: 'PAID',
    receivedAmount: '9.99',
    toleranceApplied: true,
    contractStatus: 'PARTIAL',
  };
  assert.throws(
    () => buildPaymentInstructions(inv, 'USDC', null),
    (err) => err.statusCode === 409 && /already settled/i.test(err.message)
  );
  assert.throws(
    () => basePaymentTarget(inv),
    (err) => err.code === 'ALREADY_SETTLED' && err.statusCode === 409
  );
});

test('fee tolerance: report JSON/HTML show shortfall and both statuses; CSV header stays stable', () => {
  const out = reconcile([makeInvoice({ feeTolerance: '0.01' })], [makePayment('9.99')]);
  const report = buildReport(out.invoices, []);
  const row = report.invoices[0];
  assert.equal(row.status, 'PAID');
  assert.equal(row.contractStatus, 'PARTIAL');
  assert.equal(row.toleranceApplied, true);
  assert.equal(row.feeTolerance, '0.01');
  assert.equal(row.shortfallAmount, '0.01');
  assert.ok(report.notes.some((n) => /Fee tolerance is off-chain only/i.test(n)));

  const html = buildHtml(report);
  assert.match(html, /class="badge paid">PAID/);
  assert.match(html, /shortfall 0\.01 USDC within 0\.01 fee tolerance; on-chain contract status: PARTIAL/);

  const partial = reconcile([makeInvoice()], [makePayment('9.99')]);
  const partialHtml = buildHtml(buildReport(partial.invoices, []));
  assert.match(partialHtml, /shortfall 0\.01 USDC/);

  const csv = buildCsv(out.invoices);
  assert.ok(csv.startsWith('memo_code,customer,amount,asset,status,received_amount,payment_count,due_date,receiving_wallet,payment_tx_hashes,resolution_label,original_memo,resolution_note\r\n'));
  assert.ok(csv.includes(',PAID,9.99,'));
});

test('fee tolerance: buyer pay view exposes shortfall and strict contract status only with token view', () => {
  const out = reconcile([makeInvoice({ feeTolerance: '0.01' })], [makePayment('9.99')]);
  const views = createViews({
    attestation: { viewFor: () => ({ verifyUrl: null }) },
    config: { USDC_ISSUER },
  });
  const view = views.buyerPayView(out.invoices[0]);
  assert.equal(view.status, 'PAID');
  assert.equal(view.feeTolerance, '0.01');
  assert.equal(view.shortfallAmount, '0.01');
  assert.equal(view.toleranceApplied, true);
  assert.equal(view.contractStatus, 'PARTIAL');
  assert.equal(view.payments, undefined);
  assert.equal(view.privateToken, undefined);
});

test('fee tolerance: dashboard create form and invoice rows show shortfall and contract status', async () => {
  const index = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  assert.match(index, /name="feeTolerance"/);
  assert.match(index, /Fee tolerance \(optional, off by default\)/);

  const elements = {
    '#invoice-table tbody': { innerHTML: '' },
    '#scan-msg': { textContent: '' },
    '#unmatched-table tbody': { innerHTML: '' },
    '#wallet-list': { innerHTML: '' },
    '#create-form': { addEventListener() {} },
    '#wallet-form': { addEventListener() {} },
    '#scan-btn': { addEventListener() {} },
  };
  const invoices = [
    {
      memoCode: 'SF-TOL222', customer: 'Tol Co', amount: '10.0', receivedAmount: '9.99',
      asset: USDC, status: 'PAID', feeTolerance: '0.01', shortfallAmount: '0.01',
      toleranceApplied: true, contractStatus: 'PARTIAL', dueDate: '2027-01-15',
      privateToken: 'tok123',
    },
    {
      memoCode: 'SF-PAR333', customer: 'Part Co', amount: '10.0', receivedAmount: '9.99',
      asset: USDC, status: 'PARTIAL', shortfallAmount: '0.01', dueDate: '2027-01-15',
    },
  ];
  const responses = {
    '/api/invoices': { invoices },
    '/api/unmatched': { unmatched: [] },
    '/api/wallets': { wallets: [] },
  };
  const context = {
    document: {
      querySelector: (sel) => elements[sel] || { innerHTML: '', textContent: '', addEventListener() {} },
      createElement: () => ({ appendChild() {}, addEventListener() {} }),
    },
    location: { origin: 'https://settleflow.example' },
    navigator: { clipboard: { writeText: async () => {} } },
    fetch: async (url) => ({ ok: true, statusText: 'OK', json: async () => responses[url] || {} }),
    FormData: class {},
    console,
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8'), context, { filename: 'app.js' });
  await context.refreshInvoices();
  const html = elements['#invoice-table tbody'].innerHTML;
  assert.match(html, /shortfall 0\.01 USDC within 0\.01 tolerance · contract status PARTIAL/);
  assert.match(html, /shortfall 0\.01 USDC/);
  assert.match(html, /SF-TOL222/);
  assert.match(html, /SF-PAR333/);
});

// HTTP round-trip: POST validation, stored fields, and buyer pay view.
let server;
let baseUrl;
let serverTmp;

before(async () => {
  serverTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-fee-api-'));
  process.env.PORT = '0';
  process.env.DATA_DIR = serverTmp;
  process.env.DEMO_SEED = '0';
  process.env.NODE_ENV = 'test';
  process.env.MERCHANT_TOKENS = 'fee-token=default';
  process.env.WATCH_WALLETS = ',';
  delete process.env.CROSSCHAIN_RELAYER_SECRET;
  const mod = require('../server/index');
  server = mod.server;
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://localhost:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (serverTmp) fs.rmSync(serverTmp, { recursive: true, force: true });
});

async function postJson(pathname, body) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer fee-token' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

test('fee tolerance API: POST accepts optional tolerance, rejects invalid, buyer view carries shortfall fields', async () => {
  const base = {
    customer: 'API Tol Co', amount: '10.00', asset: 'USDC',
    dueDate: '2027-01-15', receivingWallet: MERCHANT,
  };
  const bad = await postJson('/api/invoices', { ...base, feeTolerance: '10' });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /feeTolerance must be less than amount/i);

  const off = await postJson('/api/invoices', base);
  assert.equal(off.status, 201);
  assert.equal(off.body.invoice.feeTolerance, '0.0');
  assert.equal(off.body.invoice.toleranceApplied, false);
  assert.equal(off.body.invoice.contractStatus, 'UNPAID');

  const created = await postJson('/api/invoices', { ...base, feeTolerance: '0.01' });
  assert.equal(created.status, 201);
  assert.equal(created.body.invoice.feeTolerance, '0.01');
  assert.equal(created.body.invoice.shortfallAmount, '10.0');
  assert.equal(created.body.invoice.status, 'UNPAID');

  const memo = created.body.invoice.memoCode;
  const token = created.body.invoice.privateToken;
  const pay = await fetch(`${baseUrl}/api/pay/${memo}?token=${token}`);
  assert.equal(pay.status, 200);
  const view = await pay.json();
  assert.equal(view.feeTolerance, '0.01');
  assert.equal(view.shortfallAmount, '10.0');
  assert.equal(view.toleranceApplied, false);
  assert.equal(view.contractStatus, 'UNPAID');

  const privateView = await (await fetch(`${baseUrl}/api/pay/${memo}`)).json();
  assert.equal(privateView.private, true);
  assert.equal(privateView.feeTolerance, undefined);
  assert.equal(privateView.shortfallAmount, undefined);
});
