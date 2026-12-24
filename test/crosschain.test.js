'use strict';
const TEST_MERCHANT_TOKEN = 'test-token-a';
// Offline tests for CCTP V2 cross-chain invoice settlement:
// hook codec, raw V2 message parsing, Iris attestation fetch, Stellar
// mint_and_forward orchestration (mocked), and exactly-once reconciliation
// keyed by the Base Sepolia burn transaction hash. No network, no secrets.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { StrKey } = require('@stellar/stellar-sdk');

const { Store } = require('../server/store');
const { createInvoice } = require('../server/invoices');
const cc = require('../server/crosschain');
const {
  CCTP, OFFSET, contractStrkeyToBytes32, buildHookData, parseHookData,
  parseCctpMessage, assertForwarderRouting, evmSenderAddress, normalizeBurnTxHash,
  fetchIrisAttestation, processCrosschainBurn,
} = cc;

const USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const MERCHANT = 'GAKDEMUODSWEDDC65BH3EGAEAU6X6V6CGYS36VWOIY6FIQFEB4U5XCQK';
const EVM_USER = '0x2f341a6e915fae0a9129b5407f26af4327612533';
const FORWARDER_HEX = contractStrkeyToBytes32(CCTP.forwarderContractId);
const TOKEN_MESSENGER_HEX = contractStrkeyToBytes32(CCTP.tokenMessengerMinterContractId);
const BURN_HASH = `0x${'ab'.repeat(32)}`;
const MINT_HASH = 'cd'.repeat(32);

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function bytes32(hex) {
  const b = Buffer.from(String(hex).replace(/^0x/, ''), 'hex');
  assert.equal(b.length, 32);
  return b;
}

function writeU256(buf, offset, value) {
  const hex = BigInt(value).toString(16).padStart(64, '0');
  Buffer.from(hex, 'hex').copy(buf, offset);
}

function buildMessage({
  version = 1,
  sourceDomain = CCTP.sourceDomain,
  destinationDomain = CCTP.destinationDomain,
  recipient = TOKEN_MESSENGER_HEX,
  destinationCaller = FORWARDER_HEX,
  mintRecipient = FORWARDER_HEX,
  amount = 1000000n,
  maxFee = 156n,
  feeExecuted = 130n,
  hookData,
  nonce = '11'.repeat(32),
  headerSender = '22'.repeat(32),
  messageSender = `0x${'00'.repeat(12)}${EVM_USER.slice(2)}`,
  minFinalityThreshold = 1000,
  finalityThresholdExecuted = 1000,
  burnVersion = 1,
} = {}) {
  const header = Buffer.alloc(148);
  header.writeUInt32BE(version, 0);
  header.writeUInt32BE(sourceDomain, 4);
  header.writeUInt32BE(destinationDomain, 8);
  bytes32(nonce).copy(header, 12);
  bytes32(headerSender).copy(header, 44);
  bytes32(recipient).copy(header, 76);
  bytes32(destinationCaller).copy(header, 108);
  header.writeUInt32BE(minFinalityThreshold, 140);
  header.writeUInt32BE(finalityThresholdExecuted, 144);

  const body = Buffer.alloc(228);
  body.writeUInt32BE(burnVersion, 0);
  bytes32('33'.repeat(32)).copy(body, 4); // burnToken
  bytes32(mintRecipient).copy(body, 36);
  writeU256(body, 68, amount);
  bytes32(messageSender).copy(body, 100);
  writeU256(body, 132, maxFee);
  writeU256(body, 164, feeExecuted);
  writeU256(body, 196, 0n);

  return Buffer.concat([header, body, hookData || buildHookData({ forwardRecipient: MERCHANT, memo: 'SF-ABC234' })]);
}

function irisResponse(messageBuf, overrides = {}) {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      messages: [{
        status: 'complete',
        message: `0x${messageBuf.toString('hex')}`,
        attestation: `0x${'99'.repeat(65)}`,
        cctpVersion: 2,
        eventNonce: '1',
        ...overrides,
      }],
    }),
  };
}

