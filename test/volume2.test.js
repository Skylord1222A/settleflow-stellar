'use strict';
// Offline tests for the Volume 2 live-proof planners and outcome mixes:
// 200 Stellar payments (PAID/PARTIAL/OVERPAID/UNMATCHED) and 20 CCTP V2
// Base Sepolia -> Stellar cases. Pure planner + deterministic engine simulation;
// no network, no secrets, no live proof files required.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const volume2 = require('../scripts/run-volume2');
const crosschain2 = require('../scripts/run-crosschain-volume2');
const evm = require('../scripts/lib/cctp-evm');
const { Store } = require('../server/store');
const { createInvoice } = require('../server/invoices');
const { reconcile, applyReconciliation } = require('../server/engine');
const { fromStroops } = require('../server/money');

const USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const USDC = { code: 'USDC', issuer: USDC_ISSUER };
const MERCHANT1 = 'GAKDEMUODSWEDDC65BH3EGAEAU6X6V6CGYS36VWOIY6FIQFEB4U5XCQK';
const MERCHANT2 = 'GBGZID6BWPKMW2S46JSAJAL5IIF5TFOO5O7EGRLZ33C6U3GTER5RJRZH';
const PAYER = 'GBTEHTVE3AVMIGEMFL5QAKGFBURXTIJTG6XLHWMKO3CJ7FX3WXGIPR2E';

function tmpStore(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return { dir, store: new Store(path.join(dir, 'store.json')) };
}

test('volume2 planner: deterministic 200-case mix within 0.05-0.09 USDC and totals', () => {
  const a = volume2.planCases(volume2.SEED);
  const b = volume2.planCases(volume2.SEED);
  assert.deepEqual(a, b);
  assert.equal(a.length, 200);
  assert.deepEqual(a.map((c) => c.index), Array.from({ length: 200 }, (_, i) => i));

  const seenKinds = new Set(a.map((c) => c.kind));
  assert.deepEqual([...seenKinds].sort(), [...volume2.KIND_ORDER].sort());
  const expectedByKind = {
    exact: 'PAID', 'multi-wallet': 'PAID', partial: 'PARTIAL', over: 'OVERPAID', 'wrong-memo': 'UNMATCHED',
  };
  for (const c of a) {
    assert.equal(c.expected, expectedByKind[c.kind]);
    assert.ok(c.amountStroops >= 500_000n && c.amountStroops <= 900_000n, `${c.index}: ${c.amountStroops}`);
    assert.equal(c.amount, fromStroops(c.amountStroops));
    assert.equal(c.merchant, c.kind === 'multi-wallet' ? 'MERCHANT2' : 'MERCHANT1');
  }

  const s = volume2.planSummary(a);
  assert.equal(s.caseCount, 200);
  assert.deepEqual(s.kindCounts, {
    exact: 80, 'multi-wallet': 20, partial: 40, over: 30, 'wrong-memo': 30,
  });
  assert.deepEqual(s.statusCounts, { PAID: 100, PARTIAL: 40, OVERPAID: 30, UNMATCHED: 30 });
  assert.equal(s.totalStroops, 141487061n);
  assert.equal(s.totalUsdc, '14.1487061');

  // different seed changes amounts but not the mix
  const other = volume2.planSummary(volume2.planCases(volume2.SEED + 1));
  assert.equal(other.caseCount, 200);
  assert.deepEqual(other.statusCounts, s.statusCounts);
  assert.notEqual(other.totalStroops, s.totalStroops);
});

