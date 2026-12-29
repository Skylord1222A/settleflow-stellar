'use strict';
// Horizon watcher. Polls the Stellar TESTNET Horizon server for payments
// into each watched merchant wallet, normalizes them, and feeds them to the
// matching engine. Idempotent: cursors + operation id / paging token dedup
// mean re-polls are safe, while distinct payment operations in one
// transaction are counted separately.
//
// NOTE: read-only. We never build or submit transactions in this scaffold.

const { StrKey } = require('@stellar/stellar-sdk');
const { reconcile, applyReconciliation } = require('./engine');
const {
  operationKeys, hasOperationIdentity, paymentKeys,
} = require('./payment-identity');

// Horizon payment record -> normalized internal payment.
// Pure function; tested with fixtures (no network).
function normalizeHorizonPayment(record) {
  if (!record) throw new Error('missing payment record');
  const type = record.type;
  let to, from, amount, asset;

  if (type === 'payment' || type === 'path_payment_strict_send' || type === 'path_payment_strict_receive') {
    to = record.to;
    from = record.from;
    amount = record.amount; // destination amount for path payments
    if (record.asset_type === 'native') {
      asset = { code: 'XLM' };
    } else {
      asset = { code: record.asset_code, issuer: record.asset_issuer };
    }
  } else if (type === 'account_merge') {
    // account_merge shows up in the payments stream but is not a payment op
    return null;
  } else {
    return null; // create_account etc. - not relevant to invoice matching
  }

  // Memo lives on the transaction, not the payment operation.
  // With ?join=transactions Horizon embeds it under record.transaction.
  let memo = '';
  const tx = record.transaction;
  if (tx) {
    if (typeof tx.memo === 'string') memo = tx.memo;
    else if (tx.memo && typeof tx.memo === 'object') memo = String(tx.memo.value ?? '');
  }

  const payment = {
    txId: record.transaction_hash,
    from,
    to,
    amount: String(amount),
    asset,
    memo,
    ledgerCreatedAt: record.created_at || null,
    pagingToken: record.paging_token,
  };
  const operationId = record.id ?? record.operation_id;
  if (operationId !== undefined && operationId !== null && String(operationId) !== '') {
    payment.operationId = String(operationId);
  }
  return payment;
}

// Fetch one page of payments for a wallet from Horizon.
// Uses the public Horizon REST API with join=transactions so the memo is included.
const PAGE_LIMIT = 50;
const MAX_PAGES_PER_SCAN = 1000;

async function fetchWalletPayments(horizonUrl, wallet, cursor) {
  const url = new URL(`${horizonUrl.replace(/\/$/, '')}/accounts/${wallet}/payments`);
  url.searchParams.set('order', 'asc');
  url.searchParams.set('limit', String(PAGE_LIMIT));
  url.searchParams.set('join', 'transactions');
  if (cursor) url.searchParams.set('cursor', cursor);

  const res = await fetch(url, { headers: { Accept: 'application/hal+json' } });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Horizon ${res.status} for ${wallet}: ${body.slice(0, 200)}`);
  }
  return res.json();
}

function nextPageLink(page, horizonUrl) {
  const next = page?._links?.next;
  const href = typeof next === 'string' ? next : next?.href;
  if (!href) return null;
  try {
    const base = `${String(horizonUrl || 'https://horizon.invalid').replace(/\/$/, '')}/`;
    const cursor = new URL(href, base).searchParams.get('cursor');
    return { cursor: cursor === null || cursor === '' ? null : cursor };
  } catch {
    return null;
  }
}

function comparePagingTokens(a, b) {
  const left = String(a);
  const right = String(b);
  if (/^\d+$/.test(left) && /^\d+$/.test(right)) {
    const x = BigInt(left);
    const y = BigInt(right);
    return x < y ? -1 : x > y ? 1 : 0;
  }
  return left < right ? -1 : left > right ? 1 : 0;
}

function cursorAdvances(current, next) {
  if (next === undefined || next === null || String(next) === '') return false;
  if (current === undefined || current === null || String(current) === '' || current === 'now') return true;
  return comparePagingTokens(current, next) < 0;
}

// Latest payment paging token for a wallet, or null when the wallet has no
// payment history. Used to turn the non-functional Horizon cursor "now" into
// a concrete baseline without replaying old payments.
async function fetchLatestPagingToken(horizonUrl, wallet) {
  const url = new URL(`${horizonUrl.replace(/\/$/, '')}/accounts/${wallet}/payments`);
  url.searchParams.set('order', 'desc');
  url.searchParams.set('limit', '1');
  url.searchParams.set('join', 'transactions');

  const res = await fetch(url, { headers: { Accept: 'application/hal+json' } });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Horizon ${res.status} for ${wallet}: ${body.slice(0, 200)}`);
  }
  const page = await res.json();
  const token = page._embedded?.records?.[0]?.paging_token;
  return token === undefined || token === null || String(token) === '' ? null : String(token);
}