function makeStore(tmp, invoices = []) {
  const store = new Store(path.join(tmp, 'store.json'));
  for (const spec of invoices) {
    createInvoice(store, {
      customer: 'Cross Co',
      amount: spec.amount,
      asset: 'USDC',
      dueDate: '2026-12-31',
      receivingWallet: MERCHANT,
    }, { usdcIssuer: USDC_ISSUER });
    // createInvoice generates a random memo; overwrite to deterministic test memo.
    if (spec.memo) {
      const inv = store.listInvoices()[store.listInvoices().length - 1];
      inv.memoCode = spec.memo;
      store.save();
    }
  }
  return store;
}

// ---------------------------------------------------------------------------
// A. hook codec + message parser

test('cctp: forwarder strkey decodes to 32 raw bytes', () => {
  assert.match(FORWARDER_HEX, /^0x[0-9a-f]{64}$/);
  assert.deepEqual(Buffer.from(FORWARDER_HEX.slice(2), 'hex'), Buffer.from(StrKey.decodeContract(CCTP.forwarderContractId)));
  assert.throws(() => contractStrkeyToBytes32(MERCHANT), /invalid Stellar contract/i);
});

test('cctp: buildHookData layout is 24 zero magic + version 0 + len + G strkey + trailing memo', () => {
  const hook = buildHookData({ forwardRecipient: MERCHANT, memo: 'SF-ABC234' });
  assert.equal(hook.length, 32 + 56 + 9);
  assert.deepEqual([...hook.subarray(0, 24)], new Array(24).fill(0));
  assert.equal(hook.readUInt32BE(24), 0);
  assert.equal(hook.readUInt32BE(28), 56);
  assert.equal(hook.subarray(32, 88).toString('utf8'), MERCHANT);
  assert.equal(hook.subarray(88).toString('utf8'), 'SF-ABC234');
  // without memo
  const bare = buildHookData({ forwardRecipient: MERCHANT });
  assert.equal(bare.length, 88);
});

test('cctp: buildHookData rejects bad recipients and malformed memos', () => {
  assert.throws(() => buildHookData({ forwardRecipient: 'not-a-key', memo: 'SF-ABC234' }), /invalid forwardRecipient/i);
  assert.throws(() => buildHookData({ forwardRecipient: MERCHANT, memo: 'INVALID' }), /memo must match SF-XXXXXX/i);
  assert.throws(() => buildHookData({}), /invalid forwardRecipient/i);
});

test('cctp: parseHookData roundtrips recipient + trailing memo and rejects corruption', () => {
  const hook = buildHookData({ forwardRecipient: MERCHANT, memo: 'SF-ABC234' });
  const parsed = parseHookData(hook);
  assert.equal(parsed.version, 0);
  assert.equal(parsed.forwardRecipient, MERCHANT);
  assert.equal(parsed.memo, 'SF-ABC234');
  assert.equal(parsed.extraText, 'SF-ABC234');

  const badMagic = Buffer.from(hook); badMagic[0] = 1;
  assert.throws(() => parseHookData(badMagic), /magic/i);
  const badVersion = Buffer.from(hook); badVersion.writeUInt32BE(1, 24);
  assert.throws(() => parseHookData(badVersion), /version/i);
  const badLen = Buffer.from(hook); badLen.writeUInt32BE(999, 28);
  assert.throws(() => parseHookData(badLen), /length/i);
  assert.throws(() => parseHookData(Buffer.alloc(10)), /too short/i);
  const noMemo = parseHookData(buildHookData({ forwardRecipient: MERCHANT }));
  assert.equal(noMemo.memo, null);
});