test('volume2 planner: 200 simulated payments reconcile to exact status mix, once', () => {
  const { dir, store } = tmpStore('sf-vol2-plan-');
  try {
    const cases = volume2.planCases(volume2.SEED);
    const payments = [];
    for (const c of cases) {
      const receivingWallet = c.merchant === 'MERCHANT2' ? MERCHANT2 : MERCHANT1;
      let invoiceAmount;
      if (c.kind === 'partial' || c.kind === 'wrong-memo') invoiceAmount = '0.5';
      else if (c.kind === 'over') invoiceAmount = '0.02';
      else invoiceAmount = c.amount;
      const inv = createInvoice(store, {
        customer: `Sim ${c.kind} ${c.index}`,
        amount: invoiceAmount,
        asset: 'USDC',
        dueDate: '2027-01-15',
        receivingWallet,
      }, { usdcIssuer: USDC_ISSUER });
      const memo = c.kind === 'wrong-memo' ? `SF-WRG${String(c.index).padStart(3, '0')}` : inv.memoCode;
      if (c.kind === 'wrong-memo') assert.notEqual(memo, inv.memoCode);
      payments.push({
        txId: `tx-vol2-sim-${c.index}`,
        from: PAYER,
        to: receivingWallet,
        amount: c.amount,
        asset: USDC,
        memo,
        ledgerCreatedAt: null,
      });
      c.invoice = inv;
      c.memo = memo;
    }

    const outcome = reconcile(store.listInvoices(), payments);
    assert.equal(outcome.applied.length, 170);
    assert.equal(outcome.unmatched.length, 30);
    assert.equal(outcome.duplicates.length, 0);
    applyReconciliation(store, outcome);

    const statusCounts = {};
    for (const inv of store.listInvoices()) {
      statusCounts[inv.status] = (statusCounts[inv.status] || 0) + 1;
    }
    assert.deepEqual(statusCounts, { PAID: 100, PARTIAL: 40, OVERPAID: 30, UNPAID: 30 });

    for (const c of cases) {
      const live = store.getInvoiceByMemo(c.invoice.memoCode);
      if (c.kind === 'wrong-memo') {
        assert.equal(live.status, 'UNPAID');
        assert.equal(live.payments.length, 0);
      } else {
        assert.equal(live.status, c.expected, `case ${c.index} ${c.kind}`);
        assert.equal(live.payments.length, 1);
        assert.equal(live.receivedAmount, c.amount);
      }
    }
    const unmatched = store.listPayments().filter((p) => store.listUnmatchedTxIds().includes(p.txId));
    assert.equal(unmatched.length, 30);
    assert.ok(unmatched.every((p) => p.memo.startsWith('SF-WRG')));

    // Watcher-level re-scan: all 200 txIds are already persisted, so nothing
    // fresh reaches the engine and statuses stay unchanged.
    const known = new Set(store.listPayments().map((p) => p.txId));
    const fresh = payments.filter((p) => !known.has(p.txId));
    assert.equal(fresh.length, 0);
    const again = reconcile(store.listInvoices(), fresh);
    assert.equal(again.applied.length, 0);
    assert.equal(again.unmatched.length, 0);
    assert.equal(again.duplicates.length, 0);
    applyReconciliation(store, again);
    const after = {};
    for (const inv of store.listInvoices()) after[inv.status] = (after[inv.status] || 0) + 1;
    assert.deepEqual(after, statusCounts);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('crosschain2 planner: deterministic 20-case mix, burn units and unique wrong memos', () => {
  const a = crosschain2.planCrosschainCases();
  const b = crosschain2.planCrosschainCases();
  assert.deepEqual(a, b);
  assert.equal(a.length, 20);
  assert.deepEqual(a.map((c) => c.index), Array.from({ length: 20 }, (_, i) => i));

  const s = crosschain2.planSummary(a);
  assert.equal(s.caseCount, 20);
  assert.deepEqual(s.kindCounts, { exact: 8, partial: 4, over: 4, 'wrong-memo': 4 });
  assert.deepEqual(s.statusCounts, { PAID: 8, PARTIAL: 4, OVERPAID: 4, UNMATCHED: 4 });
  assert.equal(s.totalBurnUnits, '1450000');
  assert.equal(s.totalBurnUsdc, '1.450000');

  const expectedByKind = {
    exact: 'PAID', partial: 'PARTIAL', over: 'OVERPAID', 'wrong-memo': 'UNMATCHED',
  };
  const wrongMemos = new Set();
  const exactUnits = [];
  for (const c of a) {
    assert.equal(c.expected, expectedByKind[c.kind]);
    assert.ok(c.burnUnits > 0n);
    const { protocolFee, maxFee } = evm.calculateFastFee(c.burnUnits, 1.3);
    assert.ok(maxFee < c.burnUnits, `maxFee ${maxFee} >= burn ${c.burnUnits}`);
    assert.ok(protocolFee < c.burnUnits);
    if (c.kind === 'exact') {
      assert.equal(c.invoiceAmount, null);
      exactUnits.push(c.burnUnits);
    } else if (c.kind === 'partial') {
      assert.equal(c.invoiceAmount, '0.2');
    } else if (c.kind === 'over') {
      assert.equal(c.invoiceAmount, '0.05');
    } else {
      assert.equal(c.invoiceAmount, '0.5');
      assert.match(c.wrongMemo, /^SF-[A-Z2-9]{6}$/);
      wrongMemos.add(c.wrongMemo);
    }
  }
  assert.equal(wrongMemos.size, 4);
  assert.equal(new Set(exactUnits.map(String)).size, 8);
});

test('crosschain2 planner: simulated net-minted amounts produce exact status mix', () => {
  const { dir, store } = tmpStore('sf-cctp2-plan-');
  try {
    const cases = crosschain2.planCrosschainCases();
    const payments = [];
    for (const c of cases) {
      const { protocolFee } = evm.calculateFastFee(c.burnUnits, 1.3);
      const net = c.burnUnits - protocolFee;
      assert.ok(net > 0n);
      const credited = fromStroops(net * 10n);
      const invoiceAmount = c.kind === 'exact' ? credited : c.invoiceAmount;
      const inv = createInvoice(store, {
        customer: `CCTP sim ${c.kind} ${c.index}`,
        amount: invoiceAmount,
        asset: 'USDC',
        dueDate: '2027-01-15',
        receivingWallet: MERCHANT1,
      }, { usdcIssuer: USDC_ISSUER });
      const memo = c.kind === 'wrong-memo' ? c.wrongMemo : inv.memoCode;
      payments.push({
        txId: `0x${String(c.index + 1).padStart(64, '0')}`,
        from: 'base-sepolia:0x0000000000000000000000000000000000000001',
        to: MERCHANT1,
        amount: credited,
        asset: USDC,
        memo,
        ledgerCreatedAt: null,
      });
      c.invoice = inv;
    }

    const outcome = reconcile(store.listInvoices(), payments);
    assert.equal(outcome.applied.length, 16);
    assert.equal(outcome.unmatched.length, 4);
    assert.equal(outcome.duplicates.length, 0);
    applyReconciliation(store, outcome);

    for (const c of cases) {
      const live = store.getInvoiceByMemo(c.invoice.memoCode);
      if (c.kind === 'wrong-memo') {
        assert.equal(live.status, 'UNPAID');
      } else {
        assert.equal(live.status, c.expected, `case ${c.index} ${c.kind}`);
        assert.equal(live.payments.length, 1);
      }
    }
    const unmatched = store.listPayments().filter((p) => store.listUnmatchedTxIds().includes(p.txId));
    assert.equal(unmatched.length, 4);
    assert.deepEqual(unmatched.map((p) => p.memo).sort(), ['SF-WRONGQ', 'SF-WRONGR', 'SF-WRONGS', 'SF-WRONGT']);

    const known = new Set(store.listPayments().map((p) => p.txId));
    const fresh = payments.filter((p) => !known.has(p.txId));
    assert.equal(fresh.length, 0);
    const again = reconcile(store.listInvoices(), fresh);
    assert.equal(again.applied.length, 0);
    assert.equal(again.unmatched.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
