'use strict';
// Dashboard logic: create invoices, list invoices + unmatched, manual scan.
// Plain fetch + DOM, no frameworks.

const $ = (sel) => document.querySelector(sel);

async function api(path, opts) {
  const res = await fetch(path, opts);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || res.statusText);
  return body;
}

function badge(status) {
  return `<span class="badge ${status.toLowerCase()}">${status}</span>`;
}

function fmtWallet(w) {
  return `${w.slice(0, 10)}…${w.slice(-6)}`;
}

function payPageHref(inv) {
  const base = `/pay/${encodeURIComponent(inv.memoCode)}`;
  return inv.privateToken ? `${base}?token=${encodeURIComponent(inv.privateToken)}` : base;
}

function shortfallNote(inv) {
  const code = inv.asset ? inv.asset.code : '';
  if (inv.toleranceApplied) {
    return `<br><small>shortfall ${escapeHtml(inv.shortfallAmount)} ${escapeHtml(code)} within ${escapeHtml(inv.feeTolerance)} tolerance · contract status ${escapeHtml(inv.contractStatus || 'PARTIAL')}</small>`;
  }
  if (inv.status === 'PARTIAL' && inv.shortfallAmount && inv.shortfallAmount !== '0.0') {
    return `<br><small>shortfall ${escapeHtml(inv.shortfallAmount)} ${escapeHtml(code)}</small>`;
  }
  return '';
}

async function refreshInvoices() {
  try {
    const { invoices } = await api('/api/invoices');
    const tbody = $('#invoice-table tbody');
    if (invoices.length === 0) {
      tbody.innerHTML = '<tr><td colspan="8"><em>No invoices yet. Create one above.</em></td></tr>';
      return;
    }
    tbody.innerHTML = invoices.map((inv) => `
      <tr>
        <td class="mono">${inv.memoCode}</td>
        <td>${escapeHtml(inv.customer)}</td>
        <td class="num">${inv.amount} ${inv.asset.code}</td>
        <td class="num">${inv.receivedAmount}</td>
        <td>${badge(inv.status)}${shortfallNote(inv)}</td>
        <td>${inv.dueDate}</td>
        <td><a href="${escapeHtml(payPageHref(inv))}" target="_blank" rel="noopener">/pay/${escapeHtml(inv.memoCode)} ↗</a></td>
        <td>${inv.verifyUrl
          ? `<a href="${escapeHtml(inv.verifyUrl)}" target="_blank" rel="noopener">Verify on Stellar ↗</a>`
          : '<em>not confirmed on-chain</em>'}</td>
      </tr>`).join('');
  } catch (err) {
    $('#scan-msg').textContent = err.message;
  }
}

async function refreshUnmatched() {
  try {
    const { unmatched } = await api('/api/unmatched');
    const tbody = $('#unmatched-table tbody');
    if (unmatched.length === 0) {
      tbody.innerHTML = '<tr><td colspan="4"><em>None</em></td></tr>';
      return;
    }
    tbody.innerHTML = unmatched.map((p) => `
      <tr>
        <td class="mono">${p.txId.slice(0, 16)}…</td>
        <td class="mono">${fmtWallet(p.from)}</td>
        <td class="num">${p.amount} ${p.asset.code}</td>
        <td class="mono">${escapeHtml(p.memo) || '<em>(none)</em>'}</td>
      </tr>`).join('');
  } catch (err) {
    /* non-fatal */
  }
}

async function refreshWallets() {
  const { wallets } = await api('/api/wallets');
  $('#wallet-list').innerHTML = wallets.map((w) => `<li>${w}</li>`).join('')
    || '<li><em>None watched yet.</em></li>';
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

$('#create-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const msg = $('#create-msg');
  msg.className = 'msg';
  msg.textContent = 'Creating…';
  const form = ev.target;
  try {
    const body = Object.fromEntries(new FormData(form).entries());
    const { invoice, privatePayUrl } = await api('/api/invoices', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const link = location.origin + privatePayUrl;
    msg.className = 'msg ok';
    msg.textContent = `Created ${invoice.memoCode}: ${link} `;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = 'Copy link';
    btn.onclick = () => navigator.clipboard.writeText(link);
    msg.appendChild(btn);
    form.reset();
    await Promise.all([refreshInvoices(), refreshWallets()]);
  } catch (err) {
    msg.className = 'msg err';
    msg.textContent = err.message;
  }
});

$('#wallet-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const input = ev.target.wallet;
  try {
    await api('/api/wallets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ wallet: input.value }),
    });
    input.value = '';
    await refreshWallets();
  } catch (err) {
    alert(err.message);
  }
});

$('#scan-btn').addEventListener('click', async (ev) => {
  const btn = ev.target;
  const msg = $('#scan-msg');
  btn.disabled = true;
  msg.textContent = 'Scanning Horizon testnet…';
  try {
    const { summary } = await api('/api/scan', { method: 'POST' });
    msg.textContent = `Checked ${summary.checked} payments · matched ${summary.applied} · unmatched ${summary.unmatched} · duplicates skipped ${summary.duplicates}` +
      (summary.errors.length ? ` · errors: ${summary.errors.length}` : '');
    await Promise.all([refreshInvoices(), refreshUnmatched()]);
  } catch (err) {
    msg.textContent = `Scan failed: ${err.message}`;
  } finally {
    btn.disabled = false;
  }
});

refreshInvoices();
refreshUnmatched();
refreshWallets();
