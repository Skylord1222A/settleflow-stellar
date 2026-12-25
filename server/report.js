'use strict';
// Settlement reports: JSON, CSV, and printable HTML.
// Deterministic snapshot of invoice reconciliation state.

function buildReport(invoices, unmatchedPayments = []) {
  const list = Array.isArray(invoices) ? invoices : [];
  const unmatched = Array.isArray(unmatchedPayments) ? unmatchedPayments : [];
  const totals = { UNPAID: 0, PARTIAL: 0, PAID: 0, OVERPAID: 0 };
  for (const inv of list) {
    if (totals[inv.status] !== undefined) totals[inv.status]++;
  }
  return {
    generatedAt: new Date().toISOString(),
    summary: {
      invoiceCount: list.length,
      totals,
      unmatchedPaymentCount: unmatched.length,
    },
    invoices: list.map(toReportInvoice),
    unmatchedPayments: unmatched,
    notes: [
      'Stellar TESTNET data only. Not mainnet. No real funds.',
      'Rule-based deterministic matching (memo + asset + wallet). Not AI.',
      'Fee tolerance is off-chain only; the Soroban contract derives status strictly from the received amount.',
    ],
  };
}

function toReportInvoice(inv) {
  const payments = Array.isArray(inv.payments) ? inv.payments : [];
  const manual = Array.isArray(inv.manualResolutions) ? inv.manualResolutions : [];
  const out = {
    memoCode: inv.memoCode,
    customer: inv.customer,
    amount: inv.amount,
    asset: inv.asset.code,
    receivingWallet: inv.receivingWallet,
    dueDate: inv.dueDate,
    status: inv.status,
    receivedAmount: inv.receivedAmount,
    feeTolerance: inv.feeTolerance ?? '0.0',
    shortfallAmount: inv.shortfallAmount ?? '0.0',
    toleranceApplied: Boolean(inv.toleranceApplied),
    contractStatus: inv.contractStatus || inv.status,
    paymentCount: payments.length,
    payments: payments.map((p) => {
      const row = {
        txId: p.txId,
        from: p.from,
        amount: p.amount,
        ledgerCreatedAt: p.ledgerCreatedAt,
      };
      if (p.resolvedManually) {
        row.resolvedManually = true;
        if (p.manualResolutionId) row.manualResolutionId = p.manualResolutionId;
      }
      return row;
    }),
  };
  if (manual.length > 0) {
    out.resolvedManually = true;
    out.resolutionLabel = 'resolved manually';
    out.manualResolutions = manual.map((r) => ({
      id: r.id,
      label: 'resolved manually',
      invoiceMemoCode: inv.memoCode,
      originalMemo: r.originalMemo,
      note: r.note,
      txId: r.txId,
      paymentKey: r.paymentKey,
      status: r.status,
      confirmedAt: r.confirmedAt,
      suggestionScore: r.suggestionScore,
      suggestionReasons: r.suggestionReasons,
      attestationStatus: r.attestationStatus,
      attestationTxHash: r.attestationTxHash,
    }));
  }
  return out;
}

const CSV_HEADER = [
  'memo_code', 'customer', 'amount', 'asset', 'status', 'received_amount',
  'payment_count', 'due_date', 'receiving_wallet', 'payment_tx_hashes',
  'resolution_label', 'original_memo', 'resolution_note',
];

