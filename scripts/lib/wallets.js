'use strict';
// Wallet provisioning for SettleFlow Step 2 proofs.
// Secrets are generated once and written ONLY to .env (git-ignored).
// Secret keys are never returned in printable form and never printed.

const fs = require('fs');
const { Keypair } = require('@stellar/stellar-sdk');

const ROLES = ['MERCHANT1', 'MERCHANT2', 'PAYER1', 'PAYER2'];

function parseEnvFile(envPath) {
  const out = {};
  if (!fs.existsSync(envPath)) return out;
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return out;
}

function appendEnvLines(envPath, lines) {
  const existing = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
  const block = (existing.endsWith('\n') || existing === '' ? '' : '\n') +
    '# --- SettleFlow Step 2 wallets (auto-generated) ---\n' + lines.join('\n') + '\n';
  fs.appendFileSync(envPath, block, 'utf8');
}

// Ensure all four role wallets exist in .env. Returns:
//   { roles: { ROLE: { publicKey, keypair } }, created: [ROLE...] }
// keypair objects hold the secret internally but nothing here prints it.
function ensureWallets(envPath) {
  const env = parseEnvFile(envPath);
  const roles = {};
  const created = [];
  const newLines = [];

  for (const role of ROLES) {
    const secret = env[`${role}_SECRET`];
    if (secret) {
      let kp;
      try {
        kp = Keypair.fromSecret(secret);
      } catch {
        throw new Error(`${role}_SECRET in .env is not a valid Stellar secret key`);
      }
      roles[role] = { publicKey: kp.publicKey(), keypair: kp };
    } else {
      const kp = Keypair.random();
      roles[role] = { publicKey: kp.publicKey(), keypair: kp };
      created.push(role);
      newLines.push(`${role}_SECRET=${kp.secret()}`);
      newLines.push(`${role}_PUBLIC=${kp.publicKey()}`);
    }
  }
  if (newLines.length > 0) appendEnvLines(envPath, newLines);
  return { roles, created };
}

module.exports = { ensureWallets, parseEnvFile, ROLES };
