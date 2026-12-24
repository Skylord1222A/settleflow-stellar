'use strict';
const TEST_MERCHANT_TOKEN = 'test-token-a';
// Hard test suite: matching/duplicates/partials/noise x10 randomized rounds,
// report consistency + escaping, Horizon re-poll idempotency, API error paths,
// load (500 sequential + 100 concurrent), and mobile/static checks.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  reconcile, reconcileAll, computeStatus, paymentMatchesInvoice,
  normalizeAsset, assetsEqual,
} = require('../server/engine');
const { toStroops, fromStroops } = require('../server/money');
const { Store } = require('../server/store');
const { createInvoice, isValidDueDate } = require('../server/invoices');
const { scanWallets } = require('../server/horizon');
const { buildReport, buildCsv, buildHtml } = require('../server/report');

const ROOT = path.join(__dirname, '..');
const USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const USDC = { code: 'USDC', issuer: USDC_ISSUER };
const XLM = { code: 'XLM' };
const WALLET_A = 'GAKDEMUODSWEDDC65BH3EGAEAU6X6V6CGYS36VWOIY6FIQFEB4U5XCQK';
const WALLET_B = 'GBGZID6BWPKMW2S46JSAJAL5IIF5TFOO5O7EGRLZ33C6U3GTER5RJRZH';
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

function makeMemo(seed) {
  let n = seed;
  let out = '';
  for (let i = 0; i < 6; i++) {
    out += ALPHABET[n % ALPHABET.length];
    n = Math.floor(n / ALPHABET.length);
  }
  return `SF-${out}`;
}

function makeInvoice(overrides = {}) {
  return {
    id: overrides.id || 'inv-1',
    memoCode: overrides.memoCode || 'SF-ABC234',
    customer: overrides.customer || 'Acme Corp',
    amount: overrides.amount || '100.0',
    asset: overrides.asset || USDC,
    dueDate: '2026-12-31',
    receivingWallet: overrides.receivingWallet || WALLET_A,
    createdAt: '2026-12-01T00:00:00.000Z',
    payments: [],
    receivedAmount: '0.0',
    status: 'UNPAID',
    ...overrides,
  };
}

