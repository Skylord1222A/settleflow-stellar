'use strict';
// Task 3: Horizon cursor "now" repair and first-payment detection.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { Store } = require('../server/store');
const { createInvoice } = require('../server/invoices');
const { scanWallets, ensureWalletBaseline } = require('../server/horizon');

const USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const WALLET_A = 'GAKDEMUODSWEDDC65BH3EGAEAU6X6V6CGYS36VWOIY6FIQFEB4U5XCQK';
const WALLET_B = 'GBGZID6BWPKMW2S46JSAJAL5IIF5TFOO5O7EGRLZ33C6U3GTER5RJRZH';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function jsonRes(obj) {
  return { ok: true, status: 200, json: async () => obj, text: async () => JSON.stringify(obj) };
}

function paymentRecord({ wallet, memo, amount = '10.0', token, hash, from = 'GPAYER' }) {
  return {
    type: 'payment',
    id: `op-${hash}`,
    paging_token: String(token),
    transaction_hash: hash,
    from,
    to: wallet,
    amount,
    asset_type: 'credit_alphanum4',
    asset_code: 'USDC',
    asset_issuer: USDC_ISSUER,
    created_at: '2026-12-23T00:00:00Z',
    transaction: { memo },
  };
}

function withFetch(handler, fn) {
  const original = global.fetch;
  const calls = [];
  global.fetch = async (url, opts = {}) => {
    const call = { url: String(url), opts };
    calls.push(call);
    return handler(call);
  };
  return Promise.resolve()
    .then(() => fn(calls))
    .finally(() => { global.fetch = original; });
}

