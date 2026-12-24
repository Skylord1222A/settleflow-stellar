'use strict';
// Demo seed for hosted instances. Render's free tier has an ephemeral disk,
// so the live dashboard boots with the public Step 2 testnet proof state
// when DEMO_SEED=1. The seed holds ONLY public data: invoice records, public
// wallet addresses, payment tx ids and Horizon paging tokens. No secrets.

const fs = require('fs');
const path = require('path');
const { DEFAULT_TENANT } = require('./store');
const { paymentKeys, paymentsConflict } = require('./payment-identity');
const { customerHash, invoiceHash, reportHash } = require('../scripts/lib/attest');

const CANONICAL_DEMO_CONTRACT_ID = 'CBKYCYPWWD73MBXB5ZD3UEUKTDV45JSB6SA5UTJUMPW546YWXL6E2HLT';
const SEED_ATTESTATION_MEMO = 'SF-KTBXNV';
const DEFAULT_ONCHAIN_PROOF_PATH = path.resolve(__dirname, '..', 'proofs', 'onchain-registry.json');
const TX_HASH_RE = /^[0-9a-f]{64}$/i;

function seedProofError(message) {
  return new Error(`seed attestation proof mismatch: ${message}`);
}

function paymentIdentity(payment) {
  if (!payment) return '';
  const raw = payment.operationId ?? payment.operation_id
    ?? payment.pagingToken ?? payment.paging_token
    ?? payment.txId;
  return raw === undefined || raw === null ? '' : String(raw);
}

