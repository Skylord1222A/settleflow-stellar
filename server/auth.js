'use strict';
// Simple merchant token auth. Format of MERCHANT_TOKENS:
//   token=tenantId,token2=tenantId2
// One active token per merchant tenant: a later entry for the same tenant
// rotates/replaces the earlier token. Tokens are compared in constant time
// and never logged.

const crypto = require('crypto');

function parseMerchantTokens(spec) {
  const tokens = new Map();
  for (const rawEntry of String(spec || '').split(',')) {
    const entry = rawEntry.trim();
    if (!entry) continue;
    const eq = entry.lastIndexOf('=');
    if (eq <= 0 || eq === entry.length - 1) continue;
    const token = entry.slice(0, eq).trim();
    const tenantId = entry.slice(eq + 1).trim();
    if (!token || !tenantId) continue;
    tokens.delete(token);
    for (const [existingToken, existingTenant] of tokens) {
      if (existingTenant === tenantId) tokens.delete(existingToken);
    }
    tokens.set(token, tenantId);
  }
  return tokens;
}

function constantTimeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function matchToken(candidate, tokens) {
  if (typeof candidate !== 'string' || !candidate) return null;
  let tenantId = null;
  for (const [token, tenant] of tokens) {
    if (constantTimeEqual(candidate, token)) tenantId = tenant;
  }
  return tenantId;
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    let value = part.slice(eq + 1).trim();
    try { value = decodeURIComponent(value); } catch { /* keep raw */ }
    out[key] = value;
  }
  return out;
}

// Extract a merchant token from Authorization: Bearer, X-Merchant-Token,
// ?token=, or the sf_merchant cookie (dashboard convenience after /?token=...).
function tokenFromRequest(req, url) {
  const auth = req.headers.authorization;
  if (typeof auth === 'string') {
    const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (m) return m[1].trim();
  }
  const headerToken = req.headers['x-merchant-token'];
  if (typeof headerToken === 'string' && headerToken.trim()) return headerToken.trim();
  if (url && url.searchParams) {
    const q = url.searchParams.get('token');
    if (q) return q.trim();
  }
  const cookies = parseCookies(req.headers.cookie);
  if (cookies.sf_merchant) return cookies.sf_merchant;
  return '';
}

function authenticateRequest(req, url, tokens) {
  const candidate = tokenFromRequest(req, url);
  const tenantId = matchToken(candidate, tokens);
  if (!tenantId) return null;
  return { tenantId, token: candidate };
}

module.exports = {
  parseMerchantTokens,
  tokenFromRequest,
  authenticateRequest,
  matchToken,
  constantTimeEqual,
};
