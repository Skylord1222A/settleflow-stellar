'use strict';
// Signed payment intents for the agent auto-pay flow (innovation 2).
//
// The agent invoice link (GET /api/agent/:memo?token=<privateToken>) returns
// the invoice, exact payment instructions, AND a signed intent: the canonical
// JSON of the intent payload, HMAC-SHA256-signed with INTENT_SECRET. The demo
// agent (scripts/agent-autopay.js) verifies the signature before paying, so a
// tampered or replayed quote is rejected client-side.
//
// INTENT_SECRET provisioning (in order):
//   1. process.env.INTENT_SECRET (tests set this; never written anywhere)
//   2. .env INTENT_SECRET (git-ignored, alongside the testnet wallet keys)
//   3. auto-generated 32-byte hex, appended to .env when writable; otherwise
//      an ephemeral in-memory key for this boot only (hosted demo case -
//      signatures verify within that boot only; honest limitation, testnet).
//
// Testnet only. No secrets are ever printed or committed by this module.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function parseEnvValues(envPath) {
  const out = {};
  try {
    if (!fs.existsSync(envPath)) return out;
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq === -1) continue;
      out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
    }
  } catch { /* unreadable .env -> treat as absent */ }
  return out;
}

function loadOrCreateSecret(envPath) {
  if (process.env.INTENT_SECRET) return process.env.INTENT_SECRET;
  const existing = parseEnvValues(envPath).INTENT_SECRET;
  if (existing) return existing;
  const secret = crypto.randomBytes(32).toString('hex');
  try {
    const block = (fs.existsSync(envPath) && !fs.readFileSync(envPath, 'utf8').endsWith('\n') ? '\n' : '') +
      '# --- SettleFlow agent-intent signing key (auto-generated, never printed) ---\n' +
      `INTENT_SECRET=${secret}\n`;
    fs.appendFileSync(envPath, block, 'utf8');
  } catch { /* not writable (hosted demo): ephemeral for this boot */ }
  return secret;
}

// Canonical JSON: keys sorted recursively, arrays keep order. Same rules as
// the on-chain attestation hashing (scripts/lib/attest.js).
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

// Build the intent payload from payment instructions (server/agent.js output).
function buildIntent(payment, { validitySeconds = 600, now = Date.now() } = {}) {
  return {
    v: 1,
    network: 'TESTNET',
    op: payment.op,
    source: payment.source,
    destination: payment.destination,
    memo: payment.memo,
    memoCode: payment.memo,
    sendAsset: payment.sendAsset || null,
    sendMax: payment.sendMax || null,
    destAsset: payment.destAsset || payment.asset,
    destAmount: payment.destAmount || payment.amount,
    path: payment.path || [],
    issuedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + validitySeconds * 1000).toISOString(),
  };
}

function signIntent(intent, secret) {
  const signature = crypto.createHmac('sha256', secret).update(canonicalJson(intent)).digest('hex');
  return { algorithm: 'hmac-sha256', signature };
}

function verifyIntent(intent, signature, secret) {
  if (typeof signature !== 'string' || !/^[0-9a-f]{64}$/.test(signature)) return false;
  const expected = Buffer.from(crypto.createHmac('sha256', secret).update(canonicalJson(intent)).digest('hex'), 'hex');
  const given = Buffer.from(signature, 'hex');
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

// Constant-time-ish comparison for private tokens.
function tokensMatch(given, expected) {
  if (typeof given !== 'string' || typeof expected !== 'string') return false;
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

module.exports = {
  loadOrCreateSecret, canonicalJson, buildIntent, signIntent, verifyIntent, tokensMatch,
};
