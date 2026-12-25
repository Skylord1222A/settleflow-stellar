'use strict';
// Dashboard logic: create invoices, list invoices + unmatched, manual scan,
// and safe merchant resolution of unmatched payments. Plain fetch + DOM.

const $ = (sel) => document.querySelector(sel);
let hostedDemoMode = false;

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

function paymentKeyOf(p) {
  if (p && p.operationId !== undefined && p.operationId !== null && String(p.operationId) !== '') {
    return `op:${p.operationId}`;
  }
  if (p && p.pagingToken !== undefined && p.pagingToken !== null && String(p.pagingToken) !== '') {
    return `op:${p.pagingToken}`;
  }
  return String(p && p.txId ? p.txId : '');
}

function newIdempotencyKey(prefix) {
  return `${prefix || 'op'}-${Date.now()}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}

function manualNote(inv) {
  const manual = Array.isArray(inv.manualResolutions) ? inv.manualResolutions : [];
  if (manual.length === 0) return '';
  return manual.map((r) => {
    const att = r.attestation || {};
    const attStatus = att.status || 'NOT_QUEUED';
    const verify = att.status === 'CONFIRMED' && att.verifyUrl
      ? ` · <a href="${escapeHtml(att.verifyUrl)}" target="_blank" rel="noopener">Verify on Stellar ↗</a>`
      : '';
    const undo = r.canUndo
      ? ` <button type="button" class="undo-resolution" data-resolution-id="${escapeHtml(r.id)}">Undo resolution</button>`
      : (r.undoBlockedReason ? ` <small class="muted">Undo blocked: ${escapeHtml(r.undoBlockedReason)}</small>` : '');
    return `<br><small class="manual-note">resolved manually · original memo ${escapeHtml(r.originalMemo || '(none)')} · note ${escapeHtml(r.note || '(none)')} · tx ${escapeHtml(r.txId)} · attestation: ${escapeHtml(attStatus)}${verify}</small>${undo}`;
  }).join('');
}

function manualVerifyUrl(inv) {
  const manual = Array.isArray(inv.manualResolutions) ? inv.manualResolutions : [];
  const confirmed = manual.find((r) => r && r.attestation
    && r.attestation.status === 'CONFIRMED' && r.attestation.verifyUrl);
  return confirmed ? confirmed.attestation.verifyUrl : null;
}

function hasHorizonPayment(inv) {
  if (!inv || typeof inv !== 'object') return false;
  if (inv.status === 'PARTIAL' || inv.status === 'PAID' || inv.status === 'OVERPAID') return true;
  if (Array.isArray(inv.payments) && inv.payments.length > 0) return true;
  const received = inv.receivedAmount === undefined || inv.receivedAmount === null
    ? ''
    : String(inv.receivedAmount).trim();
  return received !== '' && received !== '0' && received !== '0.0' && !/^0+(\.0+)?$/.test(received);
}

function attestationCell(inv, verifyUrl) {
  if (verifyUrl) {
    return `<a href="${verifyUrl}" target="_blank" rel="noopener">Verify attestation on Stellar ↗</a>`;
  }
  const label = hasHorizonPayment(inv)
    ? 'Payment on Horizon · Soroban attestation not submitted'
    : 'No payment on Horizon · Soroban attestation not submitted';
  return `<em>${label}</em>`;
}

async function fetchTrustlineWarnings(invoices) {
  const wallets = [...new Set(invoices
    .filter((inv) => inv && inv.asset && inv.asset.code === 'USDC' && inv.receivingWallet)
    .map((inv) => inv.receivingWallet))];
  const warnings = new Map();
  await Promise.all(wallets.map(async (wallet) => {
    try {
      const res = await fetch(`/api/trustline?wallet=${encodeURIComponent(wallet)}`);
      const body = await res.json().catch(() => ({}));
      const status = body && body.trustline;
      if (status && (status.hasTrustline === false || status.error)) warnings.set(wallet, status);
    } catch { /* trustline warning is best-effort and must not break the dashboard */ }
  }));
  return warnings;
}

function trustlineNote(inv, status) {
  if (!status || !inv.asset || inv.asset.code !== 'USDC') return '';
  if (status.error) {
    return '<br><small class="trustline-warning">⚠ Could not verify USDC trustline on receiving wallet</small>';
  }
  return '<br><small class="trustline-warning">⚠ USDC trustline missing on receiving wallet — add asset code USDC, issuer '
    + `${escapeHtml(status.issuer || '')} before paying from Base</small>`;
}

async function refreshInvoices() {
  try {
    const { invoices } = await api('/api/invoices');
    const tbody = $('#invoice-table tbody');
    if (invoices.length === 0) {
      tbody.innerHTML = '<tr><td colspan="8"><em>No invoices yet. Create one above.</em></td></tr>';
      return;
    }
    const trustlineWarnings = await fetchTrustlineWarnings(invoices);
    tbody.innerHTML = invoices.map((inv) => {
      const manualUrl = manualVerifyUrl(inv);
      const verifyUrl = inv.verifyUrl
        ? escapeHtml(inv.verifyUrl)
        : (manualUrl ? escapeHtml(manualUrl) : '');
      return `
      <tr>
        <td class="mono">${inv.memoCode}</td>
        <td>${escapeHtml(inv.customer)}</td>
        <td class="num">${inv.amount} ${inv.asset.code}</td>
        <td class="num">${inv.receivedAmount}</td>
        <td>${badge(inv.status)}${shortfallNote(inv)}${manualNote(inv)}${trustlineNote(inv, trustlineWarnings.get(inv.receivingWallet))}</td>
        <td>${inv.dueDate}</td>
        <td><a href="${escapeHtml(payPageHref(inv))}" target="_blank" rel="noopener">/pay/${escapeHtml(inv.memoCode)} ↗</a></td>
        <td>${attestationCell(inv, verifyUrl)}</td>
      </tr>`;
    }).join('');
  } catch (err) {
    $('#scan-msg').textContent = err.message;
  }
}

function renderSuggestionHtml(suggestions) {
  const list = Array.isArray(suggestions) ? suggestions : [];
  return list.map((s) => {
    const reasons = Array.isArray(s.reasons) ? s.reasons.join('; ') : '';
    const code = s.asset && s.asset.code ? s.asset.code : '';
    return `<div class="suggestion"><strong>${escapeHtml(s.invoiceMemoCode)}</strong> · score ${escapeHtml(s.score)}<br><small>${escapeHtml(reasons)}</small><br><small>Projected: ${escapeHtml(s.projectedStatus)} · remaining ${escapeHtml(s.projectedRemainingBalance)} ${escapeHtml(code)}</small></div>`;
  }).join('');
}

function renderResolveBox(p, key, data) {
  const suggestions = Array.isArray(data && data.suggestions) ? data.suggestions : [];
  const ambiguous = Boolean(data && data.ambiguous);
  const warning = data && data.warning ? String(data.warning) : '';
  const warningHtml = ambiguous && warning
    ? `<div class="warning resolve-warning">${escapeHtml(warning)}</div>`
    : '';
  const seededLabel = p.seededCopyLabel
    ? `<p class="meta">${escapeHtml(p.seededCopyLabel)}</p>`
    : '';
  if (suggestions.length === 0) {
    return `<div class="resolve-box" data-payment-key="${escapeHtml(key)}">
      ${seededLabel}
      ${warningHtml}
      <p class="meta">No eligible unpaid invoice matches this receiving wallet and asset.</p>
    </div>`;
  }
  const options = suggestions.map((s) => {
    const attrs = [
      `data-projected-status="${escapeHtml(s.projectedStatus)}"`,
      `data-projected-contract="${escapeHtml(s.projectedContractStatus)}"`,
      `data-projected-received="${escapeHtml(s.projectedReceivedAmount)}"`,
      `data-projected-remaining="${escapeHtml(s.projectedRemainingBalance)}"`,
      `data-projected-tolerance="${s.projectedToleranceApplied ? '1' : '0'}"`,
    ].join(' ');
    return `<option value="${escapeHtml(s.invoiceMemoCode)}" ${attrs}>${escapeHtml(s.invoiceMemoCode)} — score ${escapeHtml(s.score)}</option>`;
  }).join('');
  return `<div class="resolve-box" data-payment-key="${escapeHtml(key)}">
    ${seededLabel}
    ${warningHtml}
    <div class="suggestion-list">${renderSuggestionHtml(suggestions)}</div>
    <label>Select invoice to credit
      <select class="resolve-select">
        <option value="">Choose an invoice…</option>
        ${options}
      </select>
    </label>
    <p class="resolve-preview meta">Select an invoice to see the exact resulting status and remaining balance.</p>
    <label>Merchant note (optional)
      <input class="resolve-note" maxlength="500" placeholder="e.g. Client paid with a typo memo">
    </label>
    <p class="warning">On-chain attestation cannot be erased once submitted or confirmed. Undo is only available before attestation is submitted or confirmed.</p>
    <button type="button" class="resolve-confirm" disabled>Confirm resolution</button>
    <span class="resolve-msg msg" role="status"></span>
  </div>`;
}

async function refreshUnmatched() {
  try {
    const { unmatched } = await api('/api/unmatched');
    const tbody = $('#unmatched-table tbody');
    if (unmatched.length === 0) {
      tbody.innerHTML = '<tr><td colspan="4"><em>None</em></td></tr>';
      return;
    }
    const rows = await Promise.all(unmatched.map(async (p) => {
      const key = paymentKeyOf(p);
      let suggestionData = null;
      try {
        suggestionData = await api(`/api/unmatched/${encodeURIComponent(key)}/suggestions`);
      } catch (err) {
        suggestionData = { suggestions: [], ambiguous: false, warning: err.message };
      }
      return `
      <tr>
        <td class="mono">${escapeHtml(String(p.txId || '').slice(0, 16))}…</td>
        <td class="mono">${escapeHtml(fmtWallet(p.from))}</td>
        <td class="num">${escapeHtml(p.amount)} ${escapeHtml(p.asset && p.asset.code)}</td>
        <td class="mono">${escapeHtml(p.memo) || '<em>(none)</em>'}</td>
      </tr>
      <tr class="resolve-row"><td colspan="4">${renderResolveBox(p, key, suggestionData)}</td></tr>`;
    }));
    tbody.innerHTML = rows.join('');
  } catch (err) {
    /* non-fatal */
  }
}

async function refreshWallets() {
  const { wallets } = await api('/api/wallets');
  $('#wallet-list').innerHTML = wallets.map((w) => `<li>${w}</li>`).join('')
    || '<li><em>None watched yet.</em></li>';
}

async function refreshDemoStatus() {
  const btn = $('#reset-demo-btn');
  if (!btn) return;
  try {
    const { demo } = await api('/api/demo/status');
    hostedDemoMode = Boolean(demo);
    if (demo) {
      if (btn.hidden !== undefined) btn.hidden = false;
      else if (btn.style) btn.style.display = '';
    }
  } catch {
    hostedDemoMode = false;
    /* demo controls unavailable */
  }
}

function resolutionSavedMessage(resolution) {
  const status = resolution && resolution.attestation && resolution.attestation.status
    ? resolution.attestation.status
    : 'NOT_QUEUED';
  if (status === 'NOT_QUEUED') {
    return hostedDemoMode
      ? 'Resolution saved. On-chain attestation not queued on hosted demo; no second action needed.'
      : 'Resolution saved. On-chain attestation not queued; no second action needed.';
  }
  if (status === 'CONFIRMED') {
    return 'Resolution saved and complete. On-chain attestation confirmed.';
  }
  if (status === 'FAILED') {
    return 'Resolution saved and complete. On-chain attestation failed; no second action needed for off-chain settlement.';
  }
  return `Resolution saved and complete. On-chain attestation status: ${status}.`;
}

function updateResolveStatus(text, kind) {
  const el = $('#resolve-status');
  if (!el) return;
  el.className = kind === 'err' ? 'msg err' : 'msg ok';
  el.textContent = text;
}

function updateResolvePreview(box) {
  if (!box || !box.querySelector) return;
  const select = box.querySelector('.resolve-select');
  const preview = box.querySelector('.resolve-preview');
  const btn = box.querySelector('.resolve-confirm');
  box.dataset.idempotencyKey = '';
  const opt = select && select.options && select.selectedIndex >= 0
    ? select.options[select.selectedIndex]
    : null;
  const memo = select ? select.value : '';
  if (!memo || !opt) {
    if (preview) preview.textContent = 'Select an invoice to see the exact resulting status and remaining balance.';
    if (btn) btn.disabled = true;
    return;
  }
  const status = opt.getAttribute('data-projected-status') || '';
  const contract = opt.getAttribute('data-projected-contract') || '';
  const received = opt.getAttribute('data-projected-received') || '';
  const remaining = opt.getAttribute('data-projected-remaining') || '';
  const tol = opt.getAttribute('data-projected-tolerance') === '1';
  if (preview) {
    preview.textContent = `Resulting status: ${status} (contract: ${contract}) · received ${received} · remaining balance ${remaining}`
      + (tol ? ' · tolerance applied (shortfall within off-chain fee tolerance)' : '');
  }
  if (btn) btn.disabled = false;
}

function setupResolutionEvents() {
  const unmatchedBody = $('#unmatched-table tbody');
  if (unmatchedBody && unmatchedBody.addEventListener) {
    unmatchedBody.addEventListener('change', (ev) => {
      const target = ev.target;
      if (!target || !target.closest) return;
      const select = target.closest('.resolve-select');
      if (select) updateResolvePreview(select.closest('.resolve-box'));
    });
    unmatchedBody.addEventListener('click', async (ev) => {
      const target = ev.target;
      if (!target || !target.closest) return;
      const btn = target.closest('.resolve-confirm');
      if (!btn) return;
      const box = btn.closest('.resolve-box');
      if (!box || box.dataset.busy === '1') return;
      const select = box.querySelector ? box.querySelector('.resolve-select') : null;
      const noteInput = box.querySelector ? box.querySelector('.resolve-note') : null;
      const msg = box.querySelector ? box.querySelector('.resolve-msg') : null;
      const memo = select ? select.value : '';
      if (!memo) {
        if (msg) { msg.className = 'resolve-msg msg err'; msg.textContent = 'Choose an invoice first.'; }
        return;
      }
      let idem = box.dataset.idempotencyKey || '';
      if (!idem) {
        idem = newIdempotencyKey('resolve');
        box.dataset.idempotencyKey = idem;
      }
      box.dataset.busy = '1';
      btn.disabled = true;
      if (msg) { msg.className = 'resolve-msg msg'; msg.textContent = 'Confirming…'; }
      updateResolveStatus('', 'ok');
      try {
        const result = await api(`/api/unmatched/${encodeURIComponent(box.dataset.paymentKey)}/resolve`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            invoiceMemoCode: memo,
            note: noteInput ? noteInput.value : '',
            idempotencyKey: idem,
          }),
        });
        const savedText = resolutionSavedMessage(result && result.resolution);
        if (msg) { msg.className = 'resolve-msg msg ok'; msg.textContent = savedText; }
        updateResolveStatus(savedText, 'ok');
        await Promise.all([refreshInvoices(), refreshUnmatched()]);
      } catch (err) {
        box.dataset.busy = '';
        btn.disabled = false;
        if (msg) { msg.className = 'resolve-msg msg err'; msg.textContent = err.message; }
        updateResolveStatus(`Resolution failed: ${err.message}`, 'err');
      }
    });
  }

  const invoiceBody = $('#invoice-table tbody');
  if (invoiceBody && invoiceBody.addEventListener) {
    invoiceBody.addEventListener('click', async (ev) => {
      const target = ev.target;
      if (!target || !target.closest) return;
      const btn = target.closest('.undo-resolution');
      if (!btn || btn.disabled) return;
      const resolutionId = btn.getAttribute('data-resolution-id');
      if (!resolutionId) return;
      let idem = btn.getAttribute('data-idempotency-key') || '';
      if (!idem) {
        idem = newIdempotencyKey('undo');
        btn.setAttribute('data-idempotency-key', idem);
      }
      btn.disabled = true;
      try {
        await api(`/api/resolutions/${encodeURIComponent(resolutionId)}/undo`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ idempotencyKey: idem }),
        });
        await Promise.all([refreshInvoices(), refreshUnmatched()]);
      } catch (err) {
        btn.disabled = false;
        const msg = $('#scan-msg');
        if (msg) msg.textContent = `Undo failed: ${err.message}`;
      }
    });
  }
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

const resetDemoBtn = $('#reset-demo-btn');
if (resetDemoBtn && resetDemoBtn.addEventListener) {
  resetDemoBtn.addEventListener('click', async () => {
    const ok = typeof window !== 'undefined' && typeof window.confirm === 'function'
      ? window.confirm('Reset the hosted demo to the seeded state? This clears test invoices, payments and resolutions created during the demo.')
      : false;
    if (!ok) return;
    const msg = $('#scan-msg');
    resetDemoBtn.disabled = true;
    if (msg) msg.textContent = 'Resetting demo…';
    try {
      await api('/api/demo/reset', { method: 'POST' });
      await Promise.all([refreshInvoices(), refreshUnmatched(), refreshWallets()]);
      if (msg) msg.textContent = 'Demo reset to seeded state.';
    } catch (err) {
      if (msg) msg.textContent = `Reset failed: ${err.message}`;
    } finally {
      resetDemoBtn.disabled = false;
    }
  });
}

setupResolutionEvents();
refreshInvoices();
refreshUnmatched();
refreshWallets();
refreshDemoStatus();
