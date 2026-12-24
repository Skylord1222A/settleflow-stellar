'use strict';
// Step 3 on-chain attestation: take a settled proof invoice from the Step 2
// live run, register it on-chain, record every payment, commit the invoice
// hash and the settlement report hash, then READ BACK from the contract and
// verify everything matches the off-chain engine.
//
// Flow (all real Soroban TESTNET transactions, invoker MERCHANT1):
//   1. register_invoice(...)                    -> tx
//   2. record_payment(...) for each payment     -> tx per payment
//   3. record_invoice_hash(memo, sha256)        -> tx
//   4. record_report_hash(memo, sha256)         -> tx
//   5. read back get_invoice / invoice_status /
//      get_invoice_hash / get_report_hash       -> simulation (free)
//   6. assert on-chain == off-chain (status, amounts, hashes)
//
// Exit code 0 only if every check matches. Secrets stay in .env/in-memory.

const fs = require('fs');
const path = require('path');
const config = require('../server/config');
const { Store } = require('../server/store');
const { toStroops } = require('../server/money');
const { parseEnvFile } = require('./lib/wallets');
const {
  invoiceHash, reportHash, dueDateToUnix, ensureCustomerSalt, customerHash,
} = require('./lib/attest');
const { clientFromContractId, invoke, read, isTransientNetworkError, withNetworkRetry } = require('./lib/soroban');

const ENV_PATH = path.join(process.cwd(), '.env');
const STORE_PATH = path.join(process.cwd(), config.DATA_DIR, config.STORE_FILE);
const PROOF_PATH = path.join(process.cwd(), 'proofs', 'onchain-registry.json');

function fail(msg) { throw new Error(msg); }

// SDK v17 parses Result<T, E> contract outputs into an Ok wrapper
// ({ value: T }); enums come back as { tag: 'Paid' }.
const unwrapOk = (v) => (v && typeof v === 'object' && 'value' in v ? v.value : v);
const enumTag = (v) => (v && typeof v === 'object' && 'tag' in v ? v.tag : String(v));

function collectStrings(value, out = []) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const v of value) collectStrings(v, out);
  else if (value && typeof value === 'object') for (const v of Object.values(value)) collectStrings(v, out);
  return out;
}

async function readMaybe(client, method, args) {
  try {
    return await read(client, method, args);
  } catch (err) {
    if (isTransientNetworkError(err)) throw err;
    return null;
  }
}

async function findExistingInvokeTxs({ horizonUrl, publicKey, contractId }) {
  const url = `${horizonUrl.replace(/\/$/, '')}/accounts/${publicKey}/transactions?order=desc&limit=100`;
  const res = await withNetworkRetry(async () => {
    const resp = await fetch(url);
    if ([502, 503].includes(resp.status)) throw new Error(`Request failed with status code ${resp.status}`);
    return resp;
  });
  if (!res.ok) throw new Error(`Horizon transaction lookup failed with status ${res.status}`);
  const data = await res.json();
  const sdk = require('@stellar/stellar-sdk');
  const found = {};
  for (const rec of (data._embedded && data._embedded.records) || []) {
    if (!rec.successful) continue;
    let tx;
    try {
      tx = sdk.TransactionBuilder.fromXDR(rec.envelope_xdr, sdk.Networks.TESTNET);
    } catch {
      continue;
    }
    for (const op of tx.operations) {
      const invokeOp = op.func && op.func.invokeContract;
      if (!invokeOp) continue;
      const json = typeof invokeOp.toJSON === 'function' ? invokeOp.toJSON() : invokeOp;
      const call = json.invoke_contract || json;
      if (call.contract_address !== contractId) continue;
      const fn = call.function_name;
      if (!found[fn]) found[fn] = [];
      found[fn].push({ hash: rec.hash, args: call.args || [] });
    }
  }
  return found;
}

function findExistingTx(txs, token) {
  const match = (txs || []).find((tx) => collectStrings(tx.args).includes(token));
  return match ? match.hash : null;
}

