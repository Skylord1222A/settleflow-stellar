'use strict';
// Static and HTML page routes.

const path = require('path');
const { authenticateRequest, matchToken } = require('../auth');
const { buildHtml } = require('../report');
const { buildTenantReport } = require('../tenant');
const { serveStatic, sendMerchantPageAuthRequired } = require('./shared');

function createPageRouter({ PUBLIC_DIR, store, merchantTokens }) {
  function cookieHeaders(url) {
    const token = url.searchParams.get('token');
    if (!token || !matchToken(token, merchantTokens)) return {};
    return {
      'Set-Cookie': `sf_merchant=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=604800`,
    };
  }

  return async function handlePage(req, res, url) {
    if (url.pathname === '/' || url.pathname === '/index.html') {
      const auth = authenticateRequest(req, url, merchantTokens);
      if (!auth) return sendMerchantPageAuthRequired(res, true);
      return serveStatic(res, path.join(PUBLIC_DIR, 'index.html'), cookieHeaders(url));
    }
    if (url.pathname === '/pricing') {
      return serveStatic(res, path.join(PUBLIC_DIR, 'pricing.html'));
    }
    if (url.pathname === '/app.js') {
      return serveStatic(res, path.join(PUBLIC_DIR, 'app.js'));
    }
    if (url.pathname === '/style.css') {
      return serveStatic(res, path.join(PUBLIC_DIR, 'style.css'));
    }
    if (url.pathname === '/vendor/varial-sdk-7.0.0.min.js') {
      return serveStatic(res, path.join(PUBLIC_DIR, 'vendor', 'varial-sdk-7.0.0.min.js'), {
        'Cache-Control': 'public, max-age=3600',
      });
    }
    if (url.pathname === '/vendor/varial-sdk-7.0.0.NOTICE.md') {
      return serveStatic(res, path.join(PUBLIC_DIR, 'vendor', 'varial-sdk-7.0.0.NOTICE.md'));
    }
    if (url.pathname === '/report.html') {
      const auth = authenticateRequest(req, url, merchantTokens);
      if (!auth) return sendMerchantPageAuthRequired(res, true);
      const report = buildTenantReport(store, auth.tenantId);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...cookieHeaders(url) });
      return res.end(buildHtml(report));
    }
    // Buyer payment page /pay/SF-XXXXXX
    const payMatch = url.pathname.match(/^\/pay\/(SF-[A-Z2-9]{6})$/i);
    if (payMatch) {
      return serveStatic(res, path.join(PUBLIC_DIR, 'pay.html'));
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  };
}

module.exports = { createPageRouter };
