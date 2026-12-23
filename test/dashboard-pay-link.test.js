'use strict';
// Task 2: the dashboard Pay page link must carry the invoice private token.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');

test('dashboard: invoice rows link to /pay/<memo>?token=<privateToken>', async () => {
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
    { memoCode: 'SF-ABC234', customer: 'Token Co', amount: '5.0', receivedAmount: '0.0', asset: { code: 'XLM' }, status: 'UNPAID', dueDate: '2027-01-15', privateToken: 'abc123def456' },
    { memoCode: 'SF-LEGACY', customer: 'Legacy Co', amount: '2.0', receivedAmount: '0.0', asset: { code: 'XLM' }, status: 'UNPAID', dueDate: '2027-01-15' },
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
  const source = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  new vm.Script(source, { filename: 'app.js' }).runInContext(context);
  await context.refreshInvoices();

  const html = elements['#invoice-table tbody'].innerHTML;
  assert.match(html, /href="\/pay\/SF-ABC234\?token=abc123def456"/);
  assert.match(html, /href="\/pay\/SF-LEGACY"/);
  assert.ok(!html.includes('/pay/SF-LEGACY?token='));
});