function csvEscape(value) {
  let s = String(value ?? '');
  // Neutralize spreadsheet formula injection for untrusted text fields.
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function buildCsv(invoices) {
  const lines = [CSV_HEADER.join(',')];
  for (const inv of Array.isArray(invoices) ? invoices : []) {
    const payments = Array.isArray(inv.payments) ? inv.payments : [];
    const manual = Array.isArray(inv.manualResolutions) ? inv.manualResolutions : [];
    const paymentHashes = payments
      .map((p) => (p && p.txId !== undefined && p.txId !== null ? String(p.txId) : ''))
      .filter((txId) => txId !== '')
      .join(';');
    lines.push([
      inv.memoCode, inv.customer, inv.amount, inv.asset.code, inv.status,
      inv.receivedAmount, payments.length, inv.dueDate, inv.receivingWallet,
      paymentHashes,
      manual.length ? 'resolved manually' : '',
      manual.map((r) => r.originalMemo || '').join(';'),
      manual.map((r) => r.note || '').join(';'),
    ].map(csvEscape).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildHtml(report) {
  const shortfallNote = (inv) => {
    if (inv.toleranceApplied) {
      return `<div class="meta">shortfall ${esc(inv.shortfallAmount)} ${esc(inv.asset)} within ${esc(inv.feeTolerance)} fee tolerance; on-chain contract status: ${esc(inv.contractStatus)}</div>`;
    }
    if (inv.status === 'PARTIAL' && inv.shortfallAmount && inv.shortfallAmount !== '0.0') {
      return `<div class="meta">shortfall ${esc(inv.shortfallAmount)} ${esc(inv.asset)}</div>`;
    }
    return '';
  };
  const manualNote = (inv) => {
    const manual = Array.isArray(inv.manualResolutions) ? inv.manualResolutions : [];
    if (manual.length === 0) return '';
    return manual.map((r) => `<div class="meta manual">resolved manually: original memo ${esc(r.originalMemo || '(none)')}, corrected invoice ${esc(inv.memoCode)}, tx ${esc(r.txId)}, note ${esc(r.note || '(none)')}</div>`).join('');
  };
  const rows = report.invoices.map((inv) => `
      <tr>
        <td class="mono">${esc(inv.memoCode)}</td>
        <td>${esc(inv.customer)}</td>
        <td class="num">${esc(inv.amount)} ${esc(inv.asset)}</td>
        <td class="num">${esc(inv.receivedAmount)}</td>
        <td><span class="badge ${esc(inv.status.toLowerCase())}">${esc(inv.status)}</span>${shortfallNote(inv)}${manualNote(inv)}</td>
        <td class="num">${esc(inv.paymentCount)}</td>
        <td>${esc(inv.dueDate)}</td>
      </tr>`).join('');

  const unmatchedRows = report.unmatchedPayments.map((p) => `
      <tr>
        <td class="mono">${esc(p.txId?.slice(0, 16))}...</td>
        <td class="mono">${esc(p.from?.slice(0, 8))}...</td>
        <td class="num">${esc(p.amount)} ${esc(p.asset?.code)}</td>
        <td class="mono">${esc(p.memo) || '<em>(none)</em>'}</td>
      </tr>`).join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>SettleFlow Settlement Report</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 2rem; color: #1a1a2e; }
  h1 { font-size: 1.4rem; }
  table { border-collapse: collapse; width: 100%; margin-top: 1rem; }
  th, td { border: 1px solid #ddd; padding: 0.45rem 0.6rem; text-align: left; font-size: 0.85rem; }
  th { background: #f4f5fb; }
  .num { text-align: right; font-variant-numeric: tabular-nums; }
  .mono { font-family: ui-monospace, monospace; }
  .badge { padding: 0.1rem 0.5rem; border-radius: 999px; font-size: 0.75rem; font-weight: 600; }
  .paid { background: #d4f5e2; color: #116639; }
  .partial { background: #fff3cd; color: #8a6d00; }
  .overpaid { background: #fde2d4; color: #a0410e; }
  .unpaid { background: #e9e9f2; color: #444; }
  .meta { color: #666; font-size: 0.8rem; }
  @media (max-width: 720px) {
    body { margin: 1rem; }
    h1 { font-size: 1.2rem; }
    table { display: block; overflow-x: auto; white-space: nowrap; }
  }
  @media print { .noprint { display: none; } }
</style>
</head>
<body>
  <h1>SettleFlow &mdash; Settlement Report</h1>
  <p class="meta">Generated ${esc(report.generatedAt)} &middot; Stellar testnet &middot;
     deterministic rule-based matching (not AI)</p>
  <p class="meta">${report.summary.invoiceCount} invoices &middot;
     ${report.summary.totals.PAID} paid, ${report.summary.totals.PARTIAL} partial,
     ${report.summary.totals.OVERPAID} overpaid, ${report.summary.totals.UNPAID} unpaid &middot;
     ${report.summary.unmatchedPaymentCount} unmatched payments</p>
  <table>
    <thead><tr>
      <th>Memo</th><th>Customer</th><th>Amount</th><th>Received</th>
      <th>Status</th><th>Payments</th><th>Due</th>
    </tr></thead>
    <tbody>${rows || '<tr><td colspan="7"><em>No invoices yet.</em></td></tr>'}</tbody>
  </table>
  ${report.unmatchedPayments.length ? `
  <h2>Unmatched payments</h2>
  <table>
    <thead><tr><th>Tx</th><th>From</th><th>Amount</th><th>Memo</th></tr></thead>
    <tbody>${unmatchedRows}</tbody>
  </table>` : ''}
  <p class="meta noprint">Honest limits: testnet only, 4 completed trials (all role-only; 2 phone, 1 laptop Varial extension, 1 cross-chain Base Sepolia + Stellar testnet), zero paying users, zero revenue.
     Pricing hypotheses ($5–9/$19/$49) are unvalidated. See /pricing.</p>
</body>
</html>`;
}

module.exports = { buildReport, buildCsv, buildHtml };
