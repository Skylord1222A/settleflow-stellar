'use strict';
// Soroban deployment + invocation plumbing via @stellar/stellar-sdk.
// Secrets enter only as in-memory keypairs; nothing is logged or returned.

const fs = require('fs');
const sdk = require('@stellar/stellar-sdk');
const { wasmHash } = require('./attest');

// A Freighter-style signer bound to an in-memory keypair.
function nodeSigner(keypair) {
  return sdk.contract.basicNodeSigner(keypair, sdk.Networks.TESTNET);
}

function rpcServer(rpcUrl) {
  return new sdk.rpc.Server(rpcUrl, { allowHttp: false });
}

// SDK v17: SentTransaction carries the hash on sendTransactionResponse (and/or
// the final getTransactionResponse), not as a top-level `.hash`.
function sentHash(sent) {
  const h = sent?.hash
    || sent?.sendTransactionResponse?.hash
    || sent?.getTransactionResponse?.hash
    || sent?.getTransactionResponse?.txHash;
  if (!h) throw new Error(`could not read tx hash from SentTransaction (keys: ${Object.keys(sent || {}).join(',')})`);
  return String(h);
}

// Build a Client for a contract from its wasm file (offline; no network).
async function clientFromWasm(wasmPath, options) {
  const wasm = fs.readFileSync(wasmPath);
  return sdk.contract.Client.fromWasm(wasm, options);
}

// Build a Client for an already-deployed contract (fetches wasm from RPC).
async function clientFromContractId(contractId, options) {
  return sdk.contract.Client.from({ contractId, ...options });
}

// Upload the contract wasm to Soroban (install). Returns { wasmHash, txHash }.
// Skips the upload (returns existing hash, txHash: null) if this exact wasm
// is already installed on-chain.
async function uploadWasm({ rpcUrl, keypair, wasmPath }) {
  const wasm = fs.readFileSync(wasmPath);
  const hash = wasmHash(wasm);
  const server = rpcServer(rpcUrl);

  // Already installed?
  try {
    const existing = await server.getContractWasmByHash(hash, 'hex');
    if (existing && existing.length > 0) {
      return { wasmHash: hash, txHash: null, alreadyInstalled: true };
    }
  } catch { /* not installed yet */ }

  const account = await server.getAccount(keypair.publicKey());
  let tx = new sdk.TransactionBuilder(account, {
    fee: sdk.BASE_FEE,
    networkPassphrase: sdk.Networks.TESTNET,
  })
    .addOperation(sdk.Operation.uploadContractWasm({ wasm }))
    .setTimeout(60)
    .build();

  const sim = await server.simulateTransaction(tx);
  tx = sdk.rpc.assembleTransaction(tx, sim).build();
  tx.sign(keypair);
  const sent = await server.sendTransaction(tx);
  const hashHex = sentHash(sent);
  await pollTransaction(server, hashHex);
  return { wasmHash: hash, txHash: hashHex, alreadyInstalled: false };
}

// Deploy a custom contract from an installed wasm hash. Returns
// { contractId, txHash, client }.
async function deployContract({ rpcUrl, keypair, wasmPath, constructorArgs = null }) {
  const server = rpcServer(rpcUrl);
  const { wasmHash: hash, txHash: uploadTxHash, alreadyInstalled } = await uploadWasm({ rpcUrl, keypair, wasmPath });

  const deployTx = await sdk.contract.Client.deploy(constructorArgs, {
    wasmHash: hash,
    format: 'hex',
    address: keypair.publicKey(),
    rpcUrl,
    networkPassphrase: sdk.Networks.TESTNET,
    publicKey: keypair.publicKey(),
    signTransaction: nodeSigner(keypair),
  });

  const sent = await deployTx.signAndSend();
  const txHash = sentHash(sent);
  // The deploy transaction's parsed result is a Client bound to the new
  // contract ID.
  const deployedClient = deployTx.result;
  const contractId = deployedClient.options.contractId;
  if (!contractId) throw new Error('deploy succeeded but no contract ID was parsed');
  return { contractId, txHash, uploadTxHash, alreadyInstalled, client: deployedClient };
}

// Poll getTransaction until SUCCESS/FAILED.
async function pollTransaction(server, hash, { timeoutMs = 90000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const resp = await server.getTransaction(hash);
    if (resp.status === 'SUCCESS') return resp;
    if (resp.status === 'FAILED') {
      throw new Error(`transaction ${hash} FAILED`);
    }
    if (Date.now() > deadline) throw new Error(`timeout waiting for tx ${hash}`);
    await new Promise((r) => setTimeout(r, 2000));
  }
}

function isTransientNetworkError(err) {
  const msg = String(err && err.message ? err.message : err);
  return /fetch failed|ECONNRESET|ETIMEDOUT|socket hang up|network timeout|503 Service Unavailable|502 Bad Gateway|status code 50[23]/i.test(msg)
    || ['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'UND_ERR_SOCKET'].includes(err?.code);
}

async function withNetworkRetry(fn, { attempts = 5, delayMs = 2500 } = {}) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (!isTransientNetworkError(err) || i === attempts - 1) throw err;
      await new Promise((r) => setTimeout(r, delayMs * (i + 1)));
    }
  }
  throw lastErr;
}

// Invoke a contract method (write). Returns { txHash, result }.
// SDK v17: dynamic client methods return Promise<AssembledTransaction>.
async function invoke(client, method, args, { keypair } = {}) {
  return withNetworkRetry(async () => {
    const tx = await client[method](args);
    const sent = await tx.signAndSend({ signTransaction: nodeSigner(keypair) });
    return { txHash: sentHash(sent), result: tx.result };
  });
}

// Read-only call via simulation (no transaction, no fee).
async function read(client, method, args) {
  return withNetworkRetry(async () => {
    const tx = await client[method](args);
    await tx.simulate();
    return tx.result;
  });
}

module.exports = {
  nodeSigner, rpcServer, clientFromWasm, clientFromContractId, sentHash,
  uploadWasm, deployContract, invoke, read, pollTransaction,
  isTransientNetworkError, withNetworkRetry,
};
