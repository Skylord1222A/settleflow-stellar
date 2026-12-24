'use strict';
// Tenant-scoped CCTP V2 cross-chain settlement route.

const { normalizeBurnTxHash } = require('../crosschain');
const { isPlainObject, readBody, RELAYER_NOT_CONFIGURED_MESSAGE } = require('./shared');

async function handle(req, res, url, parts, ctx) {
  const { store, config, sendJson, processCrosschainBurnOnce, tenantId } = ctx;

  if (!(req.method === 'POST' && url.pathname === '/api/crosschain/process')) return false;

  const body = await readBody(req);
  if (!isPlainObject(body)) {
    await sendJson(res, 400, { error: 'request body must be a JSON object' });
    return true;
  }
  if (!normalizeBurnTxHash(body.burnTxHash)) {
    await sendJson(res, 400, { error: 'burnTxHash must be a 32-byte 0x-prefixed transaction hash' });
    return true;
  }
  if (!config.CROSSCHAIN_RELAYER_SECRET) {
    await sendJson(res, 503, {
      error: RELAYER_NOT_CONFIGURED_MESSAGE,
      code: 'RELAYER_NOT_CONFIGURED',
    });
    return true;
  }
  try {
    const result = await processCrosschainBurnOnce(`tenant:${tenantId}`, store, {
      burnTxHash: body.burnTxHash,
      irisUrl: config.CROSSCHAIN_IRIS_URL,
      forwarderContractId: config.CCTP_FORWARDER_CONTRACT_ID,
      usdcIssuer: config.USDC_ISSUER,
      rpcUrl: config.SOROBAN_RPC_URL,
      relayerSecret: config.CROSSCHAIN_RELAYER_SECRET,
      tenantId,
    });
    await sendJson(res, result.duplicate ? 200 : 201, result);
  } catch (err) {
    await sendJson(res, err.statusCode || 502, { error: err.message });
  }
  return true;
}

module.exports = { handle };