test('cctp: parseCctpMessage reads V2 header, BurnMessageV2 fields and hookData at offset 376', () => {
  const msg = buildMessage({ amount: 1000000n, feeExecuted: 130n, maxFee: 156n });
  assert.equal(OFFSET.hookData, 376);
  const parsed = parseCctpMessage(`0x${msg.toString('hex')}`);
  assert.equal(parsed.version, 1);
  assert.equal(parsed.sourceDomain, 6);
  assert.equal(parsed.destinationDomain, 27);
  assert.equal(parsed.nonce, `0x${'11'.repeat(32)}`);
  assert.equal(parsed.recipient, TOKEN_MESSENGER_HEX.toLowerCase());
  assert.equal(parsed.destinationCaller, FORWARDER_HEX.toLowerCase());
  assert.equal(parsed.minFinalityThreshold, 1000);
  assert.equal(parsed.finalityThresholdExecuted, 1000);
  assert.equal(parsed.burnVersion, 1);
  assert.equal(parsed.mintRecipient, FORWARDER_HEX.toLowerCase());
  assert.equal(parsed.amount, 1000000n);
  assert.equal(parsed.maxFee, 156n);
  assert.equal(parsed.feeExecuted, 130n);
  assert.equal(parsed.messageSender, `0x${'00'.repeat(12)}${EVM_USER.slice(2)}`);
  assert.equal(parsed.hook.forwardRecipient, MERCHANT);
  assert.equal(parsed.hook.memo, 'SF-ABC234');
  assert.equal(parsed.hookError, null);
});

test('cctp: parseCctpMessage rejects truncated messages and records malformed hooks', () => {
  assert.throws(() => parseCctpMessage(Buffer.alloc(100)), /too short/i);
  assert.throws(() => parseCctpMessage('0xzz'), /not valid hex/i);
  const badHook = Buffer.from(buildHookData({ forwardRecipient: MERCHANT, memo: 'SF-ABC234' }));
  badHook[5] = 9;
  const parsed = parseCctpMessage(buildMessage({ hookData: badHook }));
  assert.equal(parsed.hook, null);
  assert.match(parsed.hookError, /magic/i);
});

test('cctp: assertForwarderRouting requires TokenMessengerMinter recipient and CctpForwarder caller/mintRecipient', () => {
  const good = parseCctpMessage(buildMessage());
  assert.doesNotThrow(() => assertForwarderRouting(good));
  const other = `0x${'44'.repeat(32)}`;
  assert.throws(
    () => assertForwarderRouting(parseCctpMessage(buildMessage({ recipient: other }))),
    /recipient.*TokenMessengerMinter/i
  );
  for (const field of ['destinationCaller', 'mintRecipient']) {
    const msg = buildMessage({ [field]: other });
    assert.throws(() => assertForwarderRouting(parseCctpMessage(msg)), new RegExp(`${field}.*CctpForwarder`, 'i'));
  }
});

test('cctp: evmSenderAddress extracts right-aligned EVM address; burn hashes normalize', () => {
  assert.equal(evmSenderAddress(`0x${'00'.repeat(12)}${EVM_USER.slice(2)}`), EVM_USER);
  assert.equal(evmSenderAddress('0x1234'), null);
  assert.equal(normalizeBurnTxHash(BURN_HASH.toUpperCase()), BURN_HASH);
  assert.equal(normalizeBurnTxHash(BURN_HASH.slice(2)), BURN_HASH);
  assert.equal(normalizeBurnTxHash('0xdeadbeef'), null);
  assert.equal(normalizeBurnTxHash(null), null);
});

// ---------------------------------------------------------------------------
// B. Iris attestation polling

test('iris: polls pending until complete and builds the v2 messages URL', async () => {
  const message = buildMessage();
  const urls = [];
  let calls = 0;
  const fetchImpl = async (url) => {
    urls.push(String(url));
    calls += 1;
    if (calls === 1) return { ok: true, status: 200, json: async () => ({ messages: [{ status: 'pending_confirmations', message: '', attestation: '' }] }) };
    return irisResponse(message);
  };
  const att = await fetchIrisAttestation({ burnTxHash: BURN_HASH, fetchImpl, intervalMs: 0, timeoutMs: 1000, sleepImpl: async () => {} });
  assert.equal(att.attempts, 2);
  assert.equal(att.status, 'complete');
  assert.equal(att.attestation, `0x${'99'.repeat(65)}`);
  assert.ok(urls[0].includes('/v2/messages/6?transactionHash='));
  assert.ok(urls[0].includes(BURN_HASH));
});