async function main() {
  const env = parseEnvFile(ENV_PATH);
  const contractId = env.SETTLEMENT_CONTRACT_ID;
  const secret = env.MERCHANT1_SECRET;
  if (!contractId) fail('.env is missing SETTLEMENT_CONTRACT_ID - run "npm run deploy" first');
  if (!secret) fail('.env is missing MERCHANT1_SECRET');

  const store = new Store(STORE_PATH);
  // The Step 2 exact-payment proof invoice (PAID, one payment).
  const invoice = store.listInvoices().find((i) => i.customer === 'Exact Co' && i.status === 'PAID')
    || fail('no settled "Exact Co" invoice in data/store.json - run "npm run proof" first');

  const sdk = require('@stellar/stellar-sdk');
  const keypair = sdk.Keypair.fromSecret(secret);

  const salt = ensureCustomerSalt(invoice, store);
  const customerCommitment = customerHash(invoice.customer, salt);
  const invHash = invoiceHash(invoice);
  const repHash = reportHash(invoice);
  const amountStroops = toStroops(invoice.amount);
  const receivedStroops = invoice.payments.reduce((s, p) => s + toStroops(p.amount), 0n);

  console.log('== SettleFlow Step 3: on-chain registry + verification (TESTNET) ==');
  console.log(`  contract:  ${contractId}`);
  console.log(`  invoice:   ${invoice.memoCode} (${invoice.customer})`);
  console.log(`  off-chain: amount=${invoice.amount} ${invoice.asset.code} received=${invoice.receivedAmount} status=${invoice.status}`);
  console.log(`  invoice sha256:  ${invHash}`);
  console.log(`  report sha256:   ${repHash}`);

  const client = await clientFromContractId(contractId, {
    rpcUrl: config.SOROBAN_RPC_URL,
    networkPassphrase: sdk.Networks.TESTNET,
    publicKey: keypair.publicKey(),
    allowHttp: false,
  });

  const txs = {};
  const operator = keypair.publicKey();
  const merchant = keypair.publicKey();
  const operationIdentity = (p) => String(p.operationId || p.pagingToken || p.txId);
  const assetArg = invoice.asset.code === 'XLM' ? { tag: 'NativeXlm' } : { tag: 'Usdc' };

  let existingInvoice = null;
  try {
    existingInvoice = unwrapOk(await read(client, 'get_invoice', { memo_code: invoice.memoCode }));
  } catch (err) {
    if (isTransientNetworkError(err)) throw err;
  }

  let existingTxs = {};
  if (existingInvoice) {
    const expectedAsset = assetArg.tag;
    const matches = String(existingInvoice.memo_code) === invoice.memoCode
      && String(existingInvoice.customer) === customerCommitment
      && String(existingInvoice.merchant) === merchant
      && String(existingInvoice.amount_stroops) === amountStroops.toString()
      && String(existingInvoice.due_date) === dueDateToUnix(invoice.dueDate).toString()
      && enumTag(existingInvoice.asset) === expectedAsset;
    if (!matches) fail(`existing on-chain invoice ${invoice.memoCode} does not match the off-chain proof record`);
    existingTxs = await findExistingInvokeTxs({
      horizonUrl: config.HORIZON_URL,
      publicKey: operator,
      contractId,
    });
    console.log(`  existing on-chain invoice ${invoice.memoCode} matches; resuming`);
  }

  // 1. register invoice (operator auth; merchant stored as data)
  if (existingInvoice) {
    const hash = findExistingTx(existingTxs.register_invoice, invoice.memoCode);
    if (!hash) fail('existing on-chain invoice has no locatable register_invoice transaction');
    txs.registerInvoice = hash;
    console.log(`  register_invoice  already on-chain tx ${hash}`);
  } else {
    const r = await invoke(client, 'register_invoice', {
      operator,
      merchant,
      memo_code: invoice.memoCode,
      customer: customerCommitment,
      amount_stroops: amountStroops,
      asset: assetArg,
      due_date: dueDateToUnix(invoice.dueDate),
    }, { keypair });
    txs.registerInvoice = r.txHash;
    console.log(`  register_invoice  tx ${r.txHash}`);
  }

  // 2. record each payment (operator auth, operation-level identity)
  txs.recordPayment = [];
  const recordedOperationIds = [];
  const existingOperationIds = existingInvoice
    ? (existingInvoice.payment_operation_ids || []).map(String)
    : [];
  for (const p of invoice.payments) {
    const operationId = operationIdentity(p);
    recordedOperationIds.push(operationId);
    if (existingOperationIds.includes(operationId)) {
      const hash = findExistingTx(existingTxs.record_payment, operationId);
      if (!hash) fail(`on-chain payment ${operationId} has no locatable record_payment transaction`);
      txs.recordPayment.push(hash);
      console.log(`  record_payment   already on-chain tx ${hash} (${p.amount} ${p.asset.code})`);
      continue;
    }
    const pr = await invoke(client, 'record_payment', {
      operator,
      memo_code: invoice.memoCode,
      payment: {
        tx_id: p.txId,
        operation_id: operationId,
        from: p.from,
        amount_stroops: toStroops(p.amount),
        asset: assetArg,
      },
    }, { keypair });
    txs.recordPayment.push(pr.txHash);
    console.log(`  record_payment   tx ${pr.txHash} (${p.amount} ${p.asset.code} from ${p.from.slice(0, 8)}…)`);
  }

  // 3. commit invoice hash (operator auth)
  const currentInvHash = existingInvoice
    ? await readMaybe(client, 'get_invoice_hash', { memo_code: invoice.memoCode })
    : null;
  if (currentInvHash && String(currentInvHash) !== invHash) {
    fail(`on-chain invoice hash mismatch: ${currentInvHash}`);
  }
  if (String(currentInvHash) === invHash) {
    const hash = findExistingTx(existingTxs.record_invoice_hash, invHash);
    if (!hash) fail('existing invoice hash has no locatable record_invoice_hash transaction');
    txs.recordInvoiceHash = hash;
    console.log(`  record_invoice_hash  already on-chain tx ${hash}`);
  } else {
    const r = await invoke(client, 'record_invoice_hash', {
      operator,
      memo_code: invoice.memoCode,
      invoice_hash: invHash,
    }, { keypair });
    txs.recordInvoiceHash = r.txHash;
    console.log(`  record_invoice_hash  tx ${r.txHash}`);
  }

  // 4. commit settlement report hash (operator auth)
  const currentRepHash = existingInvoice
    ? await readMaybe(client, 'get_report_hash', { memo_code: invoice.memoCode })
    : null;
  if (currentRepHash && String(currentRepHash) !== repHash) {
    fail(`on-chain report hash mismatch: ${currentRepHash}`);
  }
  if (String(currentRepHash) === repHash) {
    const hash = findExistingTx(existingTxs.record_report_hash, repHash);
    if (!hash) fail('existing report hash has no locatable record_report_hash transaction');
    txs.recordReportHash = hash;
    console.log(`  record_report_hash  already on-chain tx ${hash}`);
  } else {
    const r = await invoke(client, 'record_report_hash', {
      operator,
      memo_code: invoice.memoCode,
      report_hash: repHash,
    }, { keypair });
    txs.recordReportHash = r.txHash;
    console.log(`  record_report_hash  tx ${r.txHash}`);
  }

  // 5. read back
  const checks = [];
  const check = (name, actual, expected) => {
    const ok = String(actual) === String(expected);
    checks.push({ name, actual: String(actual), expected: String(expected), ok });
    console.log(`  VERIFY ${name}: ${ok ? 'MATCH' : `MISMATCH (on-chain=${actual}, off-chain=${expected})`}`);
    return ok;
  };

  const onchainInvoice = unwrapOk(await read(client, 'get_invoice', { memo_code: invoice.memoCode }));
  let allOk = true;
  allOk = check('memo_code', onchainInvoice.memo_code, invoice.memoCode) && allOk;
  allOk = check('customer_hash', onchainInvoice.customer, customerCommitment) && allOk;
  allOk = check('merchant', onchainInvoice.merchant, merchant) && allOk;
  allOk = check('amount_stroops', onchainInvoice.amount_stroops, amountStroops) && allOk;
  allOk = check('received_stroops', onchainInvoice.received_stroops, receivedStroops) && allOk;
  allOk = check('payment_count', onchainInvoice.payment_tx_ids.length, invoice.payments.length) && allOk;
  allOk = check('payment_tx_id[0]', onchainInvoice.payment_tx_ids[0], invoice.payments[0].txId) && allOk;
  allOk = check('payment_operation_count', onchainInvoice.payment_operation_ids.length, invoice.payments.length) && allOk;
  allOk = check('payment_operation_id[0]', onchainInvoice.payment_operation_ids[0], recordedOperationIds[0]) && allOk;

  const onchainStatus = enumTag(unwrapOk(await read(client, 'invoice_status', { memo_code: invoice.memoCode })));
  const statusMap = { Unpaid: 'UNPAID', Partial: 'PARTIAL', Paid: 'PAID', Overpaid: 'OVERPAID' };
  allOk = check('status', statusMap[onchainStatus] || onchainStatus, invoice.status) && allOk;

  const onchainInvoiceHash = await read(client, 'get_invoice_hash', { memo_code: invoice.memoCode });
  allOk = check('invoice_hash', onchainInvoiceHash, invHash) && allOk;

  const onchainReportHash = await read(client, 'get_report_hash', { memo_code: invoice.memoCode });
  allOk = check('report_hash', onchainReportHash, repHash) && allOk;

  // Recompute the hashes from scratch and confirm determinism of the match.
  allOk = check('invoice_hash (recomputed)', invoiceHash(invoice), invHash) && allOk;
  allOk = check('report_hash (recomputed)', reportHash(invoice), repHash) && allOk;

  // Negative on-chain cases: duplicate attestation and unauthorized operator
  // must be rejected without changing recorded state.
  const rejected = async (fn) => {
    try {
      await fn();
      return false;
    } catch (err) {
      if (isTransientNetworkError(err)) throw err;
      return true;
    }
  };
  const firstPayment = invoice.payments[0];
  const duplicateRejected = await rejected(() => invoke(client, 'record_payment', {
    operator,
    memo_code: invoice.memoCode,
    payment: {
      tx_id: firstPayment.txId,
      operation_id: recordedOperationIds[0],
      from: firstPayment.from,
      amount_stroops: toStroops(firstPayment.amount),
      asset: assetArg,
    },
  }, { keypair }));
  allOk = check('duplicate_attestation_rejected', duplicateRejected, true) && allOk;

  const fakeOperator = sdk.Keypair.random().publicKey();
  const unauthorizedRejected = await rejected(() => invoke(client, 'record_payment', {
    operator: fakeOperator,
    memo_code: invoice.memoCode,
    payment: {
      tx_id: 'unauthorized-proof-attempt',
      operation_id: 'unauthorized-proof-op',
      from: firstPayment.from,
      amount_stroops: toStroops(firstPayment.amount),
      asset: assetArg,
    },
  }, { keypair }));
  allOk = check('unauthorized_operator_rejected', unauthorizedRejected, true) && allOk;

  const afterNegatives = unwrapOk(await read(client, 'get_invoice', { memo_code: invoice.memoCode }));
  allOk = check('received_unchanged_after_rejections', afterNegatives.received_stroops, receivedStroops) && allOk;
  allOk = check('payment_count_unchanged_after_rejections', afterNegatives.payment_tx_ids.length, invoice.payments.length) && allOk;

  const record = {
    runAt: new Date().toISOString(),
    network: 'TESTNET',
    contractId,
    invoice: {
      memoCode: invoice.memoCode,
      customerHash: customerCommitment,
      amount: invoice.amount,
      asset: invoice.asset.code,
      status: invoice.status,
      receivedAmount: invoice.receivedAmount,
      paymentTxIds: invoice.payments.map((p) => p.txId),
      paymentOperationIds: recordedOperationIds,
      merchant,
    },
    commitments: { invoiceHash: invHash, reportHash: repHash },
    transactions: txs,
    checks,
    allMatch: allOk,
  };
  if (fs.existsSync(PROOF_PATH)) {
    try {
      const old = JSON.parse(fs.readFileSync(PROOF_PATH, 'utf8'));
      if (old.contractId && old.contractId !== contractId) {
        const legacyPath = path.join(process.cwd(), 'proofs', `onchain-registry-legacy-${old.contractId.slice(0, 4).toLowerCase()}.json`);
        if (!fs.existsSync(legacyPath)) {
          fs.writeFileSync(legacyPath, JSON.stringify({
            legacy: true,
            label: `LEGACY - on-chain proof from superseded contract ${old.contractId}; kept for historical proofs only`,
            ...old,
          }, null, 2));
        }
      }
    } catch { /* keep going - canonical proof below is authoritative */ }
  }
  fs.mkdirSync(path.dirname(PROOF_PATH), { recursive: true });
  fs.writeFileSync(PROOF_PATH, JSON.stringify(record, null, 2));

  console.log(`\n== On-chain verification: ${checks.filter((c) => c.ok).length}/${checks.length} checks matched ==`);
  console.log(`Wrote ${path.relative(process.cwd(), PROOF_PATH)}`);
  process.exitCode = allOk ? 0 : 1;
}

main().catch((err) => {
  console.error(`on-chain registry failed: ${err.message}`);
  process.exit(1);
});
