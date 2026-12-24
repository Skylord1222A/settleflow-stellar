'use strict';
// Offline tests for Step 4: hosted-demo seed, Render blueprint, honest labels.
// No network.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { Store } = require('../server/store');
const { seedIfEmpty } = require('../server/seed');

const ROOT = path.join(__dirname, '..');
const SEED_PATH = path.join(ROOT, 'seed', 'demo-store.json');
const RENDER_PATH = path.join(ROOT, 'render.yaml');
const SECRET_RE = /\bS[A-Z2-7]{55}\b/;

function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'settleflow-seed-'));
  return { dir, store: new Store(path.join(dir, 'store.json')) };
}

test('seed: demo seed is public proof data with no secrets and the 8 proof invoices', () => {
  const raw = fs.readFileSync(SEED_PATH, 'utf8');
  assert.ok(!SECRET_RE.test(raw), 'seed must never contain a secret key');
  const seed = JSON.parse(raw);
  assert.equal(seed.invoices.length, 8);
  const byMemo = Object.fromEntries(seed.invoices.map((i) => [i.memoCode, i]));
  // The Step 3 on-chain attested invoice is in the seed, PAID.
  assert.equal(byMemo['SF-KTBXNV'].customer, 'Exact Co');
  assert.equal(byMemo['SF-KTBXNV'].status, 'PAID');
  // Statuses cover the proof cases.
  const statuses = new Set(seed.invoices.map((i) => i.status));
  for (const s of ['PAID', 'PARTIAL', 'OVERPAID', 'UNPAID']) assert.ok(statuses.has(s), `missing status ${s}`);
  // Only public wallet addresses (G...) and tx ids; no secret keys.
  for (const w of seed.wallets) assert.match(w, /^G[A-Z2-7]{55}$/);
  assert.equal(seed.unmatched.length, 2);
});

test('seed: seeds an empty store once, resets cursors to now, never overwrites', () => {
  const { dir, store } = tmpStore();
  try {
    // Empty store + seed -> seeded (8 proof invoices + 1 demo USDC invoice).
    const r1 = seedIfEmpty(store, SEED_PATH);
    assert.equal(r1.seeded, true);
    assert.equal(r1.invoices, 9);
    assert.equal(store.listInvoices().length, 9);
    assert.equal(store.listPayments().length, 10);
    for (const w of store.listWallets()) assert.equal(store.getCursor(w), 'now');
    const demo = store.getInvoiceByMemo('SF-DMUSDC');
    assert.equal(demo.status, 'UNPAID');
    assert.equal(demo.amount, '5.0');
    assert.equal(demo.asset.code, 'USDC');
    assert.equal(demo.asset.issuer, 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5');
    assert.ok(store.listWallets().includes(demo.receivingWallet));
    assert.equal(demo.privateToken, 'demo-sf-dmusdc');
    assert.deepEqual(demo.payments, []);
    assert.equal(demo.receivedAmount, '0.0');

    // Persisted to disk.
    const reloaded = new Store(store.filePath);
    assert.equal(reloaded.listInvoices().length, 9);
    assert.equal(reloaded.getInvoiceByMemo('SF-KTBXNV').status, 'PAID');

    // Non-empty store -> untouched (no overwrite of live data).
    store.addPayment({ txId: 'local-tx', from: 'X', to: 'Y', amount: '1.0', asset: { code: 'XLM' }, memo: '' });
    const before = JSON.stringify(store.data);
    const r2 = seedIfEmpty(store, SEED_PATH);
    assert.equal(r2.seeded, false);
    assert.equal(JSON.stringify(store.data), before);

    // Missing seed file -> graceful no-op.
    const empty2 = tmpStore();
    const r3 = seedIfEmpty(empty2.store, path.join(dir, 'nope.json'));
    assert.equal(r3.seeded, false);
    fs.rmSync(empty2.dir, { recursive: true, force: true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('render.yaml: free plan, npm start, health check, no secrets, contract ID matches deployment', () => {
  const yaml = fs.readFileSync(RENDER_PATH, 'utf8');
  assert.match(yaml, /^\s*plan:\s*free\s*$/m);
  assert.match(yaml, /^\s*startCommand:\s*npm start\s*$/m);
  assert.match(yaml, /^\s*healthCheckPath:\s*\/api\/health\s*$/m);
  assert.match(yaml, /key:\s*DEMO_SEED\s*\n\s*value:\s*"1"/);
  assert.match(yaml, /key:\s*MERCHANT_TOKENS\s*\n\s*sync:\s*false/);
  assert.ok(!/key:\s*MERCHANT_TOKENS\s*\n\s*value:/.test(yaml), 'MERCHANT_TOKENS must not be committed in render.yaml');
  assert.ok(!SECRET_RE.test(yaml), 'render.yaml must not contain secret keys');
  assert.ok(!/_SECRET/.test(yaml), 'render.yaml must not reference *_SECRET env vars');

  const deploy = JSON.parse(fs.readFileSync(path.join(ROOT, 'proofs', 'soroban-deploy.json'), 'utf8'));
  assert.match(yaml, new RegExp(`value:\\s*${deploy.contractId}`));
});

test('honest labels: pricing hypothesis is labelled unvalidated; dashboard states limits', () => {
  const pricing = fs.readFileSync(path.join(ROOT, 'public', 'pricing.html'), 'utf8');
  assert.match(pricing, /\$19/);
  assert.match(pricing, /\$49/);
  assert.match(pricing, /unvalidated/i);
  assert.match(pricing, /zero revenue/i);
  assert.match(pricing, /not AI|not machine learning/i);

  const dash = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  assert.match(dash, /Honest limits/);
  assert.match(dash, /Testnet only/i);
  assert.match(dash, /Deterministic, not AI/i);
  assert.match(dash, /Zero users/i);
  assert.match(dash, /Zero revenue/i);
  assert.match(dash, /Ephemeral disk/i);
});