test('iris: 404/empty stays pending; timeout and non-404 errors are explicit', async () => {
  const pendingFetch = async () => ({ ok: false, status: 404, text: async () => 'not found' });
  await assert.rejects(
    () => fetchIrisAttestation({ burnTxHash: BURN_HASH, fetchImpl: pendingFetch, timeoutMs: 0, intervalMs: 0, sleepImpl: async () => {} }),
    /attestation not complete/i
  );
  const failFetch = async () => ({ ok: false, status: 500, text: async () => 'boom' });
  await assert.rejects(
    () => fetchIrisAttestation({ burnTxHash: BURN_HASH, fetchImpl: failFetch, timeoutMs: 0, intervalMs: 0 }),
    /Iris attestation 500/i
  );
  await assert.rejects(() => fetchIrisAttestation({ burnTxHash: '0xbad' }), /32-byte 0x-prefixed/i);
});

// ---------------------------------------------------------------------------
// C. processCrosschainBurn: exact, partial, wrong memo, exactly-once
// All fetch + Stellar calls are mocked; the store and engine are real.

function makeProcessor(store, messageBuf, { mintCalls = [] } = {}) {
  return {
    deps: {
      fetchImpl: async () => irisResponse(messageBuf),
      timeoutMs: 0,
      intervalMs: 0,
      sleepImpl: async () => {},
      usdcIssuer: USDC_ISSUER,
      relayerSecret: 'test-only-never-used',
      rpcUrl: 'https://rpc.invalid',
      mintAndForward: async (args) => {
        mintCalls.push(args);
        return { txHash: MINT_HASH, ledger: 777 };
      },
    },
    mintCalls,
  };
}