// Validate the seeded demo invoice against the real canonical-contract proof
// before exposing any "Verify on Stellar" link. Any missing or mismatched
// value fails loudly; nothing is invented or relaxed.
function buildSeedAttestation(invoice, proofPath = DEFAULT_ONCHAIN_PROOF_PATH) {
  if (!invoice || typeof invoice !== 'object') throw seedProofError('seeded invoice missing');
  let proof;
  try {
    proof = JSON.parse(fs.readFileSync(proofPath, 'utf8'));
  } catch (err) {
    throw seedProofError(`cannot read ${proofPath}: ${err.message}`);
  }
  if (!proof || typeof proof !== 'object') throw seedProofError('proof file is not an object');
  if (proof.network !== 'TESTNET') throw seedProofError('proof network is not TESTNET');
  if (proof.contractId !== CANONICAL_DEMO_CONTRACT_ID) {
    throw seedProofError(`proof contractId ${proof.contractId} is not canonical ${CANONICAL_DEMO_CONTRACT_ID}`);
  }
  if (proof.allMatch !== true || !Array.isArray(proof.checks) || proof.checks.length === 0
    || proof.checks.some((check) => !check || check.ok !== true)) {
    throw seedProofError('proof checks are not all passing');
  }
  const record = proof.invoice;
  const commitments = proof.commitments;
  const txs = proof.transactions;
  if (!record || typeof record !== 'object') throw seedProofError('proof invoice missing');
  if (!commitments || typeof commitments !== 'object') throw seedProofError('proof commitments missing');
  if (!txs || typeof txs !== 'object') throw seedProofError('proof transactions missing');
  if (typeof proof.runAt !== 'string' || !proof.runAt) throw seedProofError('proof runAt missing');

  const memo = String(invoice.memoCode || '').toUpperCase();
  if (memo !== SEED_ATTESTATION_MEMO) throw seedProofError(`invoice memo ${memo} is not ${SEED_ATTESTATION_MEMO}`);
  if (String(record.memoCode || '').toUpperCase() !== memo) {
    throw seedProofError(`memo mismatch: invoice ${memo} vs proof ${record.memoCode}`);
  }
  if (String(invoice.amount) !== String(record.amount)) {
    throw seedProofError(`amount mismatch: invoice ${invoice.amount} vs proof ${record.amount}`);
  }
  const invoiceAsset = invoice.asset && invoice.asset.code;
  if (invoiceAsset !== record.asset) {
    throw seedProofError(`asset mismatch: invoice ${invoiceAsset} vs proof ${record.asset}`);
  }
  if (invoice.receivingWallet !== record.merchant) {
    throw seedProofError(`receiving wallet mismatch: invoice ${invoice.receivingWallet} vs proof ${record.merchant}`);
  }
  if (invoice.status !== record.status) {
    throw seedProofError(`status mismatch: invoice ${invoice.status} vs proof ${record.status}`);
  }
  if (String(invoice.receivedAmount) !== String(record.receivedAmount)) {
    throw seedProofError(`received amount mismatch: invoice ${invoice.receivedAmount} vs proof ${record.receivedAmount}`);
  }
  if (!Array.isArray(invoice.payments)) throw seedProofError('invoice payments missing');
  const proofTxIds = Array.isArray(record.paymentTxIds) ? record.paymentTxIds.map(String) : null;
  const proofOpIds = Array.isArray(record.paymentOperationIds) ? record.paymentOperationIds.map(String) : null;
  if (!proofTxIds || !proofOpIds || proofTxIds.length !== invoice.payments.length
    || proofOpIds.length !== invoice.payments.length) {
    throw seedProofError('payment identity count mismatch');
  }
  invoice.payments.forEach((payment, i) => {
    if (String(payment.txId) !== proofTxIds[i]) {
      throw seedProofError(`payment txId[${i}] mismatch: invoice ${payment.txId} vs proof ${proofTxIds[i]}`);
    }
    const identity = paymentIdentity(payment);
    if (identity !== proofOpIds[i]) {
      throw seedProofError(`payment operation id[${i}] mismatch: invoice ${identity} vs proof ${proofOpIds[i]}`);
    }
  });

  if (typeof invoice.customerSalt !== 'string' || !/^[0-9a-f]{64}$/i.test(invoice.customerSalt)) {
    throw seedProofError('seeded invoice customer salt missing or invalid');
  }
  const computedCustomerHash = customerHash(invoice.customer, invoice.customerSalt);
  if (computedCustomerHash !== record.customerHash) {
    throw seedProofError(`customer hash mismatch: computed ${computedCustomerHash} vs proof ${record.customerHash}`);
  }
  const computedInvoiceHash = invoiceHash(invoice);
  if (computedInvoiceHash !== commitments.invoiceHash) {
    throw seedProofError(`invoice hash mismatch: computed ${computedInvoiceHash} vs proof ${commitments.invoiceHash}`);
  }
  const computedReportHash = reportHash(invoice);
  if (computedReportHash !== commitments.reportHash) {
    throw seedProofError(`report hash mismatch: computed ${computedReportHash} vs proof ${commitments.reportHash}`);
  }

  const recordPaymentTxs = Array.isArray(txs.recordPayment) ? txs.recordPayment.map(String) : [];
  if (!TX_HASH_RE.test(String(txs.registerInvoice || ''))) {
    throw seedProofError('registerInvoice transaction hash missing or invalid');
  }
  if (recordPaymentTxs.length !== proofOpIds.length
    || recordPaymentTxs.some((hash) => !TX_HASH_RE.test(hash))) {
    throw seedProofError('recordPayment transaction hashes missing or invalid');
  }
  for (const hash of [commitments.invoiceHash, commitments.reportHash, txs.recordInvoiceHash, txs.recordReportHash]) {
    if (!TX_HASH_RE.test(String(hash || ''))) throw seedProofError('commitment transaction hash missing or invalid');
  }

  const payments = {};
  for (let i = 0; i < proofOpIds.length; i++) {
    payments[proofOpIds[i]] = {
      operationId: proofOpIds[i],
      txId: proofTxIds[i],
      status: 'ATTESTED',
      attempts: 1,
      lastError: null,
      lastAttemptAt: proof.runAt,
      attestedAt: proof.runAt,
      attestTxHash: recordPaymentTxs[i],
    };
  }
  return {
    contractId: proof.contractId,
    network: proof.network,
    status: 'REGISTERED',
    attempts: 1,
    lastError: null,
    lastAttemptAt: proof.runAt,
    registeredAt: proof.runAt,
    registerTxHash: txs.registerInvoice,
    payments,
  };
}

const DEMO_USDC_INVOICE = {
  id: '7a7e2f6c-3b0e-4d55-9a4e-2d8c4f1b6c11',
  memoCode: 'SF-DMUSDC',
  customer: 'Demo USDC Buyer',
  customerSalt: '33f383a21399cf5607b0b775967e50eb7b33e2e996dbd5aefbf6a16e6efd776e',
  amount: '5.0',
  asset: { code: 'USDC' },
  dueDate: '2027-01-31',
  privateToken: 'demo-sf-dmusdc',
  createdAt: '2026-12-24T00:00:00.000Z',
  payments: [],
  receivedAmount: '0.0',
  status: 'UNPAID',
};

