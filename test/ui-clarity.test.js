'use strict';
// UI clarity: confirmed resolutions announce completion persistently, and
// Reset demo requires confirmation before clearing shared demo state.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');

function makeEl(extra = {}) {
  return {
    innerHTML: '',
    textContent: '',
    className: '',
    hidden: true,
    disabled: false,
    listeners: {},
    addEventListener(event, fn) { this.listeners[event] = fn; },
    ...extra,
  };
}

function loadDashboard({ responses = {}, confirmFn = () => false } = {}) {
  const elements = {
    '#create-form': makeEl(),
    '#wallet-form': makeEl(),
    '#scan-btn': makeEl(),
    '#reset-demo-btn': makeEl({ hidden: true }),
    '#create-msg': makeEl(),
    '#wallet-list': makeEl(),
    '#scan-msg': makeEl(),
    '#invoice-table tbody': makeEl(),
    '#unmatched-table tbody': makeEl(),
    '#resolve-status': makeEl(),
  };
  const calls = [];
  const defaults = {
    '/api/invoices': { invoices: [] },
    '/api/unmatched': { unmatched: [] },
    '/api/wallets': { wallets: [] },
    '/api/demo/status': { demo: true },
  };
  const fetch = async (url, opts = {}) => {
    const key = String(url);
    calls.push({ url: key, method: (opts && opts.method) || 'GET', body: opts && opts.body });
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => (Object.prototype.hasOwnProperty.call(responses, key)
        ? responses[key]
        : defaults[key] || {}),
    };
  };
  const context = {
    document: {
      querySelector: (sel) => elements[sel] || makeEl(),
      createElement: () => makeEl(),
    },
    location: { origin: 'https://settleflow.example' },
    navigator: { clipboard: { writeText: async () => {} } },
    window: { confirm: confirmFn },
    fetch,
    FormData: class {},
    alert() {},
    console,
  };
  vm.createContext(context);
  const source = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  vm.runInContext(source, context, { filename: 'app.js' });
  return { context, elements, calls };
}

test('ui: confirmation shows a persistent saved/complete status and labels NOT_QUEUED on hosted demo', async () => {
  const index = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  assert.match(index, /id="resolve-status"/);
  assert.match(index, /role="status"/);

  const harness = loadDashboard({
    responses: {
      '/api/unmatched/op%3Atest/resolve': {
        resolution: { id: 'r1', invoiceMemoCode: 'SF-NOPE98', attestation: { status: 'NOT_QUEUED' } },
        invoice: null,
      },
    },
  });
  await harness.context.refreshDemoStatus();
  const clickHandler = harness.elements['#unmatched-table tbody'].listeners.click;
  assert.equal(typeof clickHandler, 'function');

  const msgEl = makeEl();
  const box = {
    dataset: { paymentKey: 'op:test', idempotencyKey: '', busy: '' },
    querySelector(sel) {
      if (sel === '.resolve-select') return { value: 'SF-NOPE98' };
      if (sel === '.resolve-note') return { value: 'typo memo' };
      if (sel === '.resolve-msg') return msgEl;
      return null;
    },
  };
  const btn = { disabled: false, closest(sel) { return sel === '.resolve-box' ? box : null; } };
  const target = { closest(sel) { return sel === '.resolve-confirm' ? btn : null; } };
  await clickHandler({ target });

  const expected = 'Resolution saved. On-chain attestation not queued on hosted demo; no second action needed.';
  assert.equal(harness.elements['#resolve-status'].textContent, expected);
  assert.equal(harness.elements['#resolve-status'].className, 'msg ok');
  assert.equal(msgEl.textContent, expected);
  assert.ok(harness.calls.some((c) => c.method === 'POST' && c.url === '/api/unmatched/op%3Atest/resolve'));
});

test('ui: Reset demo requires confirmation and does nothing when cancelled', async () => {
  let confirmAnswer = false;
  let confirmPrompt = '';
  const harness = loadDashboard({
    confirmFn: (text) => {
      confirmPrompt = text;
      return confirmAnswer;
    },
    responses: {
      '/api/demo/reset': { reset: true, invoices: 10 },
    },
  });
  await harness.context.refreshDemoStatus();
  const resetHandler = harness.elements['#reset-demo-btn'].listeners.click;
  assert.equal(typeof resetHandler, 'function');

  await resetHandler();
  assert.match(confirmPrompt, /Reset the hosted demo/);
  assert.match(confirmPrompt, /clears test invoices, payments and resolutions/i);
  assert.equal(harness.calls.filter((c) => c.url === '/api/demo/reset').length, 0);
  assert.equal(harness.elements['#reset-demo-btn'].disabled, false);

  confirmAnswer = true;
  await resetHandler();
  const resetCalls = harness.calls.filter((c) => c.url === '/api/demo/reset');
  assert.equal(resetCalls.length, 1);
  assert.equal(resetCalls[0].method, 'POST');
  assert.equal(harness.elements['#scan-msg'].textContent, 'Demo reset to seeded state.');
});

test('ui: dashboard USDC invoice row shows a missing trustline warning without breaking the 8-column layout', async () => {
  const USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
  const WALLET = 'GAKDEMUODSWEDDC65BH3EGAEAU6X6V6CGYS36VWOIY6FIQFEB4U5XCQK';
  const usdcInvoice = {
    memoCode: 'SF-USD123', customer: 'Trustline Co', amount: '10.0',
    asset: { code: 'USDC', issuer: USDC_ISSUER }, receivedAmount: '0.0',
    status: 'UNPAID', receivingWallet: WALLET, dueDate: '2026-12-31',
  };
  const xlmInvoice = {
    memoCode: 'SF-XLM123', customer: 'Native Co', amount: '5.0',
    asset: { code: 'XLM' }, receivedAmount: '0.0',
    status: 'UNPAID', receivingWallet: WALLET, dueDate: '2026-12-31',
  };
  const harness = loadDashboard({
    responses: {
      '/api/invoices': { invoices: [usdcInvoice, xlmInvoice] },
      [`/api/trustline?wallet=${WALLET}`]: {
        trustline: {
          checked: true, error: false, ok: false, hasTrustline: false,
          issuer: USDC_ISSUER, wallet: WALLET,
          message: `Receiving wallet ${WALLET} has no testnet USDC trustline for issuer ${USDC_ISSUER}.`,
        },
      },
    },
  });
  await harness.context.refreshInvoices();
  const html = harness.elements['#invoice-table tbody'].innerHTML;
  assert.match(html, /trustline-warning/);
  assert.match(html, /USDC trustline missing on receiving wallet/);
  assert.ok(html.includes(USDC_ISSUER));
  assert.match(html, /before paying from Base/);
  assert.equal((html.match(/<td/g) || []).length, 16, 'two invoice rows keep the 8-column layout');
  const trustlineCalls = harness.calls.filter((c) => c.url.startsWith('/api/trustline?wallet='));
  assert.ok(trustlineCalls.length >= 1);
  assert.ok(trustlineCalls.every((c) => c.url === `/api/trustline?wallet=${WALLET}`));
});