test('horizon scan: repairs a persisted "now" cursor without crediting old payments', async () => {
  const dir = tmpDir('sf-cursor-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    const inv = createInvoice(store, {
      customer: 'Cursor Co', amount: '10', asset: 'USDC',
      dueDate: '2026-12-31', receivingWallet: WALLET_A,
    }, { usdcIssuer: USDC_ISSUER });
    store.setCursor(WALLET_A, 'now');

    // The old payment even carries the same memo: it must still be skipped
    // because the wallet's "now" baseline predates it.
    const oldRecord = paymentRecord({
      wallet: WALLET_A, memo: inv.memoCode, token: '100', hash: 'old-tx-hash',
    });
    let history = [oldRecord];
    const seen = [];

    const scan = () => withFetch(({ url }) => {
      const u = new URL(url);
      const order = u.searchParams.get('order');
      const cursor = u.searchParams.get('cursor');
      seen.push({ order, cursor });
      if (order === 'desc') return jsonRes({ _embedded: { records: history.slice(-1) } });
      if (order === 'asc') {
        const after = cursor === null ? 0 : Number(cursor);
        return jsonRes({
          _embedded: { records: history.filter((r) => Number(r.paging_token) > after) },
        });
      }
      throw new Error(`unexpected Horizon query ${url}`);
    }, () => scanWallets(store, { horizonUrl: 'https://h.example', logger: null }));

    const first = await scan();
    assert.equal(first.errors.length, 0);
    assert.equal(first.applied, 0);
    assert.equal(store.getCursor(WALLET_A), '100');
    assert.equal(store.getInvoiceByMemo(inv.memoCode).status, 'UNPAID');
    assert.equal(store.getInvoiceByMemo(inv.memoCode).receivedAmount, '0.0');
    assert.equal(store.listPayments().length, 0);
    assert.deepEqual(seen, [
      { order: 'desc', cursor: null },
      { order: 'asc', cursor: '100' },
    ]);

    // A payment that arrives after the baseline is detected on the next scan.
    const newRecord = paymentRecord({
      wallet: WALLET_A, memo: inv.memoCode, token: '200', hash: 'new-tx-hash',
    });
    history = [oldRecord, newRecord];
    const second = await scan();
    assert.equal(second.errors.length, 0);
    assert.equal(second.applied, 1);
    assert.equal(store.getCursor(WALLET_A), '200');
    assert.equal(store.getInvoiceByMemo(inv.memoCode).status, 'PAID');
    assert.equal(store.getInvoiceByMemo(inv.memoCode).receivedAmount, '10.0');
    assert.equal(store.listPayments().length, 1);
    assert.equal(store.listPayments()[0].txId, 'new-tx-hash');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('horizon scan: a "now" cursor with no history becomes 0 and detects the first payment', async () => {
  const dir = tmpDir('sf-cursor-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    const inv = createInvoice(store, {
      customer: 'First Pay Co', amount: '10', asset: 'USDC',
      dueDate: '2026-12-31', receivingWallet: WALLET_A,
    }, { usdcIssuer: USDC_ISSUER });
    store.setCursor(WALLET_A, 'now');
    let history = [];

    const scan = () => withFetch(({ url }) => {
      const u = new URL(url);
      const order = u.searchParams.get('order');
      const cursor = u.searchParams.get('cursor');
      if (order === 'desc') return jsonRes({ _embedded: { records: [] } });
      const after = cursor === null ? 0 : Number(cursor);
      return jsonRes({
        _embedded: { records: history.filter((r) => Number(r.paging_token) > after) },
      });
    }, () => scanWallets(store, { horizonUrl: 'https://h.example', logger: null }));

    const first = await scan();
    assert.equal(first.errors.length, 0);
    assert.equal(store.getCursor(WALLET_A), '0');
    assert.equal(store.getInvoiceByMemo(inv.memoCode).status, 'UNPAID');

    history = [paymentRecord({
      wallet: WALLET_A, memo: inv.memoCode, token: '5', hash: 'first-tx-hash',
    })];
    const second = await scan();
    assert.equal(second.applied, 1);
    assert.equal(store.getCursor(WALLET_A), '5');
    assert.equal(store.getInvoiceByMemo(inv.memoCode).status, 'PAID');
    assert.equal(store.listPayments().length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('horizon baseline: ensureWalletBaseline pins a null or "now" cursor before submission', async () => {
  const dir = tmpDir('sf-cursor-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    const inv = createInvoice(store, {
      customer: 'Baseline Co', amount: '10', asset: 'USDC',
      dueDate: '2026-12-31', receivingWallet: WALLET_A,
    }, { usdcIssuer: USDC_ISSUER });
    store.setCursor(WALLET_A, 'now');

    const oldRecord = paymentRecord({
      wallet: WALLET_A, memo: 'SF-OLDOLD', token: '40', hash: 'old-baseline-hash',
    });
    const { value, seen } = await withFetch(({ url }) => {
      const u = new URL(url);
      if (u.searchParams.get('order') === 'desc') {
        return jsonRes({ _embedded: { records: [oldRecord] } });
      }
      throw new Error(`unexpected Horizon query ${url}`);
    }, async (calls) => {
      const baseline = await ensureWalletBaseline(store, {
        horizonUrl: 'https://h.example', wallet: WALLET_A,
      });
      return { value: baseline, seen: calls };
    });
    assert.equal(value, '40');
    assert.equal(store.getCursor(WALLET_A), '40');
    assert.equal(seen.length, 1);

    // A concrete cursor needs no extra Horizon baseline query.
    const again = await withFetch(() => {
      throw new Error('should not query Horizon');
    }, () => ensureWalletBaseline(store, {
      horizonUrl: 'https://h.example', wallet: WALLET_A,
    }));
    assert.equal(again, '40');

    // A wallet with no history starts at 0 so the first payment is seen.
    const noHistoryStore = new Store(path.join(dir, 'no-history.json'));
    noHistoryStore.addWallet(WALLET_B);
    const emptyBaseline = await withFetch(
      () => jsonRes({ _embedded: { records: [] } }),
      () => ensureWalletBaseline(noHistoryStore, {
        horizonUrl: 'https://h.example', wallet: WALLET_B,
      }),
    );
    assert.equal(emptyBaseline, '0');
    assert.equal(noHistoryStore.getCursor(WALLET_B), '0');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
