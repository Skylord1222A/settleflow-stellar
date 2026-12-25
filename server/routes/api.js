'use strict';
// API router: health, auth gate, and delegation to route modules.

const { authenticateRequest } = require('../auth');
const { sendMerchantPageAuthRequired } = require('./shared');
const invoices = require('./invoices');
const pay = require('./pay');
const agent = require('./agent');
const wallets = require('./wallets');
const crosschain = require('./crosschain');
const reports = require('./reports');
const resolutions = require('./resolutions');

const ROUTES = [invoices, pay, agent, wallets, crosschain, reports, resolutions];

function createApiRouter(ctx) {
  return async function handleApi(req, res, url) {
    const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]

    if (req.method === 'GET' && url.pathname === '/api/health') {
      await ctx.sendJson(res, 200, { ok: true, horizon: ctx.config.HORIZON_URL, network: 'TESTNET' });
      return;
    }

    // Buyer routes stay public/private-token-gated; every other API route
    // requires a configured merchant token.
    const isBuyerView = req.method === 'GET'
      && parts[0] === 'api'
      && (parts[1] === 'pay' || parts[1] === 'agent')
      && parts[2] && parts.length === 3;
    const isBuyerTrustlineView = req.method === 'GET'
      && parts[0] === 'api'
      && parts[1] === 'pay'
      && parts[2]
      && parts[3] === 'trustline'
      && parts.length === 4;
    const isBuyerPayAction = req.method === 'POST'
      && parts[0] === 'api'
      && parts[1] === 'pay'
      && parts[2]
      && (parts[3] === 'prepare' || parts[3] === 'submit')
      && parts.length === 4;
    const isBuyerBaseAction = req.method === 'POST'
      && parts[0] === 'api'
      && parts[1] === 'pay'
      && parts[2]
      && parts[3] === 'base'
      && (parts[4] === 'prepare' || parts[4] === 'process')
      && parts.length === 5;
    const isBuyerBaseStatusView = req.method === 'GET'
      && parts[0] === 'api'
      && parts[1] === 'pay'
      && parts[2]
      && parts[3] === 'base'
      && parts[4] === 'status'
      && parts.length === 5;
    const isBuyerApi = isBuyerView || isBuyerTrustlineView || isBuyerPayAction
      || isBuyerBaseAction || isBuyerBaseStatusView;
    let tenantId = null;
    if (url.pathname !== '/api/health' && !isBuyerApi) {
      const auth = authenticateRequest(req, url, ctx.merchantTokens);
      if (!auth) {
        sendMerchantPageAuthRequired(res, false);
        return;
      }
      tenantId = auth.tenantId;
    }

    const routeCtx = { ...ctx, tenantId };
    for (const route of ROUTES) {
      if (await route.handle(req, res, url, parts, routeCtx)) return;
    }

    await ctx.sendJson(res, 404, { error: 'not found' });
  };
}

module.exports = { createApiRouter };
