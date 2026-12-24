'use strict';
// Watched wallets, Horizon scan and unmatched-payment routes.

const { scanWallets, isValidPublicKey, checkUsdcTrustline } = require('../horizon');
const { tenantUnmatched } = require('../tenant');
const { isPlainObject, readBody } = require('./shared');

async function handle(req, res, url, parts, ctx) {
  const { store, config, attestation, sendJson, tenantId } = ctx;

  if (req.method === 'GET' && url.pathname === '/api/wallets') {
    await sendJson(res, 200, { wallets: store.listWallets(tenantId) });
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/wallets') {
    const body = await readBody(req);
    if (!isPlainObject(body)) {
      await sendJson(res, 400, { error: 'request body must be a JSON object', details: ['request body must be a JSON object'] });
      return true;
    }
    const key = typeof body.wallet === 'string' ? body.wallet.trim() : '';
    if (!isValidPublicKey(key)) {
      await sendJson(res, 400, { error: 'wallet must be a valid Stellar public key (G...)' });
      return true;
    }
    store.addWallet(key, tenantId);
    await sendJson(res, 201, { wallets: store.listWallets(tenantId) });
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/scan') {
    const summary = await scanWallets(store, {
      horizonUrl: config.HORIZON_URL,
      wallets: store.listWallets(tenantId),
      attestation,
    });
    try {
      await attestation.processPending();
    } catch (err) {
      console.error(`[attest] retry pass: ${err.message}`);
    }
    await sendJson(res, 200, { summary });
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/unmatched') {
    await sendJson(res, 200, { unmatched: tenantUnmatched(store, tenantId) });
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/trustline') {
    const wallet = String(url.searchParams.get('wallet') || '').trim();
    if (!isValidPublicKey(wallet)) {
      await sendJson(res, 400, { error: 'wallet must be a valid Stellar public key (G...)' });
      return true;
    }
    const trustline = await checkUsdcTrustline({
      horizonUrl: config.HORIZON_URL,
      wallet,
      issuer: config.USDC_ISSUER,
    });
    await sendJson(res, 200, { trustline });
    return true;
  }

  return false;
}

module.exports = { handle };