// Establish a concrete starting cursor for a wallet before a known payment is
// submitted. Existing history is skipped; with no history, cursor "0" makes
// the first payment visible to the next ascending scan.
async function ensureWalletBaseline(store, { horizonUrl, wallet }) {
  const current = store.getCursor(wallet);
  if (current && current !== 'now') return current;
  const latest = await fetchLatestPagingToken(horizonUrl, wallet);
  const baseline = latest || '0';
  store.setCursor(wallet, baseline);
  return baseline;
}

// Scan every watched wallet once, reconcile everything new, persist.
// Returns a summary { checked, applied, unmatched, duplicates, errors }.
// When an `attestation` service is supplied, invoices with newly matched
// payments are synced on-chain (registration + payment attestation); failures
// are persisted by the service and retried on later scans, never silently lost.
async function scanWallets(store, { horizonUrl, logger = console, wallets, attestation } = {}) {
  const summary = { checked: 0, applied: 0, unmatched: 0, duplicates: 0, errors: [] };

  for (const wallet of wallets || store.listWallets()) {
    try {
      let cursor = store.getCursor(wallet);
      if (cursor === 'now') {
        cursor = await ensureWalletBaseline(store, { horizonUrl, wallet });
      }

      const visitedCursors = new Set();
      let pages = 0;

      while (true) {
        const requestCursor = cursor || null;
        if (requestCursor !== null) {
          if (visitedCursors.has(String(requestCursor))) break;
          visitedCursors.add(String(requestCursor));
        }

        const page = await fetchWalletPayments(horizonUrl, wallet, requestCursor);
        pages++;
        const records = Array.isArray(page?._embedded?.records) ? page._embedded.records : [];
        if (records.length === 0) break;

        const payments = records
          .map(normalizeHorizonPayment)
          .filter(Boolean);
        summary.checked += payments.length;

        // Skip anything already persisted (matched or unmatched), so re-polls,
        // duplicate operations in one page, and overlapping pages are counted
        // once. Identity is operation id / paging token; txId is only a legacy
        // fallback.
        const knownKeys = new Set();
        const seenTxIds = new Set();
        const legacyTxIds = new Set();
        for (const p of store.listPayments()) {
          for (const k of paymentKeys(p)) knownKeys.add(k);
          if (p.txId !== undefined && p.txId !== null) seenTxIds.add(String(p.txId));
          if (!hasOperationIdentity(p) && p.txId !== undefined && p.txId !== null) {
            legacyTxIds.add(String(p.txId));
          }
        }
        const fresh = [];
        for (const p of payments) {
          const opKeys = operationKeys(p);
          const txId = p.txId === undefined || p.txId === null ? '' : String(p.txId);
          const duplicate = opKeys.length > 0
            ? opKeys.some((k) => knownKeys.has(k)) || legacyTxIds.has(txId)
            : seenTxIds.has(txId);
          if (duplicate) {
            summary.duplicates++;
            continue;
          }
          for (const k of paymentKeys(p)) knownKeys.add(k);
          if (txId) {
            seenTxIds.add(txId);
            if (!hasOperationIdentity(p)) legacyTxIds.add(txId);
          }
          fresh.push(p);
        }

        if (fresh.length > 0) {
          const outcome = reconcile(store.listInvoices(), fresh);
          applyReconciliation(store, outcome);
          summary.applied += outcome.applied.length;
          summary.unmatched += outcome.unmatched.length;
          summary.duplicates += outcome.duplicates.length;

          if (attestation && outcome.applied.length > 0) {
            const memos = [...new Set(outcome.applied.map((p) => p.memo))];
            for (const memo of memos) {
              const invoice = store.getInvoiceByMemo(memo);
              if (!invoice) continue;
              try {
                await attestation.syncInvoice(invoice);
              } catch (err) {
                if (logger) logger.error(`[attest] invoice ${memo}: ${err.message}`);
              }
            }
          }
        }

        // Advance past the last record in the page, even if it was a
        // non-payment operation that normalizeHorizonPayment ignored. Persist
        // only after the page's payments are saved; a crash before this leaves
        // the previous cursor, and retrying is idempotent via operation dedup.
        const lastRecord = records[records.length - 1];
        const lastToken = lastRecord?.paging_token || paymentsLast(payments);
        if (!lastToken || !cursorAdvances(requestCursor, lastToken)) break;
        const advancedCursor = String(lastToken);
        if (store.getCursor(wallet) !== advancedCursor) {
          store.setCursor(wallet, advancedCursor);
        }
        cursor = advancedCursor;

        const nextLink = nextPageLink(page, horizonUrl);
        if (!nextLink) break;
        const nextCursor = nextLink.cursor || advancedCursor;
        if (nextCursor !== advancedCursor) {
          if (!cursorAdvances(advancedCursor, nextCursor)) break;
          if (visitedCursors.has(String(nextCursor))) break;
        }
        if (String(nextCursor) === String(requestCursor)) break;
        if (pages >= MAX_PAGES_PER_SCAN) break;
        cursor = nextCursor;
      }
    } catch (err) {
      summary.errors.push({ wallet, message: err.message });
      if (logger) logger.error(`[horizon] wallet ${wallet}: ${err.message}`);
    }
  }
  return summary;
}