test('crosschain exact: 1.0 USDC burn minus 130 fee units -> PAID, once', async () => {
  const tmp = tmpDir('sf-cctp-exact-');
  try {
    const store = makeStore(tmp, [{ amount: '0.99987', memo: 'SF-ABC234' }]);
    const message = buildMessage({
      amount: 1000000n,
      feeExecuted: 130n,
      hookData: buildHookData({ forwardRecipient: MERCHANT, memo: 'SF-ABC234' }),
    });
    const { deps, mintCalls } = makeProcessor(store, message);
    const first = await processCrosschainBurn(store, { burnTxHash: BURN_HASH, ...deps });
    assert.equal(first.ok, true);
    assert.equal(first.duplicate, false);
    assert.equal(first.status, 'PAID');
    assert.equal(first.invoiceMemo, 'SF-ABC234');
    assert.equal(first.amount, '0.99987');
    assert.equal(first.feeExecutedCanonical, '130');
    assert.equal(first.mintTxHash, MINT_HASH);
    assert.equal(mintCalls.length, 1);
    assert.equal(mintCalls[0].message, `0x${message.toString('hex')}`);
    assert.equal(mintCalls[0].attestation, `0x${'99'.repeat(65)}`);
    const inv = store.getInvoiceByMemo('SF-ABC234');
    assert.equal(inv.receivedAmount, '0.99987');
    assert.equal(inv.payments.length, 1);
    assert.equal(inv.payments[0].txId, BURN_HASH);
    assert.equal(inv.payments[0].from, EVM_USER);
    assert.equal(inv.payments[0].asset.issuer, USDC_ISSUER);

    const second = await processCrosschainBurn(store, { burnTxHash: BURN_HASH.toUpperCase(), ...deps });
    assert.equal(second.duplicate, true);
    assert.equal(second.status, 'PAID');
    assert.equal(mintCalls.length, 1, 'duplicate burn must not invoke Stellar again');
    assert.equal(store.getInvoiceByMemo('SF-ABC234').payments.length, 1);
    assert.equal(store.getInvoiceByMemo('SF-ABC234').receivedAmount, '0.99987');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('crosschain partial: 0.5 USDC burn minus fee units -> PARTIAL with net amount credited', async () => {
  const tmp = tmpDir('sf-cctp-partial-');
  try {
    const store = makeStore(tmp, [{ amount: '0.5', memo: 'SF-ABC234' }]);
    const message = buildMessage({
      amount: 500000n,
      feeExecuted: 65n,
      hookData: buildHookData({ forwardRecipient: MERCHANT, memo: 'SF-ABC234' }),
    });
    const { deps } = makeProcessor(store, message);
    const r = await processCrosschainBurn(store, { burnTxHash: BURN_HASH, ...deps });
    assert.equal(r.status, 'PARTIAL');
    assert.equal(r.amount, '0.499935');
    const inv = store.getInvoiceByMemo('SF-ABC234');
    assert.equal(inv.status, 'PARTIAL');
    assert.equal(inv.receivedAmount, '0.499935');
    assert.equal(inv.payments.length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('crosschain wrong memo: valid burn with another SF memo -> UNMATCHED, exactly-once', async () => {
  const tmp = tmpDir('sf-cctp-wrong-');
  try {
    const store = makeStore(tmp, [{ amount: '0.5', memo: 'SF-ABC234' }]);
    const message = buildMessage({
      amount: 500000n,
      feeExecuted: 65n,
      hookData: buildHookData({ forwardRecipient: MERCHANT, memo: 'SF-ZZZ999' }),
    });
    const { deps, mintCalls } = makeProcessor(store, message);
    const r = await processCrosschainBurn(store, { burnTxHash: BURN_HASH, ...deps });
    assert.equal(r.status, 'UNMATCHED');
    assert.equal(r.memo, 'SF-ZZZ999');
    assert.equal(r.invoiceMemo, null);
    assert.equal(store.getInvoiceByMemo('SF-ABC234').status, 'UNPAID');
    assert.equal(store.getInvoiceByMemo('SF-ABC234').payments.length, 0);
    assert.ok(store.listUnmatchedTxIds().includes(BURN_HASH));
    assert.ok(store.listPayments().some((p) => p.txId === BURN_HASH && p.memo === 'SF-ZZZ999'));
    assert.equal(mintCalls.length, 1);

    const again = await processCrosschainBurn(store, { burnTxHash: BURN_HASH, ...deps });
    assert.equal(again.duplicate, true);
    assert.equal(again.status, 'UNMATCHED');
    assert.equal(mintCalls.length, 1);
    assert.equal(store.listPayments().filter((p) => p.txId === BURN_HASH).length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('crosschain rejects bad routing, domain and missing memo before calling Stellar', async () => {
  const tmp = tmpDir('sf-cctp-reject-');
  try {
    const store = makeStore(tmp, []);
    const other = `0x${'44'.repeat(32)}`;
    const cases = [
      [buildMessage({ destinationCaller: other }), /destinationCaller.*CctpForwarder/i],
      [buildMessage({ sourceDomain: 7 }), /unexpected CCTP source domain/i],
      [buildMessage({ destinationDomain: 28 }), /unexpected CCTP destination domain/i],
      [buildMessage({ hookData: buildHookData({ forwardRecipient: MERCHANT }) }), /no trailing SF-XXXXXX/i],
      [buildMessage({ hookData: Buffer.from('00'.repeat(40), 'hex') }), /invalid CctpForwarder hook/i],
      [buildMessage({ amount: 100n, feeExecuted: 130n }), /feeExecuted exceeds burn amount/i],
      [buildMessage({ amount: 100n, feeExecuted: 100n }), /net minted amount is zero/i],
    ];
    for (const [message, re] of cases) {
      const { deps, mintCalls } = makeProcessor(store, message);
      await assert.rejects(() => processCrosschainBurn(store, { burnTxHash: BURN_HASH, ...deps }), re);
      assert.equal(mintCalls.length, 0);
    }
    await assert.rejects(() => processCrosschainBurn(store, { burnTxHash: 'nope', usdcIssuer: USDC_ISSUER }), /32-byte 0x-prefixed/i);
    assert.equal(store.listPayments().length, 0);
    assert.equal(store.listInvoices().length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('crosschain processor passes relayer config through to mintAndForward', async () => {
  const tmp = tmpDir('sf-cctp-args-');
  try {
    const store = makeStore(tmp, [{ amount: '0.99987', memo: 'SF-ABC234' }]);
    const message = buildMessage({ amount: 1000000n, feeExecuted: 130n });
    const calls = [];
    await processCrosschainBurn(store, {
      burnTxHash: BURN_HASH,
      usdcIssuer: USDC_ISSUER,
      rpcUrl: 'https://soroban.invalid',
      relayerSecret: 'test-secret',
      forwarderContractId: CCTP.forwarderContractId,
      fetchImpl: async () => irisResponse(message),
      timeoutMs: 0,
      intervalMs: 0,
      mintAndForward: async (args) => { calls.push(args); return { txHash: MINT_HASH, ledger: 1 }; },
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].rpcUrl, 'https://soroban.invalid');
    assert.equal(calls[0].relayerSecret, 'test-secret');
    assert.equal(calls[0].forwarderContractId, CCTP.forwarderContractId);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('crosschain recovery: crash after mint before saving credits exactly once on retry without re-minting', async () => {
  const tmp = tmpDir('sf-cctp-recover-');
  try {
    const store = makeStore(tmp, [{ amount: '0.99987', memo: 'SF-ABC234' }]);
    const message = buildMessage({
      amount: 1000000n,
      feeExecuted: 130n,
      hookData: buildHookData({ forwardRecipient: MERCHANT, memo: 'SF-ABC234' }),
    });
    const originalSave = store.save.bind(store);
    let armed = false;
    let postMintSaves = 0;
    store.save = function patchedSave() {
      if (armed) {
        postMintSaves += 1;
        if (postMintSaves === 1) throw new Error('simulated crash after mint');
      }
      return originalSave();
    };
    const firstMint = async () => {
      armed = true;
      return { txHash: MINT_HASH, ledger: 777 };
    };
    await assert.rejects(
      () => processCrosschainBurn(store, {
        burnTxHash: BURN_HASH,
        usdcIssuer: USDC_ISSUER,
        relayerSecret: 'test-only-never-used',
        rpcUrl: 'https://rpc.invalid',
        fetchImpl: async () => irisResponse(message),
        timeoutMs: 0,
        intervalMs: 0,
        mintAndForward: firstMint,
      }),
      /simulated crash after mint/
    );

    // Simulate restart from the durable file: invoice is still UNPAID, but
    // the pre-mint recovery record with exact payment data survived.
    const restarted = new Store(path.join(tmp, 'store.json'));
    assert.equal(restarted.getInvoiceByMemo('SF-ABC234').status, 'UNPAID');
    assert.equal(restarted.listPayments().length, 0);
    assert.equal(restarted.getCrosschain(BURN_HASH).status, 'pending');

    const retry = await processCrosschainBurn(restarted, {
      burnTxHash: BURN_HASH,
      usdcIssuer: USDC_ISSUER,
      relayerSecret: 'test-only-never-used',
      rpcUrl: 'https://rpc.invalid',
      fetchImpl: async () => { throw new Error('Iris must not be fetched on recovery'); },
      mintAndForward: async () => { throw new Error('mint_and_forward must not be called twice'); },
    });
    assert.equal(retry.ok, true);
    assert.equal(retry.recovered, true);
    assert.equal(retry.status, 'PAID');
    assert.equal(retry.invoiceMemo, 'SF-ABC234');
    const inv = restarted.getInvoiceByMemo('SF-ABC234');
    assert.equal(inv.status, 'PAID');
    assert.equal(inv.receivedAmount, '0.99987');
    assert.equal(inv.payments.length, 1);
    assert.equal(inv.payments[0].txId, BURN_HASH);
    assert.equal(restarted.getCrosschain(BURN_HASH).status, 'complete');

    // A later retry after reload remains a duplicate and never double-credits.
    const reloaded = new Store(path.join(tmp, 'store.json'));
    const again = await processCrosschainBurn(reloaded, {
      burnTxHash: BURN_HASH,
      usdcIssuer: USDC_ISSUER,
      relayerSecret: 'test-only-never-used',
      rpcUrl: 'https://rpc.invalid',
      fetchImpl: async () => { throw new Error('Iris must not be fetched on duplicate'); },
      mintAndForward: async () => { throw new Error('mint_and_forward must not be called twice'); },
    });
    assert.equal(again.duplicate, true);
    assert.equal(again.status, 'PAID');
    assert.equal(reloaded.getInvoiceByMemo('SF-ABC234').payments.length, 1);
    assert.equal(reloaded.getInvoiceByMemo('SF-ABC234').receivedAmount, '0.99987');
    assert.equal(reloaded.listPayments().filter((p) => p.txId === BURN_HASH).length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('crosschain recovery: crash after preserving mint result credits once and returns the persisted mint hash', async () => {
  const tmp = tmpDir('sf-cctp-recover2-');
  try {
    const store = makeStore(tmp, [{ amount: '0.99987', memo: 'SF-ABC234' }]);
    const message = buildMessage({ amount: 1000000n, feeExecuted: 130n });
    const originalSave = store.save.bind(store);
    let armed = false;
    let postMintSaves = 0;
    store.save = function patchedSave() {
      if (armed) {
        postMintSaves += 1;
        if (postMintSaves === 2) throw new Error('simulated crash before reconciliation save');
      }
      return originalSave();
    };
    await assert.rejects(
      () => processCrosschainBurn(store, {
        burnTxHash: BURN_HASH,
        usdcIssuer: USDC_ISSUER,
        relayerSecret: 'test-only-never-used',
        rpcUrl: 'https://rpc.invalid',
        fetchImpl: async () => irisResponse(message),
        timeoutMs: 0,
        intervalMs: 0,
        mintAndForward: async () => {
          armed = true;
          return { txHash: MINT_HASH, ledger: 888 };
        },
      }),
      /simulated crash before reconciliation/
    );

    const restarted = new Store(path.join(tmp, 'store.json'));
    assert.equal(restarted.getInvoiceByMemo('SF-ABC234').status, 'UNPAID');
    assert.equal(restarted.getCrosschain(BURN_HASH).status, 'minted');
    assert.equal(restarted.getCrosschain(BURN_HASH).mintTxHash, MINT_HASH);

    const retry = await processCrosschainBurn(restarted, {
      burnTxHash: BURN_HASH,
      usdcIssuer: USDC_ISSUER,
      relayerSecret: 'test-only-never-used',
      rpcUrl: 'https://rpc.invalid',
      fetchImpl: async () => { throw new Error('Iris must not be fetched on recovery'); },
      mintAndForward: async () => { throw new Error('mint_and_forward must not be called twice'); },
    });
    assert.equal(retry.recovered, true);
    assert.equal(retry.status, 'PAID');
    assert.equal(retry.mintTxHash, MINT_HASH);
    assert.equal(retry.mintLedger, 888);
    assert.equal(restarted.getInvoiceByMemo('SF-ABC234').payments.length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('crosschain: Contract #13 mint failure maps to clear USDC trustline message and resume succeeds after fixing trustline', async () => {
  const tmp = tmpDir('sf-cctp-contract13-');
  try {
    const store = makeStore(tmp, [{ amount: '0.99987', memo: 'SF-ABC234' }]);
    const message = buildMessage({
      amount: 1000000n,
      feeExecuted: 130n,
      hookData: buildHookData({ forwardRecipient: MERCHANT, memo: 'SF-ABC234' }),
    });
    const { deps } = makeProcessor(store, message);
    await assert.rejects(
      () => processCrosschainBurn(store, {
        burnTxHash: BURN_HASH,
        ...deps,
        mintAndForward: async () => { throw new Error('HostError: Error(Contract, #13)'); },
      }),
      (err) => {
        assert.equal(err.statusCode, 400);
        assert.equal(err.code, 'NO_TRUSTLINE');
        assert.match(err.message, /Contract #13/);
        assert.match(err.message, /USDC trustline/i);
        assert.ok(err.message.includes(USDC_ISSUER));
        assert.ok(err.message.includes(MERCHANT));
        assert.match(err.message, /Resume interrupted payment/i);
        assert.match(err.message, /do not pay again/i);
        return true;
      }
    );
    assert.equal(store.getInvoiceByMemo('SF-ABC234').status, 'UNPAID');
    assert.equal(store.getInvoiceByMemo('SF-ABC234').payments.length, 0);

    const retry = makeProcessor(store, message);
    const result = await processCrosschainBurn(store, { burnTxHash: BURN_HASH, ...retry.deps });
    assert.equal(result.status, 'PAID');
    assert.equal(result.duplicate, false);
    assert.equal(retry.mintCalls.length, 1);
    assert.equal(store.getInvoiceByMemo('SF-ABC234').status, 'PAID');
    assert.equal(store.getInvoiceByMemo('SF-ABC234').payments.length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// D. HTTP API route

let server = null;
let serverTmp = null;
let baseUrl = '';

before(async () => {
  serverTmp = tmpDir('sf-cctp-api-');
  process.env.PORT = '0';
  process.env.DATA_DIR = serverTmp;
  process.env.DEMO_SEED = '0';
  process.env.NODE_ENV = 'test';
  process.env.MERCHANT_TOKENS = 'test-token-a=default,test-token-b=tenant-b';
  process.env.WATCH_WALLETS = ',';
  delete process.env.CROSSCHAIN_RELAYER_SECRET;
  const mod = require('../server/index');
  server = mod.server;
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://localhost:${server.address().port}`;
});

after(async () => {
  if (server) {
    await new Promise((resolve) => {
      server.close(resolve);
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    });
  }
  if (serverTmp) fs.rmSync(serverTmp, { recursive: true, force: true });
});

test('api crosschain: unconfigured relayer is 503, malformed body is 400', async () => {
  const res = await fetch(`${baseUrl}/api/crosschain/process`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TEST_MERCHANT_TOKEN}` },
    body: JSON.stringify({ burnTxHash: BURN_HASH }),
  });
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.code, 'RELAYER_NOT_CONFIGURED');
  assert.match(body.error, /hosted cross-chain relayer not configured/i);
  assert.match(body.error, /CROSSCHAIN_RELAYER_SECRET/);
  assert.match(body.error, /do not pay again/i);
  assert.match(body.error, /Resume interrupted payment/i);

  const bad = await fetch(`${baseUrl}/api/crosschain/process`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TEST_MERCHANT_TOKEN}` },
    body: '{',
  });
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /invalid JSON/i);

  const arr = await fetch(`${baseUrl}/api/crosschain/process`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TEST_MERCHANT_TOKEN}` },
    body: '[]',
  });
  assert.equal(arr.status, 400);
});

test('api crosschain: GET/PUT are not routed (404)', async () => {
  for (const method of ['GET', 'PUT', 'DELETE']) {
    const res = await fetch(`${baseUrl}/api/crosschain/process`, { method, headers: { Authorization: `Bearer ${TEST_MERCHANT_TOKEN}` } });
    assert.equal(res.status, 404, method);
  }
});
