'use strict';
// Adversarial tests for Horizon pagination: multiple pages per wallet,
// safe cursor persistence, operation-id dedup, duplicate/overlapping pages,
// cursor restart and busy-wallet failures. No network: fetch is mocked.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { Store } = require('../server/store');
const { createInvoice } = require('../server/invoices');
const { scanWallets } = require('../server/horizon');

const USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const WALLET_A = 'GAKDEMUODSWEDDC65BH3EGAEAU6X6V6CGYS36VWOIY6FIQFEB4U5XCQK';
const WALLET_B = 'GBGZID6BWPKMW2S46JSAJAL5IIF5TFOO5O7EGRLZ33C6U3GTER5RJRZH';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function jsonRes(obj) {
  return { ok: true, status: 200, json: async () => obj, text: async () => JSON.stringify(obj) };
}

function textRes(text, { ok = false, status = 429 } = {}) {
  return { ok, status, json: async () => JSON.parse(text), text: async () => text };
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

function rec({
  wallet = WALLET_A,
  token,
  id,
  memo,
  hash,
  amount = '1.0000000',
}) {
  return {
    type: 'payment',
    id: id === undefined ? `op-${token}` : id,
    paging_token: String(token),
    transaction_hash: hash || `tx-${token}`,
    from: 'GPAYER',
    to: wallet,
    amount,
    asset_type: 'credit_alphanum4',
    asset_code: 'USDC',
    asset_issuer: USDC_ISSUER,
    created_at: '2026-12-29T00:00:00Z',
    transaction: { memo },
  };
}

function page(records, nextCursor, { wallet = WALLET_A, relative = false } = {}) {
  const out = { _embedded: { records } };
  if (nextCursor !== undefined) {
    const href = relative
      ? `?order=asc&limit=50&cursor=${encodeURIComponent(nextCursor)}`
      : `https://h.example/accounts/${wallet}/payments?order=asc&limit=50&join=transactions&cursor=${encodeURIComponent(nextCursor)}`;
    out._links = { next: { href } };
  }
  return out;
}

test('pagination: scans full and partial pages in one cycle without missing or double-crediting', async () => {
  const dir = tmpDir('sf-hpag-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    const inv = createInvoice(store, {
      customer: 'Paged Co', amount: '105', asset: 'USDC',
      dueDate: '2026-12-31', receivingWallet: WALLET_A,
    }, { usdcIssuer: USDC_ISSUER });
    const all = Array.from({ length: 105 }, (_, i) => rec({
      token: i + 1, id: `op-${i + 1}`, memo: inv.memoCode,
    }));
    const pages = new Map([
      [null, page(all.slice(0, 50), '50')],
      ['50', page(all.slice(50, 100), '100')],
      ['100', page(all.slice(100), undefined)],
    ]);
    const seen = [];
    const summary = await withFetch(({ url }) => {
      const cursor = new URL(url).searchParams.get('cursor');
      seen.push(cursor);
      const body = pages.get(cursor);
      if (!body) throw new Error(`unexpected cursor ${cursor}`);
      return jsonRes(body);
    }, () => scanWallets(store, { horizonUrl: 'https://h.example', logger: null }));

    assert.deepEqual(summary, { checked: 105, applied: 105, unmatched: 0, duplicates: 0, errors: [] });
    assert.deepEqual(seen, [null, '50', '100']);
    const paid = store.getInvoiceByMemo(inv.memoCode);
    assert.equal(paid.status, 'PAID');
    assert.equal(paid.receivedAmount, '105.0');
    assert.equal(paid.payments.length, 105);
    assert.equal(store.listPayments().length, 105);
    assert.equal(store.getCursor(WALLET_A), '105');
    const reloaded = new Store(store.filePath);
    assert.equal(reloaded.getCursor(WALLET_A), '105');
    assert.equal(reloaded.listPayments().length, 105);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pagination: page boundary advances on a non-payment tail and resumes from its token', async () => {
  const dir = tmpDir('sf-hpag-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    const inv = createInvoice(store, {
      customer: 'Tail Co', amount: '50', asset: 'USDC',
      dueDate: '2026-12-31', receivingWallet: WALLET_A,
    }, { usdcIssuer: USDC_ISSUER });
    const firstPageRecords = Array.from({ length: 49 }, (_, i) => rec({
      token: i + 1, id: `op-tail-${i + 1}`, memo: inv.memoCode,
    }));
    firstPageRecords.push({ type: 'create_account', paging_token: '50' });
    const pages = new Map([
      [null, page(firstPageRecords, '50')],
      ['50', page([rec({ token: 51, id: 'op-tail-51', memo: inv.memoCode })], undefined)],
    ]);
    const seen = [];
    const summary = await withFetch(({ url }) => {
      const cursor = new URL(url).searchParams.get('cursor');
      seen.push(cursor);
      return jsonRes(pages.get(cursor));
    }, () => scanWallets(store, { horizonUrl: 'https://h.example', logger: null }));

    assert.deepEqual(summary, { checked: 50, applied: 50, unmatched: 0, duplicates: 0, errors: [] });
    assert.deepEqual(seen, [null, '50']);
    assert.equal(store.getCursor(WALLET_A), '51');
    assert.equal(store.getInvoiceByMemo(inv.memoCode).status, 'PAID');
    assert.equal(store.getInvoiceByMemo(inv.memoCode).payments.length, 50);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pagination: overlapping pages and duplicate operation IDs credit once and continue', async () => {
  const dir = tmpDir('sf-hpag-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    const inv = createInvoice(store, {
      customer: 'Overlap Co', amount: '3', asset: 'USDC',
      dueDate: '2026-12-31', receivingWallet: WALLET_A,
    }, { usdcIssuer: USDC_ISSUER });
    const pages = new Map([
      [null, page([
        rec({ token: 1, id: 'op-over-1', memo: inv.memoCode }),
        rec({ token: 2, id: 'op-over-2', memo: inv.memoCode }),
      ], '2')],
      ['2', page([
        // Same operation id on a later page with a different paging token/hash.
        rec({ token: 3, id: 'op-over-2', hash: 'tx-over-replay', memo: inv.memoCode }),
        rec({ token: 4, id: 'op-over-3', memo: inv.memoCode }),
      ], '4')],
      ['4', page([], undefined)],
    ]);
    const seen = [];
    const summary = await withFetch(({ url }) => {
      const cursor = new URL(url).searchParams.get('cursor');
      seen.push(cursor);
      return jsonRes(pages.get(cursor));
    }, () => scanWallets(store, { horizonUrl: 'https://h.example', logger: null }));

    assert.deepEqual(summary, { checked: 4, applied: 3, unmatched: 0, duplicates: 1, errors: [] });
    assert.deepEqual(seen, [null, '2', '4']);
    assert.equal(store.getInvoiceByMemo(inv.memoCode).status, 'PAID');
    assert.equal(store.getInvoiceByMemo(inv.memoCode).receivedAmount, '3.0');
    assert.equal(store.getInvoiceByMemo(inv.memoCode).payments.length, 3);
    assert.equal(store.listPayments().length, 3);
    assert.equal(store.getCursor(WALLET_A), '4');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pagination: a repeated page with no cursor advance stops and old pages never rewind the cursor', async () => {
  const dir = tmpDir('sf-hpag-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    const inv = createInvoice(store, {
      customer: 'Repeat Co', amount: '50', asset: 'USDC',
      dueDate: '2026-12-31', receivingWallet: WALLET_A,
    }, { usdcIssuer: USDC_ISSUER });
    const records = Array.from({ length: 50 }, (_, i) => rec({
      token: i + 1, id: `op-rep-${i + 1}`, memo: inv.memoCode,
    }));
    const repeated = page(records, '50');
    const seen = [];
    const summary = await withFetch(({ url }) => {
      seen.push(new URL(url).searchParams.get('cursor'));
      return jsonRes(repeated); // broken Horizon ignores the cursor
    }, () => scanWallets(store, { horizonUrl: 'https://h.example', logger: null }));

    assert.deepEqual(summary, { checked: 100, applied: 50, unmatched: 0, duplicates: 50, errors: [] });
    assert.deepEqual(seen, [null, '50']);
    assert.equal(store.getCursor(WALLET_A), '50');
    assert.equal(store.getInvoiceByMemo(inv.memoCode).payments.length, 50);
    assert.equal(store.listPayments().length, 50);

    // A stale page must not move an already-advanced cursor backward.
    store.setCursor(WALLET_A, '999');
    let staleCalls = 0;
    const stale = await withFetch(() => {
      staleCalls++;
      return jsonRes(page(records, '50'));
    }, () => scanWallets(store, { horizonUrl: 'https://h.example', logger: null }));
    assert.equal(staleCalls, 1);
    assert.deepEqual(stale, { checked: 50, applied: 0, unmatched: 0, duplicates: 50, errors: [] });
    assert.equal(store.getCursor(WALLET_A), '999');
    assert.equal(store.listPayments().length, 50);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pagination: cyclic/backward next link stops cleanly at the furthest safe cursor', async () => {
  const dir = tmpDir('sf-hpag-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    const inv = createInvoice(store, {
      customer: 'Cycle Co', amount: '2', asset: 'USDC',
      dueDate: '2026-12-31', receivingWallet: WALLET_A,
    }, { usdcIssuer: USDC_ISSUER });
    const pages = new Map([
      [null, page([rec({ token: 1, id: 'op-cyc-1', memo: inv.memoCode })], '1', { relative: true })],
      ['1', page([rec({ token: 2, id: 'op-cyc-2', memo: inv.memoCode })], '1', { relative: true })],
    ]);
    const seen = [];
    const summary = await withFetch(({ url }) => {
      const cursor = new URL(url).searchParams.get('cursor');
      seen.push(cursor);
      return jsonRes(pages.get(cursor));
    }, () => scanWallets(store, { horizonUrl: 'https://h.example', logger: null }));

    assert.deepEqual(summary, { checked: 2, applied: 2, unmatched: 0, duplicates: 0, errors: [] });
    assert.deepEqual(seen, [null, '1']);
    assert.equal(store.getCursor(WALLET_A), '2');
    assert.equal(store.getInvoiceByMemo(inv.memoCode).status, 'PAID');
    assert.equal(store.listPayments().length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pagination: busy wallet rate-limited mid-scan keeps page progress and does not block other wallets', async () => {
  const dir = tmpDir('sf-hpag-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    const invA = createInvoice(store, {
      customer: 'Busy A', amount: '4', asset: 'USDC',
      dueDate: '2026-12-31', receivingWallet: WALLET_A,
    }, { usdcIssuer: USDC_ISSUER });
    const invB = createInvoice(store, {
      customer: 'Quiet B', amount: '1', asset: 'USDC',
      dueDate: '2026-12-31', receivingWallet: WALLET_B,
    }, { usdcIssuer: USDC_ISSUER });

    let attempt = 1;
    const seenA = [];
    const seenB = [];
    const handler = ({ url }) => {
      const u = new URL(url);
      const cursor = u.searchParams.get('cursor');
      if (u.pathname.includes(WALLET_A)) {
        seenA.push(cursor);
        if (cursor === null) {
          return jsonRes(page([
            rec({ token: 1, id: 'op-a-1', memo: invA.memoCode }),
            rec({ token: 2, id: 'op-a-2', memo: invA.memoCode }),
          ], '2'));
        }
        if (cursor === '2' && attempt === 1) {
          return textRes('wallet busy, retry later', { ok: false, status: 429 });
        }
        if (cursor === '2' && attempt === 2) {
          return jsonRes(page([
            rec({ token: 3, id: 'op-a-3', memo: invA.memoCode }),
            rec({ token: 4, id: 'op-a-4', memo: invA.memoCode }),
          ], undefined));
        }
        throw new Error(`unexpected wallet A cursor ${cursor}`);
      }
      seenB.push(cursor);
      if (cursor === null) {
        return jsonRes(page([
          rec({ wallet: WALLET_B, token: 10, id: 'op-b-1', memo: invB.memoCode }),
        ], undefined, { wallet: WALLET_B }));
      }
      if (cursor === '10') return jsonRes(page([], undefined, { wallet: WALLET_B }));
      throw new Error(`unexpected wallet B cursor ${cursor}`);
    };

    const first = await withFetch(handler, () => scanWallets(store, { horizonUrl: 'https://h.example', logger: null }));
    assert.equal(first.errors.length, 1);
    assert.equal(first.errors[0].wallet, WALLET_A);
    assert.match(first.errors[0].message, /Horizon 429/);
    assert.deepEqual(seenA, [null, '2']);
    assert.deepEqual(seenB, [null]);
    assert.equal(first.checked, 3);
    assert.equal(first.applied, 3);
    assert.equal(store.getCursor(WALLET_A), '2');
    assert.equal(store.getCursor(WALLET_B), '10');
    assert.equal(store.getInvoiceByMemo(invA.memoCode).status, 'PARTIAL');
    assert.equal(store.getInvoiceByMemo(invA.memoCode).receivedAmount, '2.0');
    assert.equal(store.getInvoiceByMemo(invB.memoCode).status, 'PAID');

    // Restart from disk: the busy wallet resumes at page 2; nothing is lost or doubled.
    const reloaded = new Store(store.filePath);
    assert.equal(reloaded.getCursor(WALLET_A), '2');
    assert.equal(reloaded.getCursor(WALLET_B), '10');
    assert.equal(reloaded.listPayments().length, 3);
    attempt = 2;
    seenA.length = 0;
    seenB.length = 0;
    const second = await withFetch(handler, () => scanWallets(reloaded, { horizonUrl: 'https://h.example', logger: null }));
    assert.deepEqual(second, { checked: 2, applied: 2, unmatched: 0, duplicates: 0, errors: [] });
    assert.deepEqual(seenA, ['2']);
    assert.deepEqual(seenB, ['10']);
    assert.equal(reloaded.getCursor(WALLET_A), '4');
    assert.equal(reloaded.getCursor(WALLET_B), '10');
    assert.equal(reloaded.getInvoiceByMemo(invA.memoCode).status, 'PAID');
    assert.equal(reloaded.getInvoiceByMemo(invA.memoCode).receivedAmount, '4.0');
    assert.equal(reloaded.getInvoiceByMemo(invA.memoCode).payments.length, 4);
    assert.equal(reloaded.getInvoiceByMemo(invB.memoCode).payments.length, 1);
    assert.equal(reloaded.listPayments().length, 5);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pagination: crash after page apply but before cursor save is restart-safe and idempotent', async () => {
  const dir = tmpDir('sf-hpag-');
  try {
    const store = new Store(path.join(dir, 'store.json'));
    const inv = createInvoice(store, {
      customer: 'Crash Co', amount: '2', asset: 'USDC',
      dueDate: '2026-12-31', receivingWallet: WALLET_A,
    }, { usdcIssuer: USDC_ISSUER });
    const pages = new Map([
      [null, page([rec({ token: 1, id: 'op-crash-1', memo: inv.memoCode })], '1')],
      ['1', page([rec({ token: 2, id: 'op-crash-2', memo: inv.memoCode })], undefined)],
    ]);

    const originalSetCursor = store.setCursor.bind(store);
    let failOnce = true;
    store.setCursor = (wallet, cursor) => {
      if (failOnce) {
        failOnce = false;
        throw new Error('cursor write failed');
      }
      return originalSetCursor(wallet, cursor);
    };

    const firstSeen = [];
    const first = await withFetch(({ url }) => {
      const cursor = new URL(url).searchParams.get('cursor');
      firstSeen.push(cursor);
      return jsonRes(pages.get(cursor));
    }, () => scanWallets(store, { horizonUrl: 'https://h.example', logger: null }));

    assert.equal(first.errors.length, 1);
    assert.match(first.errors[0].message, /cursor write failed/);
    assert.equal(first.applied, 1);
    assert.deepEqual(firstSeen, [null], 'cursor failure stops before fetching page 2');
    assert.equal(store.getInvoiceByMemo(inv.memoCode).status, 'PARTIAL');
    assert.equal(store.getInvoiceByMemo(inv.memoCode).receivedAmount, '1.0');

    // Restart from disk: payment 1 persisted, cursor did not.
    const reloaded = new Store(store.filePath);
    assert.equal(reloaded.getCursor(WALLET_A), null);
    assert.equal(reloaded.listPayments().length, 1);
    assert.equal(reloaded.getInvoiceByMemo(inv.memoCode).status, 'PARTIAL');

    const secondSeen = [];
    const second = await withFetch(({ url }) => {
      const cursor = new URL(url).searchParams.get('cursor');
      secondSeen.push(cursor);
      return jsonRes(pages.get(cursor));
    }, () => scanWallets(reloaded, { horizonUrl: 'https://h.example', logger: null }));

    assert.deepEqual(second, { checked: 2, applied: 1, unmatched: 0, duplicates: 1, errors: [] });
    assert.deepEqual(secondSeen, [null, '1']);
    assert.equal(reloaded.getInvoiceByMemo(inv.memoCode).status, 'PAID');
    assert.equal(reloaded.getInvoiceByMemo(inv.memoCode).receivedAmount, '2.0');
    assert.equal(reloaded.getInvoiceByMemo(inv.memoCode).payments.length, 2);
    assert.equal(reloaded.listPayments().length, 2);
    assert.equal(reloaded.getCursor(WALLET_A), '2');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
