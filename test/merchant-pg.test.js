'use strict';
// Phase 5: one active merchant token per tenant and durable Postgres snapshot
// persistence (Neon Free). Offline tests use a fake pg pool and an ephemeral
// HTTP server; no real database or network is touched.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const auth = require('../server/auth');
const { Store } = require('../server/store');
const { PostgresSnapshotStore } = require('../server/pg-store');

const WALLET_A = 'GAKDEMUODSWEDDC65BH3EGAEAU6X6V6CGYS36VWOIY6FIQFEB4U5XCQK';
const XLM = { code: 'XLM' };
const TOKEN = 'phase5-merchant-token';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeInvoice(memoCode = 'SF-DUR001', customer = 'Durable Co', patch = {}) {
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
    ...patch,
  };
}

function memoryPgPool(initial = null) {
  let stored = initial == null ? null : JSON.parse(JSON.stringify(initial));
  const queries = [];
  return {
    queries,
    get stored() { return stored; },
    async query(sql, params = []) {
      queries.push({ sql, params: params.slice() });
      if (/^\s*CREATE TABLE/i.test(sql)) return { rows: [] };
      if (/^\s*SELECT data FROM settleflow_store/i.test(sql)) {
        return { rows: stored == null ? [] : [{ data: JSON.parse(JSON.stringify(stored)) }] };
      }
      if (/^\s*INSERT INTO settleflow_store/i.test(sql)) {
        stored = JSON.parse(params[1]);
        return { rows: [] };
      }
      throw new Error(`unexpected SQL: ${sql}`);
    },
  };
}

// ---------------------------------------------------------------------------
// A. merchant token model

test('auth: one active token per merchant tenant; later entry rotates the earlier one', () => {
  const tokens = auth.parseMerchantTokens('old-a=tenant-a,shared=tenant-b,new-a=tenant-a,other-b=tenant-b');
  assert.equal(tokens.size, 2);
  assert.equal(tokens.get('old-a'), undefined);
  assert.equal(tokens.get('shared'), undefined);
  assert.equal(tokens.get('new-a'), 'tenant-a');
  assert.equal(tokens.get('other-b'), 'tenant-b');
  assert.equal(auth.matchToken('old-a', tokens), null);
  assert.equal(auth.matchToken('new-a', tokens), 'tenant-a');
  assert.equal(auth.matchToken('other-b', tokens), 'tenant-b');
});

// ---------------------------------------------------------------------------
// B. Postgres snapshot adapter

test('pg-store: requires a connection string when no pool is injected', () => {
  assert.throws(() => new PostgresSnapshotStore(), /DATABASE_URL is required/);
  assert.throws(() => new PostgresSnapshotStore({ connectionString: '' }), /DATABASE_URL is required/);
});

test('pg-store: creates the snapshot table once and round-trips JSONB data', async () => {
  const pool = memoryPgPool();
  const adapter = new PostgresSnapshotStore({ pool });
  assert.equal(await adapter.load(), null);

  const data = { invoices: [makeInvoice('SF-PG0001')], wallets: [WALLET_A], sample: 'ok' };
  await adapter.save(data);
  const loaded = await new PostgresSnapshotStore({ pool }).load();
  assert.deepEqual(loaded, data);

  assert.equal(pool.queries.filter((q) => /CREATE TABLE IF NOT EXISTS settleflow_store/.test(q.sql)).length, 2);
  const insert = pool.queries.find((q) => /INSERT INTO settleflow_store/.test(q.sql));
  assert.ok(insert.sql.includes('ON CONFLICT (id) DO UPDATE'));
  assert.equal(insert.params[0], 'default');
  assert.deepEqual(JSON.parse(insert.params[1]), data);
});

// ---------------------------------------------------------------------------
// C. Store remote snapshot queue + redeploy recovery

