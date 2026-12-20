'use strict';
// Demo seed for hosted instances. Render's free tier has an ephemeral disk,
// so the live dashboard boots with the public Step 2 testnet proof state
// when DEMO_SEED=1. The seed holds ONLY public data: invoice records, public
// wallet addresses, payment tx ids and Horizon paging tokens. No secrets.

const fs = require('fs');

function seedIfEmpty(store, seedPath) {
  const data = store.data;
  const hasData = ['invoices', 'payments', 'unmatched', 'wallets']
    .some((k) => Array.isArray(data[k]) && data[k].length > 0)
    || (data.cursors && Object.keys(data.cursors).length > 0);
  if (hasData) {
    return { seeded: false, reason: 'store not empty' };
  }
  if (!seedPath || !fs.existsSync(seedPath)) {
    return { seeded: false, reason: 'seed file missing' };
  }
  const seed = JSON.parse(fs.readFileSync(seedPath, 'utf8'));

  store.data.invoices = seed.invoices || [];
  store.data.payments = seed.payments || [];
  store.data.unmatched = seed.unmatched || [];
  store.data.wallets = seed.wallets || [];
  // Watch from "now" on a fresh host so old history is not re-ingested.
  store.data.cursors = {};
  for (const w of store.data.wallets) store.data.cursors[w] = 'now';
  store.save();
  return { seeded: true, invoices: store.data.invoices.length };
}

module.exports = { seedIfEmpty };
