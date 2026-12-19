'use strict';
// Step 3: build check + deploy the settlement-registry contract to
// Soroban TESTNET, then record the contract ID and tx hashes.
//
// The wasm must already be built (see package.json "build:contract").
// This script:
//   1. verifies the wasm file exists and hashes it,
//   2. uploads the wasm to Soroban testnet (skips if already installed),
//   3. deploys a custom contract instance from it (deployer: MERCHANT1),
//   4. writes the contract ID into .env (SETTLEMENT_CONTRACT_ID) and
//      proofs/soroban-deploy.json.
//
// Secrets are read from .env only and never printed.

const fs = require('fs');
const path = require('path');
const config = require('../server/config');
const { parseEnvFile } = require('./lib/wallets');
const { wasmHash } = require('./lib/attest');
const { deployContract } = require('./lib/soroban');

const ENV_PATH = path.join(process.cwd(), '.env');
const WASM_PATH = path.join(process.cwd(), 'contracts', 'settlement-registry', 'settlement_registry.wasm');
const PROOF_PATH = path.join(process.cwd(), 'proofs', 'soroban-deploy.json');

async function main() {
  if (!fs.existsSync(WASM_PATH)) {
    console.error(`wasm not found at ${WASM_PATH}`);
    console.error('build it first: npm run build:contract');
    process.exit(1);
  }
  const env = parseEnvFile(ENV_PATH);
  const secret = env.MERCHANT1_SECRET;
  if (!secret) {
    console.error('.env is missing MERCHANT1_SECRET - run "npm run setup" first');
    process.exit(1);
  }
  const sdk = require('@stellar/stellar-sdk');
  const keypair = sdk.Keypair.fromSecret(secret);

  const hash = wasmHash(fs.readFileSync(WASM_PATH));
  console.log('== SettleFlow Step 3: Soroban deploy (TESTNET) ==');
  console.log(`  wasm:      ${path.relative(process.cwd(), WASM_PATH)}`);
  console.log(`  wasm sha256: ${hash}`);
  console.log(`  rpc:       ${config.SOROBAN_RPC_URL}`);
  console.log(`  deployer:  ${keypair.publicKey()} (public key only)`);

  const deployed = await deployContract({
    rpcUrl: config.SOROBAN_RPC_URL,
    keypair,
    wasmPath: WASM_PATH,
  });

  console.log(`  wasm upload: ${deployed.alreadyInstalled ? 'already installed (skipped)' : `tx ${deployed.uploadTxHash}`}`);
  console.log(`  deploy tx:   ${deployed.txHash}`);
  console.log(`  CONTRACT ID: ${deployed.contractId}`);

  // Persist contract ID in .env (public value; secrets stay untouched).
  let envText = fs.existsSync(ENV_PATH) ? fs.readFileSync(ENV_PATH, 'utf8') : '';
  if (/^SETTLEMENT_CONTRACT_ID=/m.test(envText)) {
    envText = envText.replace(/^SETTLEMENT_CONTRACT_ID=.*$/m, `SETTLEMENT_CONTRACT_ID=${deployed.contractId}`);
    fs.writeFileSync(ENV_PATH, envText, 'utf8');
  } else {
    fs.appendFileSync(ENV_PATH, `\n# --- SettleFlow Step 3 (public value, safe to print) ---\nSETTLEMENT_CONTRACT_ID=${deployed.contractId}\n`, 'utf8');
  }

  const record = {
    runAt: new Date().toISOString(),
    network: 'TESTNET',
    rpc: config.SOROBAN_RPC_URL,
    wasmSha256: hash,
    deployer: keypair.publicKey(),
    uploadTxHash: deployed.uploadTxHash,
    deployTxHash: deployed.txHash,
    contractId: deployed.contractId,
  };
  fs.writeFileSync(PROOF_PATH, JSON.stringify(record, null, 2));
  console.log(`\nWrote ${path.relative(process.cwd(), PROOF_PATH)} and SETTLEMENT_CONTRACT_ID to .env`);
}

main().catch((err) => {
  console.error(`deploy failed: ${err.message}`);
  process.exit(1);
});