function tenantOfResolution(resolution) {
  return resolution && typeof resolution.tenantId === 'string' && resolution.tenantId
    ? resolution.tenantId
    : DEFAULT_TENANT;
}

function markerMatchesPayment(marker, payment) {
  if (!payment) return false;
  if (paymentKeys(payment).includes(String(marker))) return true;
  return payment.txId !== undefined && payment.txId !== null
    && String(marker) === String(payment.txId);
}

function resolutionMatchesPayment(resolution, payment) {
  if (!resolution || !payment) return false;
  const keys = new Set(
    Array.isArray(resolution.paymentKeys) && resolution.paymentKeys.length
      ? resolution.paymentKeys
      : [resolution.paymentKey].filter(Boolean)
  );
  if (paymentKeys(payment).some((k) => keys.has(k))) return true;
  const hasOp = paymentKeys(payment).some((k) => k.startsWith('op:'));
  return !hasOp && resolution.txId && payment.txId !== undefined && payment.txId !== null
    && String(payment.txId) === String(resolution.txId);
}

function collectOtherTenants(store) {
  const tenants = new Set();
  const data = store.data;
  for (const inv of data.invoices || []) {
    const tenant = store.tenantOfInvoice(inv);
    if (tenant !== DEFAULT_TENANT) tenants.add(tenant);
  }
  for (const resolution of data.resolutions || []) {
    const tenant = tenantOfResolution(resolution);
    if (tenant !== DEFAULT_TENANT) tenants.add(tenant);
  }
  for (const entry of data.resolutionAudit || []) {
    const tenant = tenantOfResolution(entry);
    if (tenant !== DEFAULT_TENANT) tenants.add(tenant);
  }
  for (const owners of Object.values(data.tenantWallets || {})) {
    if (!Array.isArray(owners)) continue;
    for (const tenant of owners) {
      if (typeof tenant === 'string' && tenant && tenant !== DEFAULT_TENANT) tenants.add(tenant);
    }
  }
  return tenants;
}

function loadSeedDefaults(seedPath) {
  if (!seedPath || !fs.existsSync(seedPath)) {
    return { seeded: false, reason: 'seed file missing' };
  }
  const seed = JSON.parse(fs.readFileSync(seedPath, 'utf8'));
  const defaults = {
    invoices: structuredClone(seed.invoices || []),
    payments: structuredClone(seed.payments || []),
    unmatched: structuredClone(seed.unmatched || []),
    wallets: structuredClone(seed.wallets || []),
  };
  if (defaults.wallets.length > 0 && defaults.invoices.length > 0
    && !defaults.invoices.some((i) => String(i.memoCode).toUpperCase() === DEMO_USDC_INVOICE.memoCode)) {
    const { USDC_ISSUER } = require('./config');
    defaults.invoices.push({
      ...structuredClone(DEMO_USDC_INVOICE),
      asset: { code: 'USDC', issuer: USDC_ISSUER },
      receivingWallet: defaults.wallets[0],
    });
  }
  return { seeded: true, defaults };
}

