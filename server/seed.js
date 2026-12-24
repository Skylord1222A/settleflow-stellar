'use strict';
// Demo seed for hosted instances. Render's free tier has an ephemeral disk,
// so the live dashboard boots with the public Step 2 testnet proof state
// when DEMO_SEED=1. The seed holds ONLY public data: invoice records, public
// wallet addresses, payment tx ids and Horizon paging tokens. No secrets.

const fs = require('fs');

const DEMO_USDC_INVOICE = {
  id: '7a7e2f6c-3b0e-4d55-9a4e-2d8c4f1b6c11',
  memoCode: 'SF-DMUSDC',
  customer: 'Demo USDC Buyer',
  customerSalt: '33f383a21399cf5607b0b775967e50eb7b33e2e996dbd5aefbf6a16e6efd776e',
  amount: '5.0',
  asset: { code: 'USDC' },
  dueDate: '2026-12-31',
  privateToken: 'demo-sf-dmusdc',
  createdAt: '2026-12-24T00:00:00.000Z',
  payments: [],
  receivedAmount: '0.0',
  status: 'UNPAID',
};

function loadSeedIntoStore(store, seedPath) {
  if (!seedPath || !fs.existsSync(seedPath)) {
    return { seeded: false, reason: 'seed file missing' };
  }
  const seed = JSON.parse(fs.readFileSync(seedPath, 'utf8'));

  const wallets = seed.wallets || [];
  store.data.invoices = [...(seed.invoices || [])];
  store.data.payments = seed.payments || [];
  store.data.unmatched = seed.unmatched || [];
  store.data.wallets = wallets;
  store.data.tenantWallets = {};
  store.data.attestations = {};
  store.data.crosschain = {};
  store.data.resolutions = [];
  store.data.resolutionAudit = [];
  if (wallets.length > 0 && store.data.invoices.length > 0
    && !store.data.invoices.some((i) => String(i.memoCode).toUpperCase() === DEMO_USDC_INVOICE.memoCode)) {
    const { USDC_ISSUER } = require('./config');
    store.data.invoices.push({
      ...DEMO_USDC_INVOICE,
      asset: { code: 'USDC', issuer: USDC_ISSUER },
      receivingWallet: wallets[0],
    });
  }
  // Watch from "now" on a fresh host so old history is not re-ingested.
  store.data.cursors = {};
  for (const w of store.data.wallets) store.data.cursors[w] = 'now';
  store.save();
  return { seeded: true, invoices: store.data.invoices.length };
}

function seedIfEmpty(store, seedPath) {
  const data = store.data;
  const hasData = ['invoices', 'payments', 'unmatched', 'wallets']
    .some((k) => Array.isArray(data[k]) && data[k].length > 0)
    || (data.cursors && Object.keys(data.cursors).length > 0)
    || (Array.isArray(data.resolutions) && data.resolutions.length > 0);
  if (hasData) {
    return { seeded: false, reason: 'store not empty' };
  }
  return loadSeedIntoStore(store, seedPath);
}

function resetDemo(store, seedPath) {
  return loadSeedIntoStore(store, seedPath);
}

module.exports = { seedIfEmpty, resetDemo };