function paymentsLast(payments) {
  return payments.length > 0 ? payments[payments.length - 1].pagingToken : null;
}

function isValidPublicKey(key) {
  return typeof key === 'string' && StrKey.isValidEd25519PublicKey(key);
}

function usdcTrustlineMissingMessage(wallet, issuer) {
  return `Receiving wallet ${wallet} has no testnet USDC trustline for issuer ${issuer}. `
    + `Add the exact USDC trustline (asset code USDC, issuer ${issuer}) to the receiving wallet before paying from Base.`;
}

// Read-only Horizon check for the receiving wallet's USDC trustline. CCTP
// mint_and_forward fails with Contract #13 when the receiver lacks the exact
// issuer trustline, so callers block the Base burn/mint path until this passes.
async function checkUsdcTrustline({
  horizonUrl,
  wallet,
  issuer,
  fetchImpl = fetch,
} = {}) {
  const base = { wallet, assetCode: 'USDC', issuer };
  if (!isValidPublicKey(wallet)) {
    return {
      ...base, checked: false, error: true, ok: false, accountFunded: null, hasTrustline: null,
      message: `Cannot check USDC trustline: invalid receiving wallet ${wallet}.`,
    };
  }
  if (typeof issuer !== 'string' || !issuer.trim()) {
    return {
      ...base, checked: false, error: true, ok: false, accountFunded: null, hasTrustline: null,
      message: 'Cannot check USDC trustline: USDC issuer is not configured.',
    };
  }
  try {
    const url = `${String(horizonUrl || '').replace(/\/$/, '')}/accounts/${encodeURIComponent(wallet)}`;
    const res = await fetchImpl(url, { headers: { Accept: 'application/hal+json' } });
    if (res.status === 404) {
      return {
        ...base, checked: true, error: false, ok: false, accountFunded: false, hasTrustline: false,
        message: usdcTrustlineMissingMessage(wallet, issuer),
      };
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      return {
        ...base, checked: false, error: true, ok: false, accountFunded: null, hasTrustline: null,
        message: `Could not check receiving wallet USDC trustline on Horizon (${res.status}): ${body.slice(0, 160)}`,
      };
    }
    const account = await res.json();
    const hasTrustline = (account.balances || []).some((b) =>
      b
      && b.asset_type !== 'native'
      && b.asset_code === 'USDC'
      && b.asset_issuer === issuer);
    return {
      ...base, checked: true, error: false, ok: hasTrustline, accountFunded: true, hasTrustline,
      message: hasTrustline
        ? `Receiving wallet has the testnet USDC trustline for issuer ${issuer}.`
        : usdcTrustlineMissingMessage(wallet, issuer),
    };
  } catch (err) {
    return {
      ...base, checked: false, error: true, ok: false, accountFunded: null, hasTrustline: null,
      message: `Could not check receiving wallet USDC trustline on Horizon: ${err && err.message ? err.message : err}`,
    };
  }
}

module.exports = {
  normalizeHorizonPayment,
  fetchWalletPayments,
  fetchLatestPagingToken,
  ensureWalletBaseline,
  scanWallets,
  isValidPublicKey,
  usdcTrustlineMissingMessage,
  checkUsdcTrustline,
};