function applyDefaultReset(store, defaults, { proofPath = DEFAULT_ONCHAIN_PROOF_PATH } = {}) {
  const data = store.data;
  const oldInvoices = Array.isArray(data.invoices) ? data.invoices : [];
  const oldPayments = Array.isArray(data.payments) ? data.payments : [];
  const oldUnmatched = Array.isArray(data.unmatched) ? data.unmatched : [];
  const oldWallets = Array.isArray(data.wallets) ? data.wallets : [];
  const oldCursors = data.cursors && typeof data.cursors === 'object' ? data.cursors : {};
  const oldTenantWallets = data.tenantWallets && typeof data.tenantWallets === 'object' ? data.tenantWallets : {};
  const oldAttestations = data.attestations && typeof data.attestations === 'object' ? data.attestations : {};
  const oldCrosschain = data.crosschain && typeof data.crosschain === 'object' ? data.crosschain : {};
  const oldResolutions = Array.isArray(data.resolutions) ? data.resolutions : [];
  const oldAudit = Array.isArray(data.resolutionAudit) ? data.resolutionAudit : [];

  const otherTenants = collectOtherTenants(store);
  const otherResolutions = [];
  const defaultResolutions = [];
  for (const resolution of oldResolutions) {
    if (tenantOfResolution(resolution) === DEFAULT_TENANT) defaultResolutions.push(resolution);
    else otherResolutions.push(resolution);
  }
  const otherAudit = oldAudit.filter((entry) => tenantOfResolution(entry) !== DEFAULT_TENANT);

  // Invoices: reset default tenant records, keep other tenants byte-identical.
  const otherInvoices = oldInvoices.filter((inv) => store.tenantOfInvoice(inv) !== DEFAULT_TENANT);
  const defaultInvoices = defaults.invoices.map((inv) => structuredClone(inv));
  const otherInvoiceMemos = new Set(otherInvoices.map((inv) => String(inv.memoCode).toUpperCase()));
  const defaultOldMemos = new Set(oldInvoices
    .filter((inv) => store.tenantOfInvoice(inv) === DEFAULT_TENANT)
    .map((inv) => String(inv.memoCode).toUpperCase()));

  // Wallet ownership is computed against the pre-reset state so shared wallets
  // and other tenants' wallets/cursors are never removed or rewritten.
  const oldOwners = new Map();
  const knownWallets = new Set([
    ...oldWallets,
    ...oldInvoices.map((inv) => inv.receivingWallet).filter(Boolean),
    ...Object.keys(oldTenantWallets),
    ...Object.keys(oldCursors),
  ]);
  for (const wallet of knownWallets) oldOwners.set(wallet, store.walletOwners(wallet));
  const otherOwnedWallets = new Set();
  for (const [wallet, owners] of oldOwners) {
    if ([...owners].some((tenant) => tenant !== DEFAULT_TENANT)) otherOwnedWallets.add(wallet);
  }
  for (const [wallet, owners] of Object.entries(oldTenantWallets)) {
    if (Array.isArray(owners) && owners.some((tenant) => tenant !== DEFAULT_TENANT)) {
      otherOwnedWallets.add(wallet);
    }
  }
  for (const inv of otherInvoices) {
    if (inv.receivingWallet) otherOwnedWallets.add(inv.receivingWallet);
  }

  const seedWallets = defaults.wallets.slice();
  const finalWalletSet = new Set([...seedWallets, ...otherOwnedWallets]);
  const finalWallets = [];
  for (const wallet of oldWallets) {
    if (finalWalletSet.has(wallet) && !finalWallets.includes(wallet)) finalWallets.push(wallet);
  }
  for (const wallet of seedWallets) {
    if (!finalWallets.includes(wallet)) finalWallets.push(wallet);
  }
  for (const wallet of otherOwnedWallets) {
    if (!finalWallets.includes(wallet)) finalWallets.push(wallet);
  }

  const nextTenantWallets = {};
  for (const [wallet, owners] of Object.entries(oldTenantWallets)) {
    if (!Array.isArray(owners)) continue;
    if (owners.some((tenant) => tenant !== DEFAULT_TENANT)) {
      nextTenantWallets[wallet] = owners;
    }
  }

  const nextCursors = {};
  for (const wallet of finalWallets) {
    if (otherOwnedWallets.has(wallet)) {
      if (Object.prototype.hasOwnProperty.call(oldCursors, wallet)) nextCursors[wallet] = oldCursors[wallet];
    } else {
      nextCursors[wallet] = 'now';
    }
  }

  // Payments: remove default-tenant payments and restore seed payments; keep
  // any payment attributable to another tenant (including shared-wallet memos)
  // and any unattributable shared/other-tenant payment fail-closed.
  const keptExistingPayments = [];
  for (const payment of oldPayments) {
    const ownedByOther = [...otherTenants].some((tenant) => store.paymentBelongsToTenant(payment, tenant))
      || otherResolutions.some((resolution) => resolutionMatchesPayment(resolution, payment));
    const ownedByDefault = store.paymentBelongsToTenant(payment, DEFAULT_TENANT);
    const resolvedByDefault = defaultResolutions.some((resolution) => resolutionMatchesPayment(resolution, payment));
    if (!ownedByOther || ownedByDefault === false) {
      if (ownedByOther) {
        keptExistingPayments.push({ payment, otherOwned: true });
      } else if (!resolvedByDefault && !ownedByDefault) {
        keptExistingPayments.push({ payment, otherOwned: false });
      }
    }
  }
  const finalPayments = [];
  for (const { payment } of keptExistingPayments) {
    const conflictsSeed = defaults.payments.some((seedPayment) => paymentsConflict(payment, seedPayment));
    if (conflictsSeed) {
      const ownedByOther = keptExistingPayments.some((entry) => entry.payment === payment && entry.otherOwned);
      if (ownedByOther) finalPayments.push(payment);
      continue;
    }
    finalPayments.push(payment);
  }
  for (const seedPayment of defaults.payments) {
    if (!finalPayments.some((payment) => paymentsConflict(payment, seedPayment))) {
      finalPayments.push(structuredClone(seedPayment));
    }
  }

  // Unmatched markers: preserve markers tied to retained other-tenant payments
  // and orphan markers when another tenant exists; restore seed markers.
  const keptPaymentsOnly = keptExistingPayments.map((entry) => entry.payment);
  const finalUnmatched = [];
  for (const marker of oldUnmatched) {
    const matchesKept = keptPaymentsOnly.some((payment) => markerMatchesPayment(marker, payment));
    const matchesSeed = defaults.unmatched.includes(marker);
    const matchesOld = oldPayments.some((payment) => markerMatchesPayment(marker, payment));
    if (matchesKept || matchesSeed || (otherTenants.size > 0 && !matchesOld)) {
      if (!finalUnmatched.includes(marker)) finalUnmatched.push(marker);
    }
  }
  for (const marker of defaults.unmatched) {
    if (!finalUnmatched.includes(marker)) finalUnmatched.push(marker);
  }

  // Attestations: preserve records for other tenants' invoices; default demo
  // attestations are reseeded from persisted state (see server/seed proof).
  const nextAttestations = {};
  for (const [memo, record] of Object.entries(oldAttestations)) {
    if (otherInvoiceMemos.has(String(memo).toUpperCase())) nextAttestations[memo] = record;
  }
  const attestedInvoice = defaultInvoices.find((inv) => (
    String(inv.memoCode || '').toUpperCase() === SEED_ATTESTATION_MEMO
  ));
  if (attestedInvoice) {
    nextAttestations[attestedInvoice.memoCode] = buildSeedAttestation(attestedInvoice, proofPath);
  }

  // Cross-chain recovery state: preserve records that clearly belong to an
  // invoice/wallet of another tenant; default demo state has none.
  const nextCrosschain = {};
  for (const [txId, record] of Object.entries(oldCrosschain)) {
    if (!record || typeof record !== 'object') continue;
    const memo = String(record.memo || (record.payment && record.payment.memo) || '').toUpperCase();
    const to = record.forwardRecipient || (record.payment && record.payment.to) || '';
    const owners = to ? (oldOwners.get(to) || store.walletOwners(to)) : new Set();
    const ownerIsOther = [...owners].some((tenant) => tenant !== DEFAULT_TENANT);
    const recordTenant = typeof record.tenantId === 'string' && record.tenantId
      ? record.tenantId
      : null;
    const belongsOther = (recordTenant && recordTenant !== DEFAULT_TENANT)
      || (memo && otherInvoiceMemos.has(memo))
      || (ownerIsOther && !(memo && defaultOldMemos.has(memo)));
    if (belongsOther) nextCrosschain[txId] = record;
  }

  data.invoices = [...defaultInvoices, ...otherInvoices];
  data.payments = finalPayments;
  data.unmatched = finalUnmatched;
  data.wallets = finalWallets;
  data.tenantWallets = nextTenantWallets;
  data.cursors = nextCursors;
  data.attestations = nextAttestations;
  data.crosschain = nextCrosschain;
  data.resolutions = otherResolutions;
  data.resolutionAudit = otherAudit;
  store.save();
  return { seeded: true, invoices: defaultInvoices.length };
}

function loadSeedIntoStore(store, seedPath, options) {
  const loaded = loadSeedDefaults(seedPath);
  if (!loaded.seeded) return loaded;
  return applyDefaultReset(store, loaded.defaults, options);
}

function seedIfEmpty(store, seedPath, options) {
  const data = store.data;
  const hasData = ['invoices', 'payments', 'unmatched', 'wallets']
    .some((k) => Array.isArray(data[k]) && data[k].length > 0)
    || (data.cursors && Object.keys(data.cursors).length > 0)
    || (Array.isArray(data.resolutions) && data.resolutions.length > 0);
  if (hasData) {
    return { seeded: false, reason: 'store not empty' };
  }
  return loadSeedIntoStore(store, seedPath, options);
}

function resetDemo(store, seedPath, options) {
  return loadSeedIntoStore(store, seedPath, options);
}

module.exports = {
  seedIfEmpty,
  resetDemo,
  buildSeedAttestation,
  CANONICAL_DEMO_CONTRACT_ID,
  SEED_ATTESTATION_MEMO,
};
