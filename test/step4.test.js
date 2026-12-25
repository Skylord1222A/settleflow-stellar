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

test('seed: demo seed is public proof data with no secrets and 9 seeded invoices', () => {
  const raw = fs.readFileSync(SEED_PATH, 'utf8');
  assert.ok(!SECRET_RE.test(raw), 'seed must never contain a secret key');
  const seed = JSON.parse(raw);
  assert.equal(seed.invoices.length, 9);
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
  // Seeded judge demo: unpaid SF-NOPE98 paired with the real wrong-memo tx copy.
  assert.equal(byMemo['SF-NOPE98'].status, 'UNPAID');
  assert.ok(byMemo['SF-NOPE98'].demoNote.includes('b14f31e306e2e68c5dfea610e7a0ed22ebb8cc18befeb84e17a6c2a7d781eebe'));
  const demoPayment = seed.payments.find((p) => p.txId === 'b14f31e306e2e68c5dfea610e7a0ed22ebb8cc18befeb84e17a6c2a7d781eebe');
  assert.match(demoPayment.seededCopyLabel, /Seeded copy of the real Step 2 wrong-memo testnet transaction/);
});

test('seed: seeds an empty store once, resets cursors to now, never overwrites', () => {
  const { dir, store } = tmpStore();
  try {
    // Empty store + seed -> seeded (9 seed invoices + 1 demo USDC invoice).
    const r1 = seedIfEmpty(store, SEED_PATH);
    assert.equal(r1.seeded, true);
    assert.equal(r1.invoices, 10);
    assert.equal(store.listInvoices().length, 10);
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
    assert.equal(reloaded.listInvoices().length, 10);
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
  assert.match(yaml, /key:\s*CROSSCHAIN_RELAYER_SECRET\s*\n\s*sync:\s*false/);
  assert.ok(!/key:\s*\w*_SECRET\s*\n\s*value:/.test(yaml), 'secret env values must never be committed in render.yaml');

  const deploy = JSON.parse(fs.readFileSync(path.join(ROOT, 'proofs', 'soroban-deploy.json'), 'utf8'));
  assert.match(yaml, new RegExp(`value:\\s*${deploy.contractId}`));
});

test('honest labels: pricing hypothesis is labelled unvalidated; dashboard states limits', () => {
  const pricing = fs.readFileSync(path.join(ROOT, 'public', 'pricing.html'), 'utf8');
  assert.match(pricing, /\$5–9\/month/);
  assert.match(pricing, /\$19\/month/);
  assert.match(pricing, /\$49\/month/);
  assert.match(pricing, /Starter[\s\S]*Ops[\s\S]*Scale/);
  assert.match(pricing, /unvalidated hypothesis/i);
  assert.match(pricing, /Testnet only/i);
  assert.match(pricing, /zero revenue/i);
  assert.match(pricing, /zero paying users/i);
  assert.match(pricing, /zero users/i);
  assert.match(pricing, /stated willingness-to-pay is not revenue/i);
  assert.match(pricing, /no checkout, payment or signup/i);
  assert.match(pricing, /planned, not offered/i);
  assert.match(pricing, /roadmap only, not built/i);
  assert.match(pricing, /not AI|not machine learning/i);

  const dash = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  assert.match(dash, /Honest limits/);
  assert.match(dash, /Testnet only/i);
  assert.match(dash, /Deterministic, not AI/i);
  assert.match(dash, /4 completed trials/i);
  assert.match(dash, /role-only/i);
  assert.match(dash, /zero paying users/i);
  assert.match(dash, /zero revenue/i);
  assert.match(dash, /Neon Postgres persistence/i);
  assert.match(dash, /Reset demo/);
  assert.match(dash, /seeded state/i);
});

test('honest labels: README limits reflect 4 completed trials, paying users/revenue, Neon persistence and Reset demo', () => {
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  const proofs = fs.readFileSync(path.join(ROOT, 'docs', 'proofs.md'), 'utf8');
  const report = fs.readFileSync(path.join(ROOT, 'server', 'report.js'), 'utf8');
  const trial2 = JSON.parse(fs.readFileSync(path.join(ROOT, 'proofs', 'trial-2.json'), 'utf8'));
  const trial3 = JSON.parse(fs.readFileSync(path.join(ROOT, 'proofs', 'trial-3.json'), 'utf8'));
  const trial4 = JSON.parse(fs.readFileSync(path.join(ROOT, 'proofs', 'trial-4.json'), 'utf8'));
  assert.match(readme, /4 completed trials/i);
  assert.match(readme, /role-only/i);
  assert.match(readme, /zero paying users/i);
  assert.match(readme, /zero revenue/i);
  assert.match(readme, /Neon Postgres persistence/i);
  assert.match(readme, /Reset demo/);
  assert.match(readme, /seeded state/i);
  assert.match(readme, /Testnet only/i);
  assert.match(readme, /Trial 2/i);
  assert.match(readme, /Trial 3/i);
  assert.match(readme, /Trial 4/i);
  assert.match(readme, /Freelance developer \/ remote contractor/);
  assert.match(readme, /\$5–9\/month starter or pay-per-invoice/);
  assert.match(readme, /\$19\/month steep for a solo freelancer/);
  assert.match(readme, /SF-RT5QFH/);
  assert.match(readme, /SF-MB2GVV/);
  assert.match(readme, /SF-Q7JM67/);
  assert.match(readme, /Ops \/ Finance Lead \(crypto startup\)/);
  assert.match(readme, /role only/i);
  assert.match(readme, /Studio ops\/agency manager/i);
  assert.match(readme, /WalletConnect/i);
  assert.match(readme, /Reown/i);
  assert.match(readme, /not claimed as built/i);
  assert.match(readme, /SEP-7 was tried and removed from the buyer flow/i);
  assert.match(readme, /SF-Q7JM67/);
  assert.match(readme, /Web\+stellar:pay/i);
  assert.match(proofs, /## Trial 2 — 2026-12-24 phone trial \(role-only\)/);
  assert.match(proofs, /## Trial 3 — 2026-12-25 WAT laptop trial \(role-only\)/);
  assert.match(proofs, /## Trial 4 — 2026-12-25 WAT cross-chain trial \(role-only\)/);
  assert.match(proofs, /4 completed trials/i);
  assert.match(proofs, /Trial 2 of \*\*4 completed trials\*\*/);
  assert.match(proofs, /Trial 3 of \*\*4 completed trials\*\*/);
  assert.match(proofs, /Trial 4 of \*\*4 completed trials\*\*/);
  assert.match(proofs, /Freelance developer \/ remote contractor/i);
  assert.match(proofs, /LIVE Base Sepolia CCTP \+ Stellar testnet/i);
  assert.match(proofs, /Bridging \/ Waiting for Stellar mint/);
  assert.match(proofs, /Studio ops\/agency manager/i);
  assert.match(proofs, /Ops \/ Finance Lead \(crypto startup\)/);
  assert.match(proofs, /LIVE Stellar testnet/i);
  assert.match(proofs, /projected `PARTIAL`\/`PAID`\/`OVERPAID`/);
  assert.match(report, /4 completed trials/i);
  assert.match(report, /cross-chain Base Sepolia \+ Stellar testnet/i);
  assert.match(report, /role-only/i);
  const hashes = [
    '2a3dcfea76156caf50edf67f19661c6e93d7960ddd71475769b801d2040b19aa',
    'e012439c5739e01e947778f601e59381201a75d39bdd5bbc4d6c141b68855a4a',
    'aa1859a6cde7ee39ab27b32844c1ef6ce794c80bd5913feebeeec1f8bb9fcc45',
  ];
  const trial3Hashes = [
    'a97094942283486ac3ef9c287288453546fcc22856602cd16ab40a246d07a0aa',
    'a7ac4e3a7a629f5f592a6d7404545d5978abd19df41bd682438f94d378032e7c',
    '66d7735ef3f3e8af5cebac1d72336ecd5713c2589bbbb29bbd69e8e1d1cf79af',
    '598729d572f69217915446a6a42424d5f284f9547aff2000e20ddae846832913',
  ];
  const trial4Hashes = [
    '0xf59e7e79f5de789f9bb2fc62c3a49ef925d5cc1561566d33d9d34e52eee3e8af',
    'a9b6116bbe5aef806b3e92b85808e56e6b201c81d40dff5506974a8087a42148',
    '0x34838f862c48bd315c705f82ef63e5caa602d75340d359c293c0c7b7c8ff4578',
    '70933db2affb42b81320276e7906e79b99301b265e38f70ef25426dcc6e3e447',
    '8b8e4cf212e0b24e74dc4abd723bc282824c0124c0382867ab92a3fe5293bf5b',
    '0x39c638bd6f8ca226e3fb27d1d67f0cfd1ae8b62102eabbe356ef24b651302b4a',
    '330fe746753bbab0ce1898ff377381d0547bbe202596f8c5dc807568e07df04d',
  ];
  for (const h of hashes) {
    assert.ok(readme.includes(h), `README missing Trial 2 tx ${h}`);
    assert.ok(proofs.includes(h), `docs/proofs.md missing Trial 2 tx ${h}`);
    assert.ok(JSON.stringify(trial2).includes(h), `proofs/trial-2.json missing Trial 2 tx ${h}`);
  }
  for (const h of trial3Hashes) {
    assert.ok(readme.includes(h), `README missing Trial 3 tx ${h}`);
    assert.ok(proofs.includes(h), `docs/proofs.md missing Trial 3 tx ${h}`);
    assert.ok(JSON.stringify(trial3).includes(h), `proofs/trial-3.json missing Trial 3 tx ${h}`);
  }
  for (const h of trial4Hashes) {
    const bare = h.startsWith('0x') ? h.slice(2) : h;
    assert.ok(readme.toLowerCase().includes(h.toLowerCase()), `README missing Trial 4 tx ${h}`);
    assert.ok(proofs.toLowerCase().includes(h.toLowerCase()), `docs/proofs.md missing Trial 4 tx ${h}`);
    assert.ok(JSON.stringify(trial4).toLowerCase().includes(h.toLowerCase()), `proofs/trial-4.json missing Trial 4 tx ${h}`);
    assert.ok(bare.length >= 64);
  }
  assert.equal(trial3.trial, 3);
  assert.equal(trial3.roleOnly, true);
  assert.equal(trial3.testerNamePublished, false);
  assert.equal(trial3.completedTrials, 3);
  assert.equal(trial3.payingUsers, 0);
  assert.equal(trial3.revenue, 0);
  assert.equal(trial4.trial, 4);
  assert.equal(trial4.roleOnly, true);
  assert.equal(trial4.testerNamePublished, false);
  assert.equal(trial4.customerLabelPublished, false);
  assert.equal(trial4.completedTrials, 4);
  assert.equal(trial4.payingUsers, 0);
  assert.equal(trial4.revenue, 0);
  assert.equal(trial4.testerRole, 'Freelance developer / remote contractor');
});
