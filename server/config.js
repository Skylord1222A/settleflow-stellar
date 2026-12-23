'use strict';
// Central configuration. Values can be overridden via .env (git-ignored).

const DEFAULTS = {
  HORIZON_URL: 'https://horizon-testnet.stellar.org',
  SOROBAN_RPC_URL: 'https://soroban-testnet.stellar.org',
  USDC_ISSUER: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
  PORT: '3000',
  WATCH_WALLETS: '',
  DATA_DIR: 'data',
  STORE_FILE: 'store.json',
  // Hosted demo: when DEMO_SEED=1 and the store is empty, load the bundled
  // public demo state (Step 2 proof invoices). Off by default.
  DEMO_SEED: '',
  SEED_FILE: 'seed/demo-store.json',
  // Durable Postgres snapshot storage (e.g. Neon Free). Blank keeps the local
  // JSON store. Secret connection string: env only, never logged or committed.
  DATABASE_URL: '',
  // Public value (contract address), set by `npm run deploy` in .env / Render env.
  SETTLEMENT_CONTRACT_ID: '',
  // Secret key of the contract's trusted operator for automatic on-chain
  // attestation. Read from the environment / git-ignored .env only; never
  // logged. Blank disables automatic writes (read-only Verify links remain).
  SOROBAN_OPERATOR_SECRET: '',
  // HMAC key for signed payment intents (agent auto-pay). Auto-provisioned
  // into git-ignored .env when missing; tests inject it via process.env.
  INTENT_SECRET: '',
  // CCTP V2 cross-chain invoice settlement (Base Sepolia -> Stellar testnet).
  CROSSCHAIN_IRIS_URL: 'https://iris-api-sandbox.circle.com',
  CCTP_FORWARDER_CONTRACT_ID: 'CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ',
  // Stellar account secret that signs mint_and_forward (relayer fee only).
  // Leave blank to disable the cross-chain endpoint. Never logged.
  CROSSCHAIN_RELAYER_SECRET: '',
  // Simple merchant token auth: comma-separated token=tenantId pairs.
  // Required for dashboard and merchant API routes; empty means fail-closed.
  MERCHANT_TOKENS: '',
};

function readEnv() {
  // Minimal .env loader (KEY=VALUE lines, # comments). Avoids extra deps.
  const fs = require('fs');
  const path = require('path');
  const envPath = path.join(process.cwd(), '.env');
  const out = {};
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq === -1) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      out[key] = val;
    }
  }
  return out;
}

const env = readEnv();

const config = {};
for (const [key, def] of Object.entries(DEFAULTS)) {
  config[key] = process.env[key] || env[key] || def;
}

module.exports = {
  ...config,
  isTest: process.env.NODE_ENV === 'test',
};