test('persistence: snapshot commits in order and flush waits for the newest state', async () => {
  const saved = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const dir = tmpDir('sf-remote-order-');
  try {
    const s = new Store(path.join(dir, 'store.json'));
    s.attachRemote({
      async save(snapshot) {
        const last = snapshot.invoices[snapshot.invoices.length - 1];
        if (last && last.customer === 'First Co') await gate;
        saved.push(last ? last.customer : null);
      },
    });
    s.addInvoice(makeInvoice('SF-ORD001', 'First Co'));
    s.addInvoice(makeInvoice('SF-ORD001', 'Second Co'));
    const flushed = s.flush();
    release();
    await flushed;
    assert.deepEqual(saved, ['First Co', 'Second Co']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('persistence: failed snapshot rejects flush and the next save recovers', async () => {
  const saved = [];
  let fail = true;
  const dir = tmpDir('sf-remote-fail-');
  try {
    const s = new Store(path.join(dir, 'store.json'));
    s.attachRemote({
      async save(snapshot) {
        if (fail) throw Object.assign(new Error('database unreachable'), { code: 'ECONNREFUSED' });
        saved.push(snapshot.invoices.length);
      },
    });
    s.addInvoice(makeInvoice('SF-FAIL01', 'First Co'));
    await assert.rejects(s.flush(), /database unreachable/);
    fail = false;
    s.addInvoice(makeInvoice('SF-FAIL02', 'Second Co'));
    await s.flush();
    assert.deepEqual(saved, [2]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('persistence: durable snapshot survives an empty local disk (redeploy simulation)', async () => {
  const pool = memoryPgPool();
  const dir1 = tmpDir('sf-redeploy-1-');
  const dir2 = tmpDir('sf-redeploy-2-');
  try {
    const s1 = new Store(path.join(dir1, 'store.json'));
    s1.attachRemote(new PostgresSnapshotStore({ pool }));
    s1.addInvoice(makeInvoice('SF-DUR001', 'Durable Co', { tenantId: 'tenant-a' }));
    s1.addWallet(WALLET_A, 'tenant-a');
    s1.addPayment({
      txId: 'tx-dur-1', operationId: 'op-dur-1', from: 'GPAYER',
      to: WALLET_A, amount: '2.0', asset: XLM, memo: 'SF-DUR001',
    });
    s1.setCursor(WALLET_A, 'cursor-dur');
    await s1.flush();

    // New deploy: empty local filesystem, same Postgres snapshot.
    const s2 = new Store(path.join(dir2, 'store.json'));
    const adapter2 = new PostgresSnapshotStore({ pool });
    const snapshot = await adapter2.load();
    assert.ok(s2.hydrate(snapshot));
    s2.attachRemote(adapter2);

    assert.equal(s2.getInvoiceByMemo('SF-DUR001', 'tenant-a').customer, 'Durable Co');
    assert.equal(s2.getInvoiceByMemo('SF-DUR001', 'tenant-b'), null);
    assert.deepEqual(s2.listWallets('tenant-a'), [WALLET_A]);
    assert.deepEqual(s2.listWallets('tenant-b'), []);
    assert.equal(s2.getCursor(WALLET_A), 'cursor-dur');
    assert.ok(s2.listPayments().some((p) => p.txId === 'tx-dur-1'));
  } finally {
    fs.rmSync(dir1, { recursive: true, force: true });
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

test('store: hydrate ignores invalid snapshots and normalizes missing collections', () => {
  const dir = tmpDir('sf-hydrate-');
  try {
    const s = new Store(path.join(dir, 'store.json'));
    assert.equal(s.hydrate(null), false);
    assert.equal(s.hydrate([]), false);
    assert.equal(s.hydrate('nope'), false);
    assert.equal(s.hydrate({ invoices: [makeInvoice('SF-HYD001')], attestations: [] }), true);
    assert.deepEqual(s.listWallets(), []);
    assert.deepEqual(s.listUnmatchedMarkers(), []);
    assert.deepEqual(s.listAttestations(), {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// D. HTTP responses wait for durable commits / fail closed

let server = null;
let store = null;
let serverTmp = null;
let baseUrl = '';

const jsonHeaders = () => ({
  Authorization: `Bearer ${TOKEN}`,
  'Content-Type': 'application/json',
});

async function postInvoice(customer) {
  const res = await fetch(`${baseUrl}/api/invoices`, {
    method: 'POST',
    headers: jsonHeaders(),
    body: JSON.stringify({
      customer, amount: '5.00', asset: 'XLM',
      dueDate: '2026-12-31', receivingWallet: WALLET_A,
    }),
  });
  const text = await res.text();
  return { status: res.status, text, json: JSON.parse(text) };
}

before(async () => {
  serverTmp = tmpDir('sf-phase5-http-');
  process.env.PORT = '0';
  process.env.DATA_DIR = serverTmp;
  process.env.DEMO_SEED = '0';
  process.env.NODE_ENV = 'test';
  process.env.MERCHANT_TOKENS = `${TOKEN}=tenant-a`;
  process.env.WATCH_WALLETS = ',';
  delete process.env.DATABASE_URL;
  const mod = require('../server/index');
  server = mod.server;
  store = mod.store;
  await mod.storageReady;
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://localhost:${server.address().port}`;
});

after(async () => {
  if (store) store.attachRemote(null);
  if (server) {
    await new Promise((resolve) => {
      server.close(resolve);
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    });
  }
  if (serverTmp) fs.rmSync(serverTmp, { recursive: true, force: true });
});

test('http persistence: mutation response waits for the durable snapshot commit', async () => {
  const snapshots = [];
  let committed = false;
  store.attachRemote({
    async save(snapshot) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      snapshots.push(JSON.parse(JSON.stringify(snapshot)));
      committed = true;
    },
  });
  try {
    const r = await postInvoice('Durable HTTP Co');
    assert.equal(r.status, 201);
    assert.equal(committed, true, 'response must not finish before snapshot commit');
    assert.ok(snapshots.at(-1).invoices.some((i) => i.memoCode === r.json.invoice.memoCode));
  } finally {
    store.attachRemote(null);
  }
});

test('http persistence: failed snapshot returns 503 without leaking database details', async () => {
  const originalError = console.error;
  const logged = [];
  console.error = (...args) => { logged.push(args.join(' ')); };
  store.attachRemote({
    async save() {
      throw Object.assign(new Error('connect ECONNREFUSED db.internal:5432'), { code: 'ECONNREFUSED' });
    },
  });
  try {
    const r = await postInvoice('Failed Persist Co');
    assert.equal(r.status, 503);
    assert.equal(r.json.error, 'persistence unavailable');
    assert.ok(!r.text.includes('ECONNREFUSED'));
    assert.ok(!r.text.includes('db.internal'));
    assert.ok(logged.some((line) => line.includes('ECONNREFUSED')));
    assert.ok(!logged.join(' ').includes('db.internal'));
  } finally {
    store.attachRemote(null);
    console.error = originalError;
  }
});