function makePayment(overrides = {}) {
  return {
    txId: overrides.txId || `tx-${Math.random().toString(36).slice(2, 10)}`,
    from: 'PAYER',
    to: WALLET_A,
    amount: '100.0',
    asset: USDC,
    memo: 'SF-ABC234',
    ledgerCreatedAt: '2026-12-02T00:00:00Z',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. Matching/duplicates/partials/wrong memo/asset/wallet: 10 hard rounds.

test('x10 randomized reconciliation: partials, duplicates, noise, determinism', () => {
  for (let round = 0; round < 10; round++) {
    const invoices = [];
    const payments = [];
    let txCounter = 0;
    const tx = (tag) => `tx-r${round}-${tag}-${++txCounter}`;

    for (let i = 0; i < 4; i++) {
      const memo = makeMemo(round * 97 + i * 13 + 5);
      const asset = i % 2 === 0 ? USDC : XLM;
      const wallet = i % 2 === 0 ? WALLET_A : WALLET_B;
      const target = ['UNPAID', 'PARTIAL', 'PAID', 'OVERPAID'][(round + i) % 4];
      const whole = 20 + round * 3 + i * 7;
      const amount = fromStroops(BigInt(whole) * 10000000n);
      const inv = makeInvoice({
        id: `r${round}-i${i}`, memoCode: memo, customer: `Customer ${round}-${i}`,
        amount, asset, receivingWallet: wallet,
      });
      invoices.push(inv);

      const base = { to: wallet, asset, memo };
      if (target === 'PARTIAL') {
        const first = fromStroops(toStroops(amount) / 4n);
        const second = fromStroops(toStroops(amount) / 5n);
        payments.push(makePayment({ ...base, txId: tx('p'), amount: first }));
        payments.push(makePayment({ ...base, txId: tx('p'), amount: second, from: 'PAYER_2' }));
      } else if (target === 'PAID') {
        const half = toStroops(amount) / 2n;
        payments.push(makePayment({ ...base, txId: tx('p'), amount: fromStroops(half) }));
        payments.push(makePayment({ ...base, txId: tx('p'), amount: fromStroops(toStroops(amount) - half), from: 'PAYER_2' }));
      } else if (target === 'OVERPAID') {
        payments.push(makePayment({ ...base, txId: tx('p'), amount: fromStroops(toStroops(amount) + 1n) }));
      }

      // Noise: wrong memo, wrong wallet, wrong asset/issuer.
      payments.push(makePayment({ ...base, txId: tx('wm'), memo: makeMemo(9999 + round * 7 + i) }));
      payments.push(makePayment({ ...base, txId: tx('ww'), to: wallet === WALLET_A ? WALLET_B : WALLET_A }));
      payments.push(makePayment({ ...base, txId: tx('wa'), asset: asset.code === 'XLM' ? USDC : XLM }));
      payments.push(makePayment({
        ...base, txId: tx('wf'),
        asset: { code: 'USDC', issuer: 'GCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCVWD' },
      }));
    }

    // Duplicate some payments in the same batch.
    const dup1 = { ...payments[0] };
    const dup2 = { ...payments[payments.length - 1] };
    payments.push(dup1, dup2);

    // Incremental batches vs one-shot recompute over unique txIds.
    let state = invoices;
    for (let start = 0; start < payments.length; start += 5) {
      state = reconcile(state, payments.slice(start, start + 5)).invoices;
    }
    const unique = [];
    const seen = new Set();
    for (const p of payments) {
      if (!seen.has(p.txId)) {
        seen.add(p.txId);
        unique.push(p);
      }
    }
    const full = reconcileAll(invoices, unique);

    const slim = (list) => list.map((inv) => ({
      memoCode: inv.memoCode,
      receivedAmount: inv.receivedAmount,
      status: inv.status,
      paymentTxIds: inv.payments.map((p) => p.txId),
    }));
    assert.deepEqual(slim(state), slim(full.invoices), `round ${round} incremental != full`);

    for (const inv of full.invoices) {
      const ids = inv.payments.map((p) => p.txId);
      assert.equal(new Set(ids).size, ids.length, `round ${round}: duplicate tx on invoice`);
      const sum = inv.payments.reduce((acc, p) => acc + toStroops(p.amount), 0n);
      assert.equal(fromStroops(sum), inv.receivedAmount);
      assert.equal(inv.status, computeStatus(inv.amount, sum));
      for (const p of inv.payments) {
        assert.equal(p.memo, inv.memoCode);
        assert.ok(assetsEqual(p.asset, inv.asset));
      }
    }
  }
});

test('duplicates: repeated unmatched tx counted once; missing USDC issuer never matches', () => {
  const inv = makeInvoice();
  const unmatched = makePayment({ txId: 'tx-u-1', memo: 'SF-WRONG2' });
  const out = reconcile([inv], [unmatched, { ...unmatched }, { ...unmatched }]);
  assert.equal(out.unmatched.length, 1);
  assert.equal(out.duplicates.length, 2);
  assert.equal(out.invoices[0].status, 'UNPAID');

  // Missing issuer on both sides must not be treated as equal USDC.
  assert.equal(assetsEqual({ code: 'USDC' }, { code: 'USDC' }), false);
  assert.throws(() => normalizeAsset('USDC'), /issuer/);
  assert.throws(() => normalizeAsset('USDC', 'not-a-key'), /issuer/);
  assert.throws(() => normalizeAsset(null, USDC_ISSUER), /asset must be a string/);
});

// ---------------------------------------------------------------------------
// 2. Validation edge cases (dates, body shape, precision).

test('validation: strict calendar dates, amount precision, non-object input', () => {
  assert.equal(isValidDueDate('2026-12-31'), true);
  assert.equal(isValidDueDate('2024-02-29'), true);
  assert.equal(isValidDueDate('2026-02-29'), false);
  assert.equal(isValidDueDate('2026-02-30'), false);
  assert.equal(isValidDueDate('2026-04-31'), false);
  assert.equal(isValidDueDate('2026-13-01'), false);
  assert.equal(isValidDueDate('2026-00-10'), false);
  assert.equal(isValidDueDate('2026-1-1'), false);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'settleflow-hard-val-'));
  try {
    const store = new Store(path.join(tmp, 'store.json'));
    const base = {
      customer: 'Valid Co', amount: '0.0000001', asset: 'USDC',
      dueDate: '2024-02-29', receivingWallet: WALLET_A,
    };
    const inv = createInvoice(store, base, { usdcIssuer: USDC_ISSUER });
    assert.equal(inv.amount, '0.0000001');

    for (const bad of [null, [], 'x', 5]) {
      assert.throws(
        () => createInvoice(store, bad, { usdcIssuer: USDC_ISSUER }),
        (err) => err.statusCode === 400,
      );
    }
    for (const badDate of ['2026-02-30', '2026-04-31', '2026-13-01', '12/31/2026']) {
      assert.throws(
        () => createInvoice(store, { ...base, dueDate: badDate }, { usdcIssuer: USDC_ISSUER }),
        /dueDate/,
      );
    }
    for (const badAmount of ['0', '-1', '1.12345678', 'abc', '']) {
      assert.throws(
        () => createInvoice(store, { ...base, amount: badAmount }, { usdcIssuer: USDC_ISSUER }),
        /amount/,
      );
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. Reports: x10 status summaries, CSV escaping/injection, HTML escaping/mobile.

test('reports x10: totals/CSV consistent; escaping; mobile viewport', () => {
  for (let round = 0; round < 10; round++) {
    const invoices = [];
    const payments = [];
    for (let i = 0; i < 8; i++) {
      const memo = makeMemo(round * 31 + i + 1);
      const amount = fromStroops(BigInt(10 + i + round) * 10000000n);
      const inv = makeInvoice({
        id: `rep-${round}-${i}`, memoCode: memo, amount, customer: `C${round}-${i}`,
        asset: i % 2 === 0 ? USDC : XLM,
      });
      invoices.push(inv);
      if (i % 4 === 1) {
        payments.push(makePayment({ txId: `r-${round}-${i}`, memo, to: inv.receivingWallet, asset: inv.asset, amount: fromStroops(toStroops(amount) / 2n) }));
      } else if (i % 4 === 2) {
        payments.push(makePayment({ txId: `r-${round}-${i}`, memo, to: inv.receivingWallet, asset: inv.asset, amount }));
      } else if (i % 4 === 3) {
        payments.push(makePayment({ txId: `r-${round}-${i}`, memo, to: inv.receivingWallet, asset: inv.asset, amount: fromStroops(toStroops(amount) + 1n) }));
      }
    }
    payments.push(makePayment({ txId: `unmatched-${round}`, memo: 'SF-NOPE9' }));
    const out = reconcile(invoices, payments);
    const report = buildReport(out.invoices, out.unmatched);
    assert.equal(report.summary.invoiceCount, 8);
    assert.equal(report.summary.totals.UNPAID, 2);
    assert.equal(report.summary.totals.PARTIAL, 2);
    assert.equal(report.summary.totals.PAID, 2);
    assert.equal(report.summary.totals.OVERPAID, 2);
    assert.equal(report.summary.unmatchedPaymentCount, 1);

    const csv = buildCsv(out.invoices);
    const lines = csv.trimEnd().split('\r\n');
    assert.equal(lines.length, 9);
    for (let i = 0; i < 8; i++) {
      const inv = out.invoices[i];
      assert.ok(lines[i + 1].startsWith(`${inv.memoCode},`));
      assert.ok(lines[i + 1].includes(`,${inv.status},${inv.receivedAmount},`));
    }
    const html = buildHtml(report);
    assert.match(html, /name="viewport"/);
    assert.match(html, /@media \(max-width: 720px\)/);
    assert.match(html, /overflow-x: auto/);
  }

  // Escaping + CSV formula injection neutralization.
  const evil = '=1+2,"Acme"\n<script>alert(1)</script>';
  const inv = makeInvoice({ customer: evil, memoCode: 'SF-EVIL23' });
  const out = reconcile([inv], [makePayment({ memo: 'SF-EVIL23', txId: 'tx-evil' })]);
  const csv = buildCsv(out.invoices);
  assert.ok(csv.includes('"\'=1+2,""Acme""\n<script>alert(1)</script>"'), csv);
  const html = buildHtml(buildReport(out.invoices, out.unmatched));
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
});

// ---------------------------------------------------------------------------
// 4. Horizon scan idempotency (mocked fetch, no network).

test('horizon scan: two payment operations in one tx both count, replay ignored', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'settleflow-hard-scan-'));
  const originalFetch = global.fetch;
  try {
    const store = new Store(path.join(tmp, 'store.json'));
    const inv = createInvoice(store, {
      customer: 'Scan Co', amount: '200', asset: 'USDC',
      dueDate: '2026-12-31', receivingWallet: WALLET_A,
    }, { usdcIssuer: USDC_ISSUER });

    const rec = (txId, memo, paging, amount = '100') => ({
      id: `op-${paging}`,
      type: 'payment', from: 'GPAYER', to: WALLET_A, amount: `${amount}.0000000`,
      asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: USDC_ISSUER,
      transaction_hash: txId, created_at: '2026-12-05T12:00:00Z', paging_token: String(paging),
      transaction: { memo },
    });
    const records = [
      rec('tx-scan-multi', inv.memoCode, 1),
      rec('tx-scan-multi', inv.memoCode, 2),
      rec('tx-scan-multi', 'SF-WRONG9', 3, '5'),
      { type: 'create_account', paging_token: '4' },
    ];
    let fetchCalls = 0;
    global.fetch = async () => {
      fetchCalls++;
      return { ok: true, async json() { return { _embedded: { records } }; } };
    };

    const s1 = await scanWallets(store, { horizonUrl: 'https://example.invalid', logger: null });
    assert.equal(fetchCalls, 1);
    assert.equal(s1.applied, 2);
    assert.equal(s1.unmatched, 1);
    assert.equal(s1.duplicates, 0);
    assert.equal(store.getCursor(WALLET_A), '4');
    assert.equal(store.listPayments().length, 3);
    assert.deepEqual(store.listUnmatchedTxIds(), ['tx-scan-multi']);
    const paid = store.getInvoiceByMemo(inv.memoCode);
    assert.equal(paid.status, 'PAID');
    assert.equal(paid.receivedAmount, '200.0');
    assert.equal(paid.payments.length, 2);

    const s2 = await scanWallets(store, { horizonUrl: 'https://example.invalid', logger: null });
    assert.equal(fetchCalls, 2);
    assert.equal(s2.applied, 0);
    assert.equal(s2.unmatched, 0);
    assert.equal(s2.duplicates, 3);
    assert.equal(store.listPayments().length, 3);
    assert.deepEqual(store.listUnmatchedTxIds(), ['tx-scan-multi']);
    assert.equal(store.getCursor(WALLET_A), '4');
    assert.equal(store.getInvoiceByMemo(inv.memoCode).receivedAmount, '200.0');
  } finally {
    global.fetch = originalFetch;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. Live HTTP server: API errors, reports, load 500 sequential + 100 concurrent.

let testServer = null;
let serverTmp = null;
let baseUrl = '';

async function httpReq(pathname, opts = {}) {
  const { method = 'GET', body, headers = {} } = opts;
  const mergedHeaders = { Authorization: `Bearer ${TEST_MERCHANT_TOKEN}`, ...headers };
  const res = await fetch(baseUrl + pathname, { method, body, headers: mergedHeaders });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON (HTML/CSV) */ }
  return { status: res.status, headers: res.headers, text, json };
}

before(async () => {
  serverTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'settleflow-hard-api-'));
  // Load the server in-process with an isolated temp store on an ephemeral port.
  process.env.PORT = '0';
  process.env.DATA_DIR = serverTmp;
  process.env.DEMO_SEED = '0';
  process.env.NODE_ENV = 'test';
  process.env.MERCHANT_TOKENS = 'test-token-a=default,test-token-b=tenant-b';
  process.env.WATCH_WALLETS = ',';
  const { server } = require('../server/index');
  testServer = server;
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://localhost:${server.address().port}`;
});

after(async () => {
  if (testServer) {
    await new Promise((resolve) => {
      testServer.close(resolve);
      if (typeof testServer.closeAllConnections === 'function') testServer.closeAllConnections();
    });
  }
  if (serverTmp) fs.rmSync(serverTmp, { recursive: true, force: true });
});

test('API errors: bad JSON/body/types/fields/dates/limits return 4xx JSON', async () => {
  assert.equal((await httpReq('/api/health')).status, 200);

  // Empty wallet list -> scan is an offline no-op.
  const scan = await httpReq('/api/scan', { method: 'POST' });
  assert.equal(scan.status, 200);
  assert.equal(scan.json.summary.checked, 0);

  const badJson = await httpReq('/api/invoices', { method: 'POST', body: '{' });
  assert.equal(badJson.status, 400);
  assert.match(badJson.json.error, /invalid JSON/i);

  for (const raw of ['null', '[]', '123', '"str"']) {
    const r = await httpReq('/api/invoices', { method: 'POST', body: raw });
    assert.equal(r.status, 400, `body ${raw}`);
    assert.match(r.json.error, /JSON object/);
  }

  const empty = await httpReq('/api/invoices', { method: 'POST', body: '{}' });
  assert.equal(empty.status, 400);
  assert.ok(Array.isArray(empty.json.details));
  assert.ok(empty.json.details.length >= 4);

  const good = {
    customer: 'Err Co', amount: '10.00', asset: 'USDC',
    dueDate: '2026-12-31', receivingWallet: WALLET_A,
  };
  const invalidCases = [
    [{ amount: '0' }, /amount/],
    [{ amount: '-5' }, /amount/],
    [{ amount: '1.12345678' }, /amount/],
    [{ amount: 'abc' }, /amount/],
    [{ amount: '' }, /amount/],
    [{ asset: 'EURT' }, /asset/],
    [{ receivingWallet: 'NOTAKEY' }, /public key/],
    [{ dueDate: '2026-02-30' }, /dueDate/],
    [{ dueDate: '2026-04-31' }, /dueDate/],
    [{ dueDate: '2026-13-01' }, /dueDate/],
  ];
  for (const [patch, re] of invalidCases) {
    const r = await httpReq('/api/invoices', {
      method: 'POST', body: JSON.stringify({ ...good, ...patch }),
      headers: { 'Content-Type': 'application/json' },
    });
    assert.equal(r.status, 400, JSON.stringify(patch));
    assert.match(r.json.error, re);
  }

  const huge = await httpReq('/api/invoices', {
    method: 'POST',
    body: JSON.stringify({ ...good, customer: 'x'.repeat(1_000_100) }),
    headers: { 'Content-Type': 'application/json' },
  });
  assert.equal(huge.status, 413);

  const badWallet = await httpReq('/api/wallets', { method: 'POST', body: '{"wallet":"NOPE"}' });
  assert.equal(badWallet.status, 400);
  assert.match(badWallet.json.error, /public key/);
  const badWalletBody = await httpReq('/api/wallets', { method: 'POST', body: 'null' });
  assert.equal(badWalletBody.status, 400);

  assert.equal((await httpReq('/api/nope')).status, 404);
  assert.equal((await httpReq('/api/invoices/SF-NOPE99')).status, 404);
  assert.equal((await httpReq('/api/pay/SF-NOPE99')).status, 404);
  assert.equal((await httpReq('/not-a-page')).status, 404);
});

test('API happy path + reports + static/mobile assets', async () => {
  const created = await httpReq('/api/invoices', {
    method: 'POST',
    body: JSON.stringify({
      customer: 'Acme, "Inc" <script>',
      amount: '150.2500000', asset: 'USDC',
      dueDate: '2026-12-31', receivingWallet: WALLET_A,
    }),
    headers: { 'Content-Type': 'application/json' },
  });
  assert.equal(created.status, 201);
  const inv = created.json.invoice;
  assert.match(inv.memoCode, /^SF-[A-Z2-9]{6}$/);
  assert.equal(inv.amount, '150.25');
  assert.equal(created.json.payUrl, `/pay/${inv.memoCode}`);
  assert.deepEqual(inv.asset, USDC);

  const list = await httpReq('/api/invoices');
  assert.equal(list.status, 200);
  assert.ok(list.json.invoices.some((i) => i.memoCode === inv.memoCode));

  const byMemo = await httpReq(`/api/invoices/${inv.memoCode}`);
  assert.equal(byMemo.status, 200);
  assert.equal(byMemo.json.invoice.memoCode, inv.memoCode);
  const lower = await httpReq(`/api/invoices/${inv.memoCode.toLowerCase()}`);
  assert.equal(lower.status, 200);
  assert.equal(lower.json.invoice.memoCode, inv.memoCode);

  const payMinimal = await httpReq(`/api/pay/${inv.memoCode.toLowerCase()}`);
  assert.equal(payMinimal.status, 200);
  assert.equal(payMinimal.json.private, true);
  assert.equal(payMinimal.json.memoCode, inv.memoCode);
  assert.equal(payMinimal.json.amount, undefined);
  assert.equal(payMinimal.json.customer, undefined);

  const pay = await httpReq(`/api/pay/${inv.memoCode.toLowerCase()}?token=${inv.privateToken}`);
  assert.equal(pay.status, 200);
  assert.equal(pay.json.memoCode, inv.memoCode);
  assert.equal(pay.json.payments, undefined);
  assert.equal(pay.json.usdcIssuer, USDC_ISSUER);

  const wallets = await httpReq('/api/wallets', { method: 'POST', body: JSON.stringify({ wallet: WALLET_B }) });
  assert.equal(wallets.status, 201);
  assert.ok(wallets.json.wallets.includes(WALLET_A));
  assert.ok(wallets.json.wallets.includes(WALLET_B));
  const walletsAgain = await httpReq('/api/wallets', { method: 'POST', body: JSON.stringify({ wallet: WALLET_B }) });
  assert.equal(walletsAgain.status, 201);
  assert.equal(walletsAgain.json.wallets.filter((w) => w === WALLET_B).length, 1);

  const unmatched = await httpReq('/api/unmatched');
  assert.equal(unmatched.status, 200);
  assert.deepEqual(unmatched.json.unmatched, []);

  const report = await httpReq('/api/report.json');
  assert.equal(report.status, 200);
  assert.ok(report.json.summary.invoiceCount >= 1);
  assert.ok(report.json.invoices.some((i) => i.memoCode === inv.memoCode && i.status === 'UNPAID'));
  assert.ok(report.json.notes.some((n) => /TESTNET/i.test(n)));

  const csv = await httpReq('/api/report.csv');
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get('content-type'), /text\/csv/);
  assert.match(csv.text, /^memo_code,customer,amount,asset,status,received_amount,payment_count,due_date,receiving_wallet,payment_tx_hashes,resolution_label,original_memo,resolution_note\r\n/);
  assert.ok(csv.text.includes(`"Acme, ""Inc"" <script>"`));

  const reportHtml = await httpReq('/report.html');
  assert.equal(reportHtml.status, 200);
  assert.match(reportHtml.text, /name="viewport"/);
  assert.ok(reportHtml.text.includes('&lt;script&gt;'));
  assert.ok(!reportHtml.text.includes('<script>'));

  for (const p of ['/', '/index.html', '/pricing', '/app.js', '/style.css', `/pay/${inv.memoCode}`]) {
    const r = await httpReq(p);
    assert.equal(r.status, 200, p);
    assert.ok(r.text.length > 100, p);
  }
  const dash = await httpReq('/');
  assert.match(dash.text, /name="viewport"/);
  assert.match(dash.text, /class="table-wrap"/);
  const css = await httpReq('/style.css');
  assert.match(css.text, /@media \(max-width: 720px\)/);
  assert.match(css.text, /grid-template-columns: 1fr/);
  assert.match(css.text, /min-width: 0/);
  assert.match(css.text, /overflow-x: auto/);
});

