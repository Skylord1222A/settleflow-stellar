'use strict';
// SettleFlow - Node server entry point.
// Wires storage, attestation, route modules and the background watcher.

const http = require('http');
const path = require('path');
const config = require('./config');
const { Store } = require('./store');
const { PostgresSnapshotStore } = require('./pg-store');
const { scanWallets, isValidPublicKey } = require('./horizon');
const { loadOrCreateSecret } = require('./intent');
const { AttestationService } = require('./attestation');
const { seedIfEmpty } = require('./seed');
const { parseMerchantTokens } = require('./auth');
const { createSendJson } = require('./routes/shared');
const { createViews } = require('./views');
const { createCrosschainRunner } = require('./crosschain-flight');
const { createApiRouter } = require('./routes/api');
const { createPageRouter } = require('./routes/pages');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const STORE_PATH = path.resolve(__dirname, '..', config.DATA_DIR, config.STORE_FILE);

const store = new Store(STORE_PATH);
const MERCHANT_TOKENS = parseMerchantTokens(config.MERCHANT_TOKENS);
const DATABASE_URL = process.env.DATABASE_URL || (config.isTest ? '' : config.DATABASE_URL);
let snapshotStore = null;

// Automatic on-chain attestation. In tests, only an explicitly injected
// process.env.SOROBAN_OPERATOR_SECRET enables it (a local .env key cannot
// trigger outbound Soroban calls from the offline test suite).
const ATTESTATION_OPERATOR_SECRET = process.env.SOROBAN_OPERATOR_SECRET
  || (config.isTest ? '' : config.SOROBAN_OPERATOR_SECRET);
const attestation = new AttestationService({
  store,
  contractId: config.SETTLEMENT_CONTRACT_ID,
  rpcUrl: config.SOROBAN_RPC_URL,
  horizonUrl: config.HORIZON_URL,
  operatorSecret: ATTESTATION_OPERATOR_SECRET,
  logger: console,
});

// Intent signing key for agent auto-pay. Order: process.env (tests),
// .env, auto-generated + appended to .env; ephemeral if not writable.
const INTENT_SECRET = config.INTENT_SECRET || loadOrCreateSecret(path.join(process.cwd(), '.env'));

const sendJson = createSendJson(store);
const views = createViews({ attestation, config, store });
const processCrosschainBurnOnce = createCrosschainRunner();
const apiRouter = createApiRouter({
  store,
  config,
  attestation,
  intentSecret: INTENT_SECRET,
  merchantTokens: MERCHANT_TOKENS,
  sendJson,
  views,
  processCrosschainBurnOnce,
});
const pageRouter = createPageRouter({ PUBLIC_DIR, store, merchantTokens: MERCHANT_TOKENS });

// Hosted demo (e.g. Render free, ephemeral disk): seed public proof data on
// first boot when DEMO_SEED=1 and the store is empty (including empty Postgres).
function initializeStoreData() {
  if (config.DEMO_SEED === '1') {
    const seedPath = path.join(__dirname, '..', config.SEED_FILE);
    const seeded = seedIfEmpty(store, seedPath);
    if (seeded.seeded) {
      console.log(`[seed] demo state loaded: ${seeded.invoices} invoices (public testnet proof data)`);
    }
  }
  // Optional seed wallets from .env WATCH_WALLETS (comma-separated).
  for (const w of (config.WATCH_WALLETS || '').split(',').map((s) => s.trim()).filter(Boolean)) {
    if (isValidPublicKey(w)) store.addWallet(w);
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) {
      return await apiRouter(req, res, url);
    }
    return await pageRouter(req, res, url);
  } catch (err) {
    if (res.headersSent) return res.end();
    return sendJson(res, err.statusCode || 500, { error: err.message, details: err.details });
  }
});

server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

const PORT = Number(config.PORT);
function listen() {
  server.listen(PORT, () => {
    console.log(`SettleFlow (testnet scaffold) running at http://localhost:${PORT}`);
    console.log(`  Horizon:  ${config.HORIZON_URL}`);
    console.log(`  Soroban:  ${config.SOROBAN_RPC_URL}${config.SETTLEMENT_CONTRACT_ID ? ` (registry: ${config.SETTLEMENT_CONTRACT_ID})` : ' (no registry configured)'}`);
    console.log(`  Persistence: ${snapshotStore ? 'Postgres snapshot (durable)' : 'local JSON file'}`);
    console.log(`  Auto-attestation: ${attestation.enabled ? 'enabled (operator key configured)' : `disabled (${attestation.disabledReason})`}`);
    console.log(`  Merchant auth: ${MERCHANT_TOKENS.size > 0 ? `${MERCHANT_TOKENS.size} merchant token(s) configured` : 'NOT CONFIGURED - dashboard/API fail closed'}`);
    console.log(`  Watching ${store.listWallets().length} wallet(s). POST /api/scan to poll Horizon.`);
  });
}

let storageReady;
if (DATABASE_URL) {
  storageReady = (async () => {
    snapshotStore = new PostgresSnapshotStore({ connectionString: DATABASE_URL });
    const persisted = await snapshotStore.load();
    if (persisted) store.hydrate(persisted);
    store.attachRemote(snapshotStore);
    initializeStoreData();
    listen();
  })().catch((err) => {
    console.error(`[storage] Postgres initialization failed (${err.code || err.name || 'error'})`);
    if (!config.isTest) process.exit(1);
    throw err;
  });
} else {
  initializeStoreData();
  storageReady = Promise.resolve();
  listen();
}

server.on('close', () => {
  if (snapshotStore) snapshotStore.close().catch(() => {});
});

// Background watcher: poll Horizon for all watched wallets every 60s.
// Matched payments are attested on-chain; pending failures are retried on
// every cycle. Disable in tests.
if (!config.isTest) {
  if (attestation.enabled) {
    attestation.processPending().catch((err) => {
      console.error(`[attest] startup retry: ${err.message}`);
    });
  }
  setInterval(async () => {
    try {
      const summary = await scanWallets(store, {
        horizonUrl: config.HORIZON_URL,
        logger: null,
        attestation,
      });
      await attestation.processPending();
      if (summary.applied || summary.unmatched) {
        console.log(`[watcher] applied=${summary.applied} unmatched=${summary.unmatched} dup=${summary.duplicates}`);
      }
    } catch (err) {
      console.error(`[watcher] ${err.message}`);
    }
  }, 60_000).unref();
}

module.exports = { server, store, storageReady };