test('load: 500 sequential + 100 concurrent creates, state stays consistent', async () => {
  const beforeList = await httpReq('/api/invoices');
  const baseline = beforeList.json.invoices.length;
  const sampleMemo = beforeList.json.invoices[0].memoCode;

  const endpoints = [
    '/api/health', '/api/invoices', `/api/pay/${sampleMemo}`,
    '/api/report.json', '/api/report.csv',
  ];
  for (let i = 0; i < 500; i++) {
    const ep = endpoints[i % endpoints.length];
    const r = await httpReq(ep);
    assert.equal(r.status, 200, `sequential ${i} ${ep}`);
  }

  const N = 100;
  const results = await Promise.all(Array.from({ length: N }, (_, i) => httpReq('/api/invoices', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      customer: `Load ${i}`, amount: `10.${String(i).padStart(2, '0')}`,
      asset: i % 2 === 0 ? 'USDC' : 'XLM', dueDate: '2026-12-31',
      receivingWallet: i % 3 === 0 ? WALLET_B : WALLET_A,
    }),
  })));
  assert.equal(results.length, N);
  const memos = new Set();
  for (const [i, r] of results.entries()) {
    assert.equal(r.status, 201, `concurrent ${i}`);
    assert.match(r.json.invoice.memoCode, /^SF-[A-Z2-9]{6}$/);
    memos.add(r.json.invoice.memoCode);
  }
  assert.equal(memos.size, N, 'memo codes must be unique under concurrency');

  const afterList = await httpReq('/api/invoices');
  assert.equal(afterList.json.invoices.length, baseline + N);
  const allMemos = afterList.json.invoices.map((i) => i.memoCode);
  assert.equal(new Set(allMemos).size, allMemos.length);

  const report = await httpReq('/api/report.json');
  assert.equal(report.json.summary.invoiceCount, baseline + N);
  const sum = Object.values(report.json.summary.totals).reduce((a, b) => a + b, 0);
  assert.equal(sum, baseline + N);

  const csv = await httpReq('/api/report.csv');
  assert.equal(csv.text.trimEnd().split('\r\n').length, baseline + N + 1);

  const persisted = JSON.parse(fs.readFileSync(path.join(serverTmp, 'store.json'), 'utf8'));
  assert.equal(persisted.invoices.length, baseline + N);
});

// ---------------------------------------------------------------------------
// 6. Mobile/static checks.

test('mobile: viewport, responsive grid, wrappers, no fixed-width overflow', () => {
  for (const file of ['index.html', 'pay.html', 'pricing.html']) {
    const html = fs.readFileSync(path.join(ROOT, 'public', file), 'utf8');
    assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1">/, file);
  }
  const index = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  assert.equal((index.match(/class="table-wrap"/g) || []).length, 2);
  const pricing = fs.readFileSync(path.join(ROOT, 'public', 'pricing.html'), 'utf8');
  assert.ok(!/style="[^"]*grid-template-columns/.test(pricing), 'inline 2-col grid breaks mobile media query');

  const css = fs.readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8');
  const media = css.slice(css.indexOf('@media (max-width: 720px)'));
  assert.match(media, /grid-template-columns: 1fr/);
  assert.match(media, /label\.inline input \{[^}]*min-width: 0/);
  assert.match(css, /\.table-wrap \{[^}]*overflow-x: auto/);

  const html = buildHtml(buildReport([], []));
  assert.match(html, /name="viewport"/);
  assert.match(html, /@media \(max-width: 720px\)/);
  assert.match(html, /overflow-x: auto/);
});
