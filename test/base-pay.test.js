'use strict';
// Phase 4: pay a USDC invoice from a Base Sepolia browser wallet through
// Circle CCTP V2. Offline tests: fee gross-up math, wallet calldata + fee-aware
// plan, buyer endpoint token gating/validation, burn ownership checks, and the
// pay.html browser-wallet/progress/resume flow with mocked EIP-1193 wallet,
// mocked Base RPC and mocked server endpoints. No network, no secrets.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { decodeFunctionData, erc20Abi } = require('viem');

const { Store } = require('../server/store');
const { createInvoice } = require('../server/invoices');
const { checkUsdcTrustline } = require('../server/horizon');
const cc = require('../server/crosschain');
const bp = require('../server/base-pay');
const {
  CCTP, buildHookData, parseHookData,
} = cc;
const {
  BASE_SEPOLIA, TOKEN_MESSENGER_V2_ABI, canonicalToDecimal,
  basePaymentTarget, buildBasePaymentPlan, prepareBasePayment, processBasePayment,
} = bp;

const ROOT = path.join(__dirname, '..');
const USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const USDC = { code: 'USDC', issuer: USDC_ISSUER };
const MERCHANT = 'GAKDEMUODSWEDDC65BH3EGAEAU6X6V6CGYS36VWOIY6FIQFEB4U5XCQK';
const OTHER_WALLET = 'GBGZID6BWPKMW2S46JSAJAL5IIF5TFOO5O7EGRLZ33C6U3GTER5RJRZH';
const EVM_USER = '0x2f341a6e915fae0a9129b5407f26af4327612533';
const FORWARDER_HEX = cc.contractStrkeyToBytes32(CCTP.forwarderContractId);
const TOKEN_MESSENGER_HEX = cc.contractStrkeyToBytes32(CCTP.tokenMessengerMinterContractId);
const BURN_HASH = `0x${'ab'.repeat(32)}`;
const APPROVE_HASH = `0x${'11'.repeat(32)}`;
const BURN_HASH_PAGE = `0x${'22'.repeat(32)}`;
const MINT_HASH = 'cd'.repeat(32);

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => (typeof body === 'string' ? JSON.parse(body) : body),
  };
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
  amount = 1000130n,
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
  bytes32('33'.repeat(32)).copy(body, 4);
  bytes32(mintRecipient).copy(body, 36);
  writeU256(body, 68, amount);
  bytes32(messageSender).copy(body, 100);
  writeU256(body, 132, maxFee);
  writeU256(body, 164, feeExecuted);
  writeU256(body, 196, 0n);

  return Buffer.concat([header, body, hookData || buildHookData({ forwardRecipient: MERCHANT, memo: 'SF-ABC234' })]);
}

function irisResponse(messageBuf) {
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
      }],
    }),
  };
}

function makeStore(tmp, invoices = []) {
  const store = new Store(path.join(tmp, 'store.json'));
  for (const spec of invoices) {
    createInvoice(store, {
      customer: 'Base Pay Co',
      amount: spec.amount,
      asset: spec.asset || 'USDC',
      dueDate: '2026-12-31',
      receivingWallet: spec.receivingWallet || MERCHANT,
    }, { usdcIssuer: USDC_ISSUER });
    const created = store.listInvoices()[store.listInvoices().length - 1];
    if (spec.memo) created.memoCode = spec.memo;
    if (spec.receivedAmount !== undefined) created.receivedAmount = spec.receivedAmount;
    if (spec.status) created.status = spec.status;
    store.save();
  }
  return store;
}

function fixtureInvoice(patch = {}) {
  return {
    id: 'inv-base-1',
    memoCode: 'SF-ABC234',
    customer: 'Base Pay Co',
    amount: '10.0',
    asset: USDC,
    dueDate: '2026-12-31',
    receivingWallet: MERCHANT,
    createdAt: '2026-12-23T00:00:00.000Z',
    payments: [],
    receivedAmount: '0.0',
    status: 'UNPAID',
    ...patch,
  };
}

function planFixture(overrides = {}) {
  return {
    network: 'BASE_SEPOLIA',
    chainId: 84532,
    chainIdHex: '0x14a34',
    memo: 'SF-ABC234',
    remaining: '10.0',
    targetCanonical: '10000000',
    target: '10.0',
    burnAmountCanonical: '10001300',
    burnAmount: '10.0013',
    netCanonical: '10000000',
    net: '10.0',
    usdcToken: CCTP.baseSepoliaUsdc,
    tokenMessengerV2: CCTP.tokenMessengerV2,
    fee: { minimumFee: 1.3, maxFee: '0.00156', maxFeeCanonical: '1560', protocolFee: '0.0013', protocolFeeCanonical: '1300' },
    calls: {
      approve: { to: CCTP.baseSepoliaUsdc, data: '0x095ea7b3approve', value: '0x0' },
      burn: { to: CCTP.tokenMessengerV2, data: '0xburndata', value: '0x0' },
    },
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// A. Fee gross-up

test('base fee: grossUpBurnAmount produces the exact net and the minimal burn amount', () => {
  const targets = [1n, 2n, 100n, 99987n, 500000n, 1000000n, 123456789n, 10000000n];
  const fees = [0, 1.3, 25, 500, 9999.99];
  for (const fee of fees) {
    for (const target of targets) {
      const burn = cc.grossUpBurnAmount(target, fee);
      const { protocolFee } = cc.calculateFastFee(burn, fee);
      assert.equal(burn - protocolFee, target, `net mismatch target=${target} fee=${fee}`);
      if (burn > target) {
        const prev = burn - 1n;
        const prevFee = cc.calculateFastFee(prev, fee).protocolFee;
        assert.ok(prev - prevFee < target, `burn not minimal target=${target} fee=${fee}`);
      }
    }
  }
});

test('base fee: grossUpBurnAmount rejects invalid inputs', () => {
  assert.throws(() => cc.grossUpBurnAmount(0n, 1.3), /positive BigInt/i);
  assert.throws(() => cc.grossUpBurnAmount(-5n, 1.3), /positive BigInt/i);
  assert.throws(() => cc.grossUpBurnAmount('100', 1.3), /positive BigInt/i);
  assert.doesNotThrow(() => cc.grossUpBurnAmount(100n, 1.3));
  assert.throws(() => cc.grossUpBurnAmount(100n, -1), /invalid fast-transfer fee/i);
  assert.throws(() => cc.grossUpBurnAmount(100n, 10000), /invalid fast-transfer fee/i);
  assert.throws(() => cc.grossUpBurnAmount(100n, Number.NaN), /invalid fast-transfer fee/i);
});

test('base fee: calculateFastFee uses floor protocol fee and 120% max fee', () => {
  const r = cc.calculateFastFee(1000130n, 1.3);
  assert.equal(r.protocolFee, 130n);
  assert.equal(r.maxFee, 156n);
  assert.equal(cc.calculateFastFee(1000000n, 0).protocolFee, 0n);
  assert.equal(cc.calculateFastFee(1000000n, 0).maxFee, 0n);
  const odd = cc.calculateFastFee(123456789n, 1.3);
  assert.equal(odd.protocolFee, 16049n);
  assert.equal(odd.maxFee, 19258n);
});

// ---------------------------------------------------------------------------
// B. Fee-aware plan + wallet calldata

test('base plan: 6-decimal canonical formatting and partial remainder target', () => {
  assert.equal(canonicalToDecimal(0n), '0.0');
  assert.equal(canonicalToDecimal(1n), '0.000001');
  assert.equal(canonicalToDecimal(1000000n), '1.0');
  assert.equal(canonicalToDecimal(10001300n), '10.0013');
  const target = basePaymentTarget(fixtureInvoice({ amount: '10.0', receivedAmount: '3.25' }));
  assert.equal(target.remaining, '6.75');
  assert.equal(target.targetCanonical, 6750000n);
});

test('base plan: rejects non-USDC, settled, malformed and 7-decimal remainders', () => {
  assert.throws(() => basePaymentTarget(null), /invoice is required/i);
  assert.throws(() => basePaymentTarget(fixtureInvoice({ asset: { code: 'XLM' } })), (e) => e.code === 'UNSUPPORTED_ASSET' && e.statusCode === 400);
  assert.throws(() => basePaymentTarget(fixtureInvoice({ status: 'PAID', receivedAmount: '10.0' })), (e) => e.code === 'ALREADY_SETTLED' && e.statusCode === 409);
  assert.throws(() => basePaymentTarget(fixtureInvoice({ amount: '10.0', receivedAmount: '10.0' })), (e) => e.code === 'ALREADY_SETTLED');
  assert.throws(() => basePaymentTarget(fixtureInvoice({ amount: '0.0000001' })), (e) => e.code === 'UNSUPPORTED_PRECISION' && e.statusCode === 400);
  assert.throws(() => basePaymentTarget(fixtureInvoice({ amount: '1.0000001', receivedAmount: '0.0' })), (e) => e.code === 'UNSUPPORTED_PRECISION');
});

test('base plan: builds approve + depositForBurnWithHook calldata with fee gross-up and invoice hook', () => {
  const inv = fixtureInvoice({ amount: '10.0' });
  const plan = buildBasePaymentPlan({ invoice: inv, feeQuote: { minimumFee: 1.3, finalityThreshold: 1000 } });
  assert.equal(plan.network, 'BASE_SEPOLIA');
  assert.equal(plan.chainId, 84532);
  assert.equal(plan.chainIdHex, '0x14a34');
  assert.equal(plan.sourceDomain, 6);
  assert.equal(plan.destinationDomain, 27);
  assert.equal(plan.remaining, '10.0');
  assert.equal(plan.targetCanonical, '10000000');
  assert.equal(plan.target, '10.0');
  assert.equal(plan.burnAmountCanonical, '10001300');
  assert.equal(plan.burnAmount, '10.0013');
  assert.equal(plan.netCanonical, '10000000');
  assert.equal(plan.net, '10.0');
  assert.equal(plan.fee.minimumFee, 1.3);
  assert.equal(plan.fee.protocolFeeCanonical, '1300');
  assert.equal(plan.fee.maxFeeCanonical, '1560');
  assert.equal(plan.minFinalityThreshold, 1000);

  const approve = decodeFunctionData({ abi: erc20Abi, data: plan.calls.approve.data });
  assert.equal(approve.functionName, 'approve');
  assert.equal(approve.args[0].toLowerCase(), CCTP.tokenMessengerV2.toLowerCase());
  assert.equal(approve.args[1], 10001300n);
  assert.equal(plan.calls.approve.to.toLowerCase(), CCTP.baseSepoliaUsdc.toLowerCase());
  assert.equal(plan.calls.approve.value, '0x0');

  const burn = decodeFunctionData({ abi: TOKEN_MESSENGER_V2_ABI, data: plan.calls.burn.data });
  assert.equal(burn.functionName, 'depositForBurnWithHook');
  assert.equal(burn.args[0], 10001300n);
  assert.equal(burn.args[1], 27);
  assert.equal(burn.args[2].toLowerCase(), FORWARDER_HEX.toLowerCase());
  assert.equal(burn.args[3].toLowerCase(), CCTP.baseSepoliaUsdc.toLowerCase());
  assert.equal(burn.args[4].toLowerCase(), FORWARDER_HEX.toLowerCase());
  assert.equal(burn.args[5], 1560n);
  assert.equal(burn.args[6], 1000);
  assert.equal(burn.args[7].toLowerCase(), plan.hookData.toLowerCase());
  assert.equal(plan.calls.burn.to.toLowerCase(), CCTP.tokenMessengerV2.toLowerCase());

  const hook = parseHookData(plan.hookData);
  assert.equal(hook.forwardRecipient, MERCHANT);
  assert.equal(hook.memo, 'SF-ABC234');
});

test('base plan: partial invoice charges only the remaining amount grossed up for the fee', () => {
  const inv = fixtureInvoice({ amount: '10.0', receivedAmount: '3.25', status: 'PARTIAL' });
  const plan = buildBasePaymentPlan({ invoice: inv, feeQuote: { minimumFee: 1.3 } });
  assert.equal(plan.remaining, '6.75');
  assert.equal(plan.targetCanonical, '6750000');
  assert.equal(plan.net, '6.75');
  const burn = BigInt(plan.burnAmountCanonical);
  assert.ok(burn > 6750000n);
  assert.equal(burn - BigInt(plan.fee.protocolFeeCanonical), 6750000n);
});

test('base plan: buyer-edited amount overrides target while hook recipient and memo stay locked', () => {
  const inv = fixtureInvoice({ amount: '10.0' });
  const target = basePaymentTarget(inv, '4.0');
  assert.equal(target.remaining, '4.0');
  assert.equal(target.invoiceRemaining, '10.0');
  assert.equal(target.targetCanonical, 4000000n);

  const plan = buildBasePaymentPlan({ invoice: inv, amount: '4.5', feeQuote: { minimumFee: 1.3 } });
  assert.equal(plan.remaining, '4.5');
  assert.equal(plan.invoiceRemaining, '10.0');
  assert.equal(plan.target, '4.5');
  assert.equal(plan.targetCanonical, '4500000');
  assert.equal(plan.net, '4.5');
  assert.equal(plan.netCanonical, '4500000');
  const burn = BigInt(plan.burnAmountCanonical);
  assert.ok(burn > 4500000n);
  assert.equal(burn - BigInt(plan.fee.protocolFeeCanonical), 4500000n);
  const hook = parseHookData(plan.hookData);
  assert.equal(hook.forwardRecipient, MERCHANT);
  assert.equal(hook.memo, 'SF-ABC234');

  const over = buildBasePaymentPlan({ invoice: inv, amount: '12.5', feeQuote: { minimumFee: 1.3 } });
  assert.equal(over.target, '12.5');
  assert.equal(over.targetCanonical, '12500000');
  assert.equal(over.invoiceRemaining, '10.0');

  for (const bad of ['0', '0.0', '-1', 'abc', '1.00000001', '']) {
    assert.throws(
      () => basePaymentTarget(inv, bad),
      (e) => e.code === 'INVALID_AMOUNT' && e.statusCode === 400,
      bad
    );
  }
  assert.throws(
    () => basePaymentTarget(inv, '1.0000001'),
    (e) => e.code === 'UNSUPPORTED_PRECISION' && e.statusCode === 400
  );
});

test('base prepare: edited amount is validated before Iris and grossed up in the plan', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    return jsonResponse([
      { finalityThreshold: 500, minimumFee: 0 },
      { finalityThreshold: 1000, minimumFee: 1.3 },
    ]);
  };
  const plan = await prepareBasePayment({
    invoice: fixtureInvoice({ amount: '10.0' }),
    amount: '4.0',
    irisUrl: 'https://iris.test/',
    fetchImpl,
  });
  assert.equal(calls, 1);
  assert.equal(plan.remaining, '4.0');
  assert.equal(plan.invoiceRemaining, '10.0');
  assert.equal(plan.targetCanonical, '4000000');
  assert.equal(plan.net, '4.0');
  assert.ok(BigInt(plan.burnAmountCanonical) > 4000000n);

  calls = 0;
  await assert.rejects(
    () => prepareBasePayment({
      invoice: fixtureInvoice(), amount: '0', irisUrl: 'https://iris.test/', fetchImpl,
    }),
    (e) => e.code === 'INVALID_AMOUNT' && e.statusCode === 400
  );
  await assert.rejects(
    () => prepareBasePayment({
      invoice: fixtureInvoice(), amount: '1.0000001', irisUrl: 'https://iris.test/', fetchImpl,
    }),
    (e) => e.code === 'UNSUPPORTED_PRECISION'
  );
  assert.equal(calls, 0);
});

test('base plan: invalid fee quotes and threshold fallback are handled', () => {
  for (const bad of [undefined, null, {}, { minimumFee: 'x' }, { minimumFee: -1 }, { minimumFee: 10000 }]) {
    assert.throws(
      () => buildBasePaymentPlan({ invoice: fixtureInvoice(), feeQuote: bad }),
      (e) => e.code === 'INVALID_FEE_QUOTE' && e.statusCode === 502
    );
  }
  const fallback = buildBasePaymentPlan({ invoice: fixtureInvoice(), feeQuote: { minimumFee: 0 } });
  assert.equal(fallback.minFinalityThreshold, CCTP.fastFinalityThreshold);
  const custom = buildBasePaymentPlan({ invoice: fixtureInvoice(), feeQuote: { minimumFee: 0, finalityThreshold: 2000 } });
  assert.equal(custom.minFinalityThreshold, 2000);
});

test('base prepare: fetches the fast fee quote, validates invoice before outbound fetch, surfaces Iris errors', async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(String(url));
    return jsonResponse([
      { finalityThreshold: 500, minimumFee: 0 },
      { finalityThreshold: 1000, minimumFee: 1.3 },
    ]);
  };
  const plan = await prepareBasePayment({ invoice: fixtureInvoice(), irisUrl: 'https://iris.test/', fetchImpl });
  assert.equal(urls.length, 1);
  assert.equal(urls[0], 'https://iris.test/v2/burn/USDC/fees/6/27');
  assert.equal(plan.burnAmountCanonical, '10001300');

  let called = 0;
  await assert.rejects(
    () => prepareBasePayment({
      invoice: fixtureInvoice({ asset: { code: 'XLM' } }),
      fetchImpl: async () => { called++; return jsonResponse([]); },
    }),
    (e) => e.code === 'UNSUPPORTED_ASSET'
  );
  assert.equal(called, 0);

  await assert.rejects(
    () => prepareBasePayment({ invoice: fixtureInvoice(), fetchImpl: async () => jsonResponse([{ finalityThreshold: 500, minimumFee: 1 }]) }),
    (e) => e.code === 'INVALID_FEE_QUOTE' || /no fast transfer entry/i.test(e.message)
  );
  await assert.rejects(
    () => prepareBasePayment({ invoice: fixtureInvoice(), fetchImpl: async () => jsonResponse([{ finalityThreshold: 1000, minimumFee: 10000 }]) }),
    /invalid minimumFee/i
  );
  await assert.rejects(
    () => prepareBasePayment({ invoice: fixtureInvoice(), fetchImpl: async () => jsonResponse({}, 500) }),
    /Iris fee quote 500/
  );
});

// ---------------------------------------------------------------------------
// C. processBasePayment: burn ownership + fee-aware exact PAID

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

test('base process: grossed-up burn mints exactly the invoice amount and ends PAID', async () => {
  const tmp = tmpDir('sf-base-paid-');
  try {
    const store = makeStore(tmp, [{ amount: '1.0', memo: 'SF-ABC234' }]);
    const invoice = store.getInvoiceByMemo('SF-ABC234');
    const message = buildMessage({
      amount: 1000130n,
      maxFee: 156n,
      feeExecuted: 130n,
      hookData: buildHookData({ forwardRecipient: MERCHANT, memo: 'SF-ABC234' }),
    });
    const { deps, mintCalls } = makeProcessor(store, message);
    const result = await processBasePayment(store, { invoice, burnTxHash: BURN_HASH, ...deps });
    assert.equal(result.status, 'PAID');
    assert.equal(result.duplicate, false);
    assert.equal(result.amount, '1.0');
    assert.equal(result.feeExecutedCanonical, '130');
    assert.equal(result.netCanonical, '1000000');
    assert.equal(mintCalls.length, 1);
    const updated = store.getInvoiceByMemo('SF-ABC234');
    assert.equal(updated.status, 'PAID');
    assert.equal(updated.receivedAmount, '1.0');
    assert.equal(updated.payments.length, 1);
    assert.equal(updated.payments[0].txId, BURN_HASH);

    const again = await processBasePayment(store, { invoice, burnTxHash: BURN_HASH.toUpperCase(), ...deps });
    assert.equal(again.duplicate, true);
    assert.equal(again.status, 'PAID');
    assert.equal(mintCalls.length, 1);
    assert.equal(store.getInvoiceByMemo('SF-ABC234').payments.length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('base process: rejects a burn carrying another invoice memo or recipient before minting', async () => {
  const tmp = tmpDir('sf-base-mismatch-');
  try {
    const store = makeStore(tmp, [{ amount: '1.0', memo: 'SF-ABC234' }]);
    const invoice = store.getInvoiceByMemo('SF-ABC234');

    const wrongMemoMsg = buildMessage({
      hookData: buildHookData({ forwardRecipient: MERCHANT, memo: 'SF-ZZZ999' }),
    });
    const wrongMemo = makeProcessor(store, wrongMemoMsg);
    await assert.rejects(
      () => processBasePayment(store, { invoice, burnTxHash: BURN_HASH, ...wrongMemo.deps }),
      (e) => e.statusCode === 400 && /burn does not match this invoice/i.test(e.message)
    );
    assert.equal(wrongMemo.mintCalls.length, 0);

    const wrongToMsg = buildMessage({
      hookData: buildHookData({ forwardRecipient: OTHER_WALLET, memo: 'SF-ABC234' }),
    });
    const wrongTo = makeProcessor(store, wrongToMsg);
    await assert.rejects(
      () => processBasePayment(store, { invoice, burnTxHash: BURN_HASH, ...wrongTo.deps }),
      (e) => e.statusCode === 400 && /burn recipient does not match this invoice/i.test(e.message)
    );
    assert.equal(wrongTo.mintCalls.length, 0);

    assert.equal(store.getInvoiceByMemo('SF-ABC234').status, 'UNPAID');
    assert.equal(store.getInvoiceByMemo('SF-ABC234').payments.length, 0);
    assert.equal(store.listPayments().length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('base process: a burn already credited to one invoice cannot be claimed by another', async () => {
  const tmp = tmpDir('sf-base-steal-');
  try {
    const store = makeStore(tmp, [
      { amount: '1.0', memo: 'SF-ABC234' },
      { amount: '1.0', memo: 'SF-DEF567' },
    ]);
    const first = store.getInvoiceByMemo('SF-ABC234');
    const second = store.getInvoiceByMemo('SF-DEF567');
    const message = buildMessage({
      amount: 1000130n,
      maxFee: 156n,
      feeExecuted: 130n,
      hookData: buildHookData({ forwardRecipient: MERCHANT, memo: 'SF-ABC234' }),
    });
    const { deps, mintCalls } = makeProcessor(store, message);
    const ok = await processBasePayment(store, { invoice: first, burnTxHash: BURN_HASH, ...deps });
    assert.equal(ok.status, 'PAID');
    assert.equal(mintCalls.length, 1);

    await assert.rejects(
      () => processBasePayment(store, { invoice: second, burnTxHash: BURN_HASH, ...deps }),
      (e) => e.statusCode === 400 && /burn does not match this invoice/i.test(e.message)
    );
    assert.equal(mintCalls.length, 1);
    assert.equal(store.getInvoiceByMemo('SF-DEF567').status, 'UNPAID');
    assert.equal(store.getInvoiceByMemo('SF-DEF567').payments.length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('base process: validates invoice asset and burn hash before touching CCTP', async () => {
  const store = new Store(path.join(tmpDir('sf-base-invalid-'), 'store.json'));
  await assert.rejects(
    () => processBasePayment(store, { invoice: null, burnTxHash: BURN_HASH }),
    (e) => e.code === 'INVALID_INVOICE'
  );
  await assert.rejects(
    () => processBasePayment(store, { invoice: fixtureInvoice({ asset: { code: 'XLM' } }), burnTxHash: BURN_HASH }),
    (e) => e.code === 'UNSUPPORTED_ASSET'
  );
  await assert.rejects(
    () => processBasePayment(store, { invoice: fixtureInvoice(), burnTxHash: '0xdeadbeef' }),
    (e) => e.code === 'INVALID_BURN_HASH'
  );
});

// ---------------------------------------------------------------------------
// D. HTTP API routes

let server = null;
let serverTmp = null;
let baseUrl = '';

function httpReq(pathname, { method = 'GET', headers = {}, body } = {}) {
  return fetch(`${baseUrl}${pathname}`, { method, headers, body });
}

function postJson(pathname, body, opts = {}) {
  return httpReq(pathname, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    body: JSON.stringify(body),
  });
}

async function withOutboundMock(handler, fn) {
  const original = global.fetch;
  const calls = [];
  global.fetch = async (url, opts = {}) => {
    if (baseUrl && String(url).startsWith(baseUrl)) return original(url, opts);
    const call = { url: String(url), opts };
    calls.push(call);
    return handler(call);
  };
  try {
    const result = await fn(calls);
    return { result, calls };
  } finally {
    global.fetch = original;
  }
}

before(async () => {
  serverTmp = tmpDir('sf-base-api-');
  process.env.PORT = '0';
  process.env.DATA_DIR = serverTmp;
  process.env.DEMO_SEED = '0';
  process.env.NODE_ENV = 'test';
  process.env.MERCHANT_TOKENS = 'test-token-a=default';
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

async function createApiInvoice(body) {
  const res = await postJson('/api/invoices', body, { headers: { Authorization: 'Bearer test-token-a' } });
  assert.equal(res.status, 201);
  const data = await res.json();
  return { memoCode: data.invoice.memoCode, privateToken: data.invoice.privateToken };
}

test('api base: prepare/process require the invoice private token (no merchant auth)', async () => {
  const { memoCode, privateToken } = await createApiInvoice({
    customer: 'Base API Co', amount: '10.00', asset: 'USDC',
    dueDate: '2027-01-15', receivingWallet: MERCHANT,
  });
  const missing = await postJson(`/api/pay/${memoCode}/base/prepare`, {}, { headers: {} });
  assert.equal(missing.status, 403);
  assert.match((await missing.json()).error, /private token/i);

  const wrong = await postJson(`/api/pay/${memoCode}/base/prepare?token=bad`, {});
  assert.equal(wrong.status, 403);

  const missingProcess = await postJson(`/api/pay/${memoCode}/base/process`, { burnTxHash: BURN_HASH });
  assert.equal(missingProcess.status, 403);

  const unknown = await postJson('/api/pay/SF-NOPE22/base/prepare?token=x', {});
  assert.equal(unknown.status, 404);

  const badBody = await postJson(`/api/pay/${memoCode}/base/prepare?token=${privateToken}`, []);
  assert.equal(badBody.status, 400);
});

test('api base: prepare for an XLM invoice is 400 UNSUPPORTED_ASSET', async () => {
  const { memoCode, privateToken } = await createApiInvoice({
    customer: 'Base XLM Co', amount: '5.00', asset: 'XLM',
    dueDate: '2027-01-15', receivingWallet: MERCHANT,
  });
  const res = await postJson(`/api/pay/${memoCode}/base/prepare?token=${privateToken}`, {});
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.code, 'UNSUPPORTED_ASSET');
  assert.match(body.error, /only supported for USDC/i);
});

test('api base: prepare returns a fee-aware plan without merchant auth', async () => {
  const { memoCode, privateToken } = await createApiInvoice({
    customer: 'Base Plan Co', amount: '10.00', asset: 'USDC',
    dueDate: '2027-01-15', receivingWallet: MERCHANT,
  });
  const { result: res, calls } = await withOutboundMock(
    ({ url }) => {
      if (url.includes('/accounts/')) {
        return jsonResponse({
          balances: [
            { asset_type: 'native', balance: '10.0' },
            { asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: USDC_ISSUER, balance: '0' },
          ],
        });
      }
      return jsonResponse([
        { finalityThreshold: 500, minimumFee: 0 },
        { finalityThreshold: 1000, minimumFee: 1.3 },
      ]);
    },
    () => postJson(`/api/pay/${memoCode}/base/prepare?token=${privateToken}`, {})
  );
  assert.equal(res.status, 200);
  assert.equal(calls.length, 2);
  assert.match(calls[0].url, /\/accounts\//);
  assert.match(calls[1].url, /\/v2\/burn\/USDC\/fees\/6\/27$/);
  const plan = await res.json();
  assert.equal(plan.network, 'BASE_SEPOLIA');
  assert.equal(plan.memo, memoCode);
  assert.equal(plan.remaining, '10.0');
  assert.equal(plan.net, '10.0');
  assert.equal(plan.targetCanonical, '10000000');
  assert.equal(plan.burnAmountCanonical, '10001300');
  assert.equal(plan.trustline.ok, true);
  assert.equal(plan.trustline.hasTrustline, true);
  assert.equal(plan.trustline.issuer, USDC_ISSUER);
  assert.equal(plan.calls.approve.to.toLowerCase(), CCTP.baseSepoliaUsdc.toLowerCase());
  assert.equal(plan.calls.burn.to.toLowerCase(), CCTP.tokenMessengerV2.toLowerCase());
});

test('api base: prepare uses the buyer-edited amount in the fee-aware plan and calldata', async () => {
  const { memoCode, privateToken } = await createApiInvoice({
    customer: 'Base Edited Co', amount: '10.00', asset: 'USDC',
    dueDate: '2027-01-15', receivingWallet: MERCHANT,
  });
  const { result: res, calls } = await withOutboundMock(
    ({ url }) => {
      if (url.includes('/accounts/')) {
        return jsonResponse({
          balances: [
            { asset_type: 'native', balance: '10.0' },
            { asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: USDC_ISSUER, balance: '0' },
          ],
        });
      }
      return jsonResponse([
        { finalityThreshold: 500, minimumFee: 0 },
        { finalityThreshold: 1000, minimumFee: 1.3 },
      ]);
    },
    () => postJson(`/api/pay/${memoCode}/base/prepare?token=${privateToken}`, { amount: '4.0' })
  );
  assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));
  assert.equal(calls.length, 2);
  assert.match(calls[1].url, /\/v2\/burn\/USDC\/fees\/6\/27$/);
  const plan = await res.json();
  assert.equal(plan.memo, memoCode);
  assert.equal(plan.remaining, '4.0');
  assert.equal(plan.invoiceRemaining, '10.0');
  assert.equal(plan.target, '4.0');
  assert.equal(plan.targetCanonical, '4000000');
  assert.equal(plan.net, '4.0');
  assert.equal(plan.netCanonical, '4000000');
  const burn = BigInt(plan.burnAmountCanonical);
  assert.ok(burn > 4000000n);
  assert.equal(burn - BigInt(plan.fee.protocolFeeCanonical), 4000000n);
  const decoded = decodeFunctionData({ abi: TOKEN_MESSENGER_V2_ABI, data: plan.calls.burn.data });
  assert.equal(decoded.args[0], burn);
  const hook = parseHookData(plan.hookData);
  assert.equal(hook.forwardRecipient, MERCHANT);
  assert.equal(hook.memo, memoCode);

  const { result: bad } = await withOutboundMock(
    ({ url }) => {
      if (url.includes('/accounts/')) {
        return jsonResponse({
          balances: [
            { asset_type: 'native', balance: '10.0' },
            { asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: USDC_ISSUER, balance: '0' },
          ],
        });
      }
      throw new Error('Iris must not be called for an invalid amount');
    },
    () => postJson(`/api/pay/${memoCode}/base/prepare?token=${privateToken}`, { amount: '0' })
  );
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).code, 'INVALID_AMOUNT');
});

test('api base: USDC trustline preflight blocks prepare before Iris/Base burn when missing or wrong issuer', async () => {
  const { memoCode, privateToken } = await createApiInvoice({
    customer: 'Base Trustline Co', amount: '10.00', asset: 'USDC',
    dueDate: '2027-01-15', receivingWallet: MERCHANT,
  });
  const { result: missingRes, calls: missingCalls } = await withOutboundMock(
    () => jsonResponse({ balances: [{ asset_type: 'native', balance: '10.0' }] }),
    () => postJson(`/api/pay/${memoCode}/base/prepare?token=${privateToken}`, {})
  );
  assert.equal(missingRes.status, 400);
  const missing = await missingRes.json();
  assert.equal(missing.code, 'NO_TRUSTLINE');
  assert.match(missing.error, /no testnet USDC trustline/i);
  assert.ok(missing.error.includes(USDC_ISSUER));
  assert.ok(missing.error.includes(MERCHANT));
  assert.match(missing.error, /asset code USDC/i);
  assert.equal(missingCalls.length, 1);
  assert.match(missingCalls[0].url, /\/accounts\//);

  const { result: wrongIssuerRes, calls: wrongCalls } = await withOutboundMock(
    () => jsonResponse({
      balances: [{
        asset_type: 'credit_alphanum4', asset_code: 'USDC',
        asset_issuer: OTHER_WALLET, balance: '10.0',
      }],
    }),
    () => postJson(`/api/pay/${memoCode}/base/prepare?token=${privateToken}`, {})
  );
  assert.equal(wrongIssuerRes.status, 400);
  const wrongIssuer = await wrongIssuerRes.json();
  assert.equal(wrongIssuer.code, 'NO_TRUSTLINE');
  assert.ok(wrongIssuer.error.includes(USDC_ISSUER));
  assert.equal(wrongCalls.length, 1, 'missing trustline must block before the Iris fee quote');
});

test('api base: GET trustline is private-token gated and reports mocked Horizon status', async () => {
  const { memoCode, privateToken } = await createApiInvoice({
    customer: 'Base Check Co', amount: '10.00', asset: 'USDC',
    dueDate: '2027-01-15', receivingWallet: MERCHANT,
  });
  const noToken = await httpReq(`/api/pay/${memoCode}/trustline`);
  assert.equal(noToken.status, 403);
  const badToken = await httpReq(`/api/pay/${memoCode}/trustline?token=bad`);
  assert.equal(badToken.status, 403);
  const unknown = await httpReq('/api/pay/SF-NOPE22/trustline?token=x');
  assert.equal(unknown.status, 404);

  const { result: missingRes, calls: missingCalls } = await withOutboundMock(
    () => jsonResponse({ balances: [{ asset_type: 'native', balance: '10.0' }] }),
    () => httpReq(`/api/pay/${memoCode}/trustline?token=${privateToken}`)
  );
  assert.equal(missingRes.status, 200);
  const missing = await missingRes.json();
  assert.equal(missing.trustline.checked, true);
  assert.equal(missing.trustline.hasTrustline, false);
  assert.equal(missing.trustline.ok, false);
  assert.equal(missing.trustline.issuer, USDC_ISSUER);
  assert.equal(missingCalls.length, 1);

  const { result: okRes } = await withOutboundMock(
    () => jsonResponse({
      balances: [
        { asset_type: 'native', balance: '10.0' },
        { asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: USDC_ISSUER, balance: '1' },
      ],
    }),
    () => httpReq(`/api/pay/${memoCode}/trustline?token=${privateToken}`)
  );
  assert.equal(okRes.status, 200);
  assert.equal((await okRes.json()).trustline.hasTrustline, true);

  const { result: horizonErrRes } = await withOutboundMock(
    () => jsonResponse({ detail: 'horizon down' }, 503),
    () => httpReq(`/api/pay/${memoCode}/trustline?token=${privateToken}`)
  );
  assert.equal(horizonErrRes.status, 502);
  assert.equal((await horizonErrRes.json()).code, 'HORIZON_ERROR');

  const xlm = await createApiInvoice({
    customer: 'Base XLM Co', amount: '5.00', asset: 'XLM',
    dueDate: '2027-01-15', receivingWallet: MERCHANT,
  });
  const xlmRes = await httpReq(`/api/pay/${xlm.memoCode}/trustline?token=${xlm.privateToken}`);
  assert.equal(xlmRes.status, 400);
  assert.equal((await xlmRes.json()).code, 'UNSUPPORTED_ASSET');
});

test('api base: GET base/status is buyer-token gated and reports live bridging/attestation/mint progress', async () => {
  const { memoCode, privateToken } = await createApiInvoice({
    customer: 'Base Progress Co', amount: '10.00', asset: 'USDC',
    dueDate: '2027-01-15', receivingWallet: MERCHANT,
  });
  const statusUrl = (hash, token = privateToken) => (
    `/api/pay/${memoCode}/base/status?token=${token}&burnTxHash=${hash}`
  );
  assert.equal((await httpReq(`/api/pay/${memoCode}/base/status?burnTxHash=${BURN_HASH}`)).status, 403);
  assert.equal((await httpReq(statusUrl(BURN_HASH, 'bad'))).status, 403);
  assert.equal((await httpReq(`/api/pay/SF-NOPE22/base/status?token=x&burnTxHash=${BURN_HASH}`)).status, 404);
  assert.equal((await httpReq(statusUrl('0xdeadbeef'))).status, 400);

  const bridgingRes = await httpReq(statusUrl(BURN_HASH));
  assert.equal(bridgingRes.status, 200, 'buyer-token status must not require merchant auth');
  const bridging = await bridgingRes.json();
  assert.equal(bridging.stage, 'bridging');
  assert.match(bridging.progress, /Bridging \/ Waiting for Stellar mint/);
  assert.match(bridging.message, /Base burn confirmed; bridging USDC with Circle/i);
  assert.equal(bridging.mintTxHash, null);
  assert.equal(bridging.invoiceStatus, 'UNPAID');

  const apiStore = require('../server/index').store;
  const statusBurn = `0x${'ef'.repeat(32)}`;
  try {
    apiStore.setCrosschain(statusBurn, {
      status: 'pending', memo: memoCode, forwardRecipient: MERCHANT,
      payment: { txId: statusBurn, memo: memoCode, to: MERCHANT },
    });
    const pendingRes = await httpReq(statusUrl(statusBurn));
    assert.equal(pendingRes.status, 200);
    const pending = await pendingRes.json();
    assert.equal(pending.stage, 'waiting_stellar_mint');
    assert.match(pending.progress, /Bridging \/ Waiting for Stellar mint/);
    assert.match(pending.message, /Circle attestation received; waiting for the Stellar mint/i);
    assert.equal(pending.mintTxHash, null);

    apiStore.setCrosschain(statusBurn, {
      status: 'minted', memo: memoCode, forwardRecipient: MERCHANT,
      payment: { txId: statusBurn, memo: memoCode, to: MERCHANT },
      mintTxHash: MINT_HASH,
    });
    const mintedRes = await httpReq(statusUrl(statusBurn));
    assert.equal(mintedRes.status, 200);
    const minted = await mintedRes.json();
    assert.equal(minted.stage, 'reconciling');
    assert.match(minted.message, /reconciling the invoice/i);
    assert.equal(minted.mintTxHash, MINT_HASH);

    apiStore.setCrosschain(statusBurn, {
      status: 'complete', memo: memoCode, forwardRecipient: MERCHANT,
      payment: { txId: statusBurn, memo: memoCode, to: MERCHANT },
      mintTxHash: MINT_HASH,
    });
    const complete = await (await httpReq(statusUrl(statusBurn))).json();
    assert.equal(complete.stage, 'complete');
    assert.equal(complete.mintTxHash, MINT_HASH);

    apiStore.setCrosschain(statusBurn, {
      status: 'pending', memo: 'SF-OTHER2', forwardRecipient: MERCHANT,
      payment: { txId: statusBurn, memo: 'SF-OTHER2', to: MERCHANT },
    });
    const mismatch = await httpReq(statusUrl(statusBurn));
    assert.equal(mismatch.status, 400);
    assert.match((await mismatch.json()).error, /burn does not match this invoice/i);
  } finally {
    apiStore.deleteCrosschain(statusBurn);
  }

  const xlm = await createApiInvoice({
    customer: 'Base Progress XLM Co', amount: '5.00', asset: 'XLM',
    dueDate: '2027-01-15', receivingWallet: MERCHANT,
  });
  const xlmRes = await httpReq(
    `/api/pay/${xlm.memoCode}/base/status?token=${xlm.privateToken}&burnTxHash=${BURN_HASH}`
  );
  assert.equal(xlmRes.status, 400);
  assert.equal((await xlmRes.json()).code, 'UNSUPPORTED_ASSET');
});

test('api base: process validates burn hash and reports unconfigured relayer as 503', async () => {
  const { memoCode, privateToken } = await createApiInvoice({
    customer: 'Base Process Co', amount: '10.00', asset: 'USDC',
    dueDate: '2027-01-15', receivingWallet: MERCHANT,
  });
  const bad = await postJson(`/api/pay/${memoCode}/base/process?token=${privateToken}`, { burnTxHash: '0xdeadbeef' });
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /32-byte 0x-prefixed/i);

  const unconfigured = await postJson(`/api/pay/${memoCode}/base/process?token=${privateToken}`, { burnTxHash: BURN_HASH });
  assert.equal(unconfigured.status, 503);
  const body = await unconfigured.json();
  assert.equal(body.code, 'RELAYER_NOT_CONFIGURED');
  assert.match(body.error, /hosted cross-chain relayer not configured/i);
  assert.match(body.error, /CROSSCHAIN_RELAYER_SECRET/);
  assert.match(body.error, /burn is saved/i);
  assert.match(body.error, /do not pay again/i);
  assert.match(body.error, /Resume interrupted payment/i);
});

test('api base: resume re-checks USDC trustline and gives clear NO_TRUSTLINE before minting', async () => {
  const { memoCode, privateToken } = await createApiInvoice({
    customer: 'Base Resume Co', amount: '10.00', asset: 'USDC',
    dueDate: '2027-01-15', receivingWallet: MERCHANT,
  });
  const config = require('../server/config');
  const previous = config.CROSSCHAIN_RELAYER_SECRET;
  config.CROSSCHAIN_RELAYER_SECRET = 'test-only-relayer-secret';
  try {
    const { result: res, calls } = await withOutboundMock(
      () => jsonResponse({ balances: [{ asset_type: 'native', balance: '10.0' }] }),
      () => postJson(`/api/pay/${memoCode}/base/process?token=${privateToken}`, { burnTxHash: BURN_HASH })
    );
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.code, 'NO_TRUSTLINE');
    assert.ok(body.error.includes(USDC_ISSUER));
    assert.match(body.error, /no testnet USDC trustline/i);
    assert.match(body.error, /burn .* is saved/i);
    assert.match(body.error, /do not pay again/i);
    assert.match(body.error, /Resume interrupted payment/i);
    assert.doesNotMatch(body.error, /Contract #13/);
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /\/accounts\//);
  } finally {
    config.CROSSCHAIN_RELAYER_SECRET = previous;
  }
});

test('horizon: checkUsdcTrustline handles exact trustline, missing/wrong issuer, 404 and Horizon errors', async () => {
  const params = { horizonUrl: 'https://horizon.test', wallet: MERCHANT, issuer: USDC_ISSUER };
  const ok = await checkUsdcTrustline({
    ...params,
    fetchImpl: async () => jsonResponse({
      balances: [{ asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: USDC_ISSUER, balance: '0' }],
    }),
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.hasTrustline, true);
  assert.equal(ok.error, false);

  const wrong = await checkUsdcTrustline({
    ...params,
    fetchImpl: async () => jsonResponse({
      balances: [{ asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: OTHER_WALLET, balance: '0' }],
    }),
  });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.hasTrustline, false);
  assert.ok(wrong.message.includes(USDC_ISSUER));

  const unfunded = await checkUsdcTrustline({
    ...params,
    fetchImpl: async () => jsonResponse({}, 404),
  });
  assert.equal(unfunded.checked, true);
  assert.equal(unfunded.accountFunded, false);
  assert.equal(unfunded.hasTrustline, false);

  const down = await checkUsdcTrustline({
    ...params,
    fetchImpl: async () => jsonResponse({ detail: 'down' }, 503),
  });
  assert.equal(down.error, true);
  assert.equal(down.hasTrustline, null);
  assert.match(down.message, /Could not check receiving wallet USDC trustline/);
});

test('api base: GET and unsupported subpaths are not routed', async () => {
  const { memoCode } = await createApiInvoice({
    customer: 'Base 404 Co', amount: '10.00', asset: 'USDC',
    dueDate: '2027-01-15', receivingWallet: MERCHANT,
  });
  for (const pathname of [
    `/api/pay/${memoCode}/base/prepare`,
    `/api/pay/${memoCode}/base/process`,
    `/api/pay/${memoCode}/base/other`,
  ]) {
    const res = await httpReq(pathname, {
      method: 'GET',
      headers: { Authorization: 'Bearer test-token-a' },
    });
    assert.equal(res.status, 404, pathname);
  }
});

// ---------------------------------------------------------------------------
// E. pay.html browser wallet flow (mock DOM + EIP-1193 wallet + Base RPC)

function payPageHtml() {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'pay.html'), 'utf8');
  const m = /<script>([\s\S]*?)<\/script>/.exec(html);
  assert.ok(m);
  return m[1];
}

async function flush(rounds = 40) {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r));
}

function pageInvoice(patch = {}) {
  return {
    memoCode: 'SF-ABCDEF', customer: 'Pay Page Co', amount: '10.0', asset: USDC,
    dueDate: '2027-01-15', receivingWallet: MERCHANT, status: 'UNPAID',
    receivedAmount: '0.0', usdcIssuer: USDC_ISSUER, ...patch,
  };
}

function makeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: (key) => { map.delete(key); },
    _map: map,
  };
}

function makeWallet({
  balance = 10001300n,
  allowance = 0n,
  chainId = '0x14a34',
  connectError = null,
  switchError = null,
  onSwitch = null,
  txError = null,
} = {}) {
  const calls = [];
  let currentChain = chainId;
  const provider = {
    async request({ method, params }) {
      calls.push({ method, params });
      if (method === 'eth_requestAccounts') {
        if (connectError) throw connectError;
        return [EVM_USER];
      }
      if (method === 'eth_chainId') return currentChain;
      if (method === 'wallet_switchEthereumChain') {
        if (switchError) throw switchError;
        if (onSwitch) currentChain = onSwitch(currentChain);
        else currentChain = BASE_SEPOLIA.chainIdHex;
        return null;
      }
      if (method === 'wallet_addEthereumChain') {
        currentChain = BASE_SEPOLIA.chainIdHex;
        return null;
      }
      if (method === 'eth_call') {
        const data = params[0].data;
        if (data.startsWith('0x70a08231')) return `0x${balance.toString(16).padStart(64, '0')}`;
        if (data.startsWith('0xdd62ed3e')) return `0x${allowance.toString(16).padStart(64, '0')}`;
        throw new Error(`unexpected eth_call ${data}`);
      }
      if (method === 'eth_sendTransaction') {
        if (txError) throw txError;
        const to = String(params[0].to).toLowerCase();
        if (to === CCTP.baseSepoliaUsdc.toLowerCase()) return APPROVE_HASH;
        return BURN_HASH_PAGE;
      }
      throw new Error(`unexpected wallet method ${method}`);
    },
  };
  return { provider, calls };
}

function runBasePage({
  invoice = pageInvoice(),
  fetchHandler,
  wallet = null,
  storage = makeStorage(),
  timer = (fn) => { fn(); return 1; },
  navigator = undefined,
  intervals = null,
} = {}) {
  const elements = new Map();
  function makeEl(id, extra = {}) {
    const el = {
      id, hidden: false, textContent: '', className: '', disabled: false, value: '', listeners: {},
      children: [], attributes: {},
      addEventListener(evt, fn) { this.listeners[evt] = fn; },
      querySelector() { return null; },
      appendChild(child) { this.children.push(child); return child; },
      removeChild(child) {
        const i = this.children.indexOf(child);
        if (i >= 0) this.children.splice(i, 1);
        return child;
      },
      get firstChild() { return this.children[0] || null; },
      ...extra,
    };
    elements.set(id, el);
    return el;
  }
  const memoBox = makeEl('memo-box');
  memoBox.parentElement = { parentElement: { hidden: false } };
  for (const id of [
    'invoice-card', 'memo', 'private-notice', 'pay-details', 'wallet', 'amount', 'asset',
    'issuer', 'due', 'status-line', 'source-heading', 'source-select', 'not-found',
    'convert-card', 'quote-error', 'instr-op', 'instr-sendmax', 'instr-dest', 'instr-path',
    'instr-dest-wallet', 'instr-note', 'freighter-card', 'freighter-memo',
    'freighter-pay-btn', 'freighter-status', 'base-card', 'base-pay-btn', 'base-resume-btn',
    'base-steps', 'base-step-wallet', 'base-step-approve', 'base-step-burn',
    'base-step-bridge', 'base-step-minted', 'base-step-invoice', 'base-status',
    'manual-pay-card', 'manual-wallet',
    'manual-amount', 'manual-remaining', 'manual-asset', 'manual-issuer-dt', 'manual-issuer', 'manual-memo',
    'manual-copy-status', 'copy-wallet-btn', 'copy-amount-btn', 'copy-asset-btn',
    'copy-issuer-btn', 'copy-memo-btn', 'copy-base-issuer-btn',
    'trustline-status', 'trustline-upfront', 'trustline-upfront-status',
    'trustline-base-copy-status', 'trustline-upfront-issuer', 'buyer-amount-box',
    'buyer-amount-input',
    'buyer-amount-asset', 'buyer-amount-help', 'buyer-amount-remaining',
    'buyer-amount-projection', 'buyer-amount-error',
  ]) makeEl(id);
  for (const id of [
    'freighter-card', 'freighter-status', 'base-card', 'base-resume-btn', 'base-steps',
    'base-status', 'manual-pay-card', 'manual-copy-status', 'trustline-status',
    'trustline-upfront', 'trustline-upfront-status', 'trustline-base-copy-status',
    'buyer-amount-box', 'buyer-amount-error',
  ]) {
    elements.get(id).hidden = true;
  }
  const calls = [];
  const fetchMock = async (url, opts = {}) => {
    const entry = { url: String(url), opts };
    calls.push(entry);
    return fetchHandler(entry);
  };
  const context = vm.createContext({
    document: {
      getElementById: (id) => elements.get(id) || null,
      createElementNS(namespaceURI, tagName) {
        return {
          namespaceURI, tagName, attributes: {}, children: [],
          setAttribute(name, value) { this.attributes[name] = String(value); },
          appendChild(child) { this.children.push(child); return child; },
        };
      },
    },
    location: { pathname: '/pay/SF-ABCDEF', search: '?token=priv-token-123' },
    URLSearchParams,
    fetch: fetchMock,
    encodeURIComponent,
    Error,
    console,
    window: wallet ? { ethereum: wallet.provider } : {},
    localStorage: storage,
    setTimeout: timer,
    ...(intervals ? { setInterval: intervals.setInterval, clearInterval: intervals.clearInterval } : {}),
    ...(navigator ? { navigator } : {}),
  });
  vm.runInContext(payPageHtml(), context, { filename: 'pay.html' });
  return { elements, calls, storage, context };
}

function makePageFetch({
  invoice = pageInvoice(),
  plan = planFixture(),
  receipts = null,
  processFirstError = null,
  processInvoice = null,
  onProcess = null,
  onPrepare = null,
  statusHandler = null,
  trustline = {
    checked: true, error: false, ok: true, accountFunded: true, hasTrustline: true,
    assetCode: 'USDC', issuer: USDC_ISSUER, wallet: MERCHANT,
    message: `Receiving wallet has the testnet USDC trustline for issuer ${USDC_ISSUER}.`,
  },
} = {}) {
  const state = { processCalls: 0, statusCalls: 0, rpcCalls: [], prepareCalls: 0, processBodies: [], trustlineCalls: 0 };
  const receiptFor = (hash) => {
    const key = String(hash).toLowerCase();
    if (typeof receipts === 'function') return receipts(key, state.rpcCalls.length);
    if (receipts && Object.prototype.hasOwnProperty.call(receipts, key)) return receipts[key];
    return { status: '0x1', transactionHash: key };
  };
  const handler = async ({ url, opts }) => {
    if (url.startsWith('https://sepolia.base.org')) {
      const body = JSON.parse(opts.body);
      state.rpcCalls.push(body);
      if (body.method === 'eth_getTransactionReceipt') {
        return jsonResponse({ jsonrpc: '2.0', id: body.id, result: receiptFor(body.params[0]) });
      }
      throw new Error(`unexpected RPC method ${body.method}`);
    }
    if (url.includes('/trustline?')) {
      state.trustlineCalls += 1;
      return jsonResponse({ trustline });
    }
    if (url.includes('/base/prepare')) {
      state.prepareCalls += 1;
      if (onPrepare) return onPrepare(state, { invoice, plan });
      return jsonResponse(plan);
    }
    if (url.includes('/base/status')) {
      state.statusCalls += 1;
      if (statusHandler) return statusHandler(state, { invoice, plan });
      return jsonResponse({
        ok: true,
        stage: 'bridging',
        progress: 'Bridging / Waiting for Stellar mint...',
        message: 'Base burn confirmed; bridging USDC with Circle and waiting for attestation.',
        mintTxHash: null,
        invoiceStatus: invoice.status,
      });
    }
    if (url.includes('/base/process')) {
      state.processCalls += 1;
      state.processBodies.push(JSON.parse(opts.body || '{}'));
      if (onProcess) return onProcess(state, { invoice, plan });
      if (processFirstError && state.processCalls === 1) {
        return jsonResponse({ error: processFirstError }, 502);
      }
      const paid = processInvoice || pageInvoice({ status: 'PAID', receivedAmount: '10.0' });
      return jsonResponse({
        ok: true, duplicate: false, status: paid.status, mintTxHash: MINT_HASH, invoice: paid,
      });
    }
    if (url.includes('/api/pay/SF-ABCDEF')) {
      return jsonResponse(invoice);
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  return { handler, state };
}

test('pay page: Base card shows only for full USDC invoices and stays hidden for XLM/private views', async () => {
  const xlmRun = runBasePage({
    invoice: pageInvoice({ asset: { code: 'XLM' } }),
    fetchHandler: async () => jsonResponse(pageInvoice({ asset: { code: 'XLM' } })),
  });
  await flush();
  assert.equal(xlmRun.elements.get('base-card').hidden, true);
  assert.equal(xlmRun.elements.get('base-pay-btn').disabled, true);
  assert.equal(xlmRun.elements.get('trustline-upfront').hidden, true);

  const privateRun = runBasePage({
    invoice: { memoCode: 'SF-ABCDEF', status: 'UNPAID', private: true },
    fetchHandler: async () => jsonResponse({ memoCode: 'SF-ABCDEF', status: 'UNPAID', private: true }),
  });
  await flush();
  assert.equal(privateRun.elements.get('base-card').hidden, true);
  assert.equal(privateRun.elements.get('base-resume-btn').hidden, true);
  assert.equal(privateRun.elements.get('manual-pay-card').hidden, true);
  assert.equal(privateRun.elements.get('private-notice').hidden, false);
  assert.equal(privateRun.elements.get('trustline-upfront').hidden, true);

  const usdcRun = runBasePage({
    fetchHandler: async () => jsonResponse(pageInvoice()),
  });
  await flush();
  assert.equal(usdcRun.elements.get('base-card').hidden, false);
  assert.equal(usdcRun.elements.get('base-pay-btn').disabled, false);
  assert.equal(usdcRun.elements.get('base-pay-btn').textContent, 'Pay from Base MetaMask');
  assert.equal(usdcRun.elements.get('base-resume-btn').hidden, true);
  assert.equal(usdcRun.elements.get('trustline-upfront').hidden, false);
});

test('pay page: upfront USDC trustline callout confirms OK or warns before transfer', async () => {
  const okPage = makePageFetch();
  const okRun = runBasePage({ fetchHandler: okPage.handler });
  await flush();
  assert.equal(okPage.state.trustlineCalls, 1);
  assert.equal(okRun.elements.get('trustline-upfront').hidden, false);
  assert.ok(okRun.elements.get('trustline-upfront-issuer').textContent.includes(USDC_ISSUER));
  const okStatus = okRun.elements.get('trustline-upfront-status');
  assert.equal(okStatus.hidden, false);
  assert.equal(okStatus.className, 'msg ok');
  assert.match(okStatus.textContent, /USDC trustline confirmed on receiving wallet/);
  assert.ok(okStatus.textContent.includes(USDC_ISSUER));
  assert.equal(typeof okRun.elements.get('copy-base-issuer-btn').listeners.click, 'function');

  const copied = [];
  const copyRun = runBasePage({
    fetchHandler: makePageFetch().handler,
    navigator: { clipboard: { writeText: async (value) => { copied.push(value); } } },
  });
  await flush();
  await copyRun.elements.get('copy-base-issuer-btn').listeners.click();
  assert.deepEqual(copied, [USDC_ISSUER]);
  const copyStatus = copyRun.elements.get('trustline-base-copy-status');
  assert.equal(copyStatus.hidden, false);
  assert.equal(copyStatus.className, 'msg ok');
  assert.match(copyStatus.textContent, /Copied USDC issuer/);

  const errPage = makePageFetch({
    trustline: {
      checked: false, error: true, ok: false, hasTrustline: false,
      assetCode: 'USDC', issuer: USDC_ISSUER, wallet: MERCHANT,
      message: 'Horizon is temporarily unavailable.',
    },
  });
  const errRun = runBasePage({ fetchHandler: errPage.handler });
  await flush();
  const errStatus = errRun.elements.get('trustline-upfront-status');
  assert.equal(errRun.elements.get('trustline-upfront').hidden, false);
  assert.equal(errStatus.hidden, false);
  assert.equal(errStatus.className, 'msg err');
  assert.match(errStatus.textContent, /Could not verify the receiving wallet USDC trustline/i);
  assert.match(errStatus.textContent, /before sending/i);
  assert.ok(errStatus.textContent.includes(USDC_ISSUER));
});

test('pay page: Base payment uses the buyer-edited amount and sends it to prepare', async () => {
  const wallet = makeWallet({ balance: 20000000n, allowance: 50000000n });
  const editedPlan = planFixture({
    remaining: '4.0',
    invoiceRemaining: '10.0',
    target: '4.0',
    targetCanonical: '4000000',
    burnAmountCanonical: '4005200',
    burnAmount: '4.0052',
    netCanonical: '4000000',
    net: '4.0',
  });
  const page = makePageFetch({ plan: editedPlan });
  const run = runBasePage({ fetchHandler: page.handler, wallet });
  await flush();
  const input = run.elements.get('buyer-amount-input');
  input.value = '4.0';
  input.listeners.input();
  assert.match(run.elements.get('buyer-amount-projection').textContent, /Projected status: PARTIAL/);
  assert.match(run.elements.get('buyer-amount-projection').textContent, /Remaining after payment: 6\.0 USDC/);
  assert.equal(run.elements.get('manual-amount').textContent, '4.0');
  assert.equal(run.elements.get('manual-remaining').textContent, '10.0 USDC');
  assert.equal(run.elements.get('base-pay-btn').disabled, false);

  await run.elements.get('base-pay-btn').listeners.click();
  const prepCall = run.calls.find((c) => c.url.includes('/base/prepare'));
  assert.deepEqual(JSON.parse(prepCall.opts.body), { amount: '4.0' });
  assert.equal(page.state.prepareCalls, 1);
  assert.equal(page.state.processCalls, 1);
  assert.match(run.elements.get('status-line').textContent, /^Status: PAID/);
});

test('pay page: invalid buyer amount blocks Base before wallet or prepare calls', async () => {
  const wallet = makeWallet();
  const page = makePageFetch();
  const run = runBasePage({ fetchHandler: page.handler, wallet });
  await flush();
  const input = run.elements.get('buyer-amount-input');
  for (const bad of ['0', '-1', 'abc', '1.00000001']) {
    input.value = bad;
    input.listeners.input();
    assert.equal(run.elements.get('buyer-amount-error').hidden, false, bad);
    assert.equal(run.elements.get('base-pay-btn').disabled, true, bad);
    assert.equal(run.elements.get('freighter-pay-btn').disabled, true, bad);
  }

  input.value = '0';
  input.listeners.input();
  await run.elements.get('base-pay-btn').listeners.click();
  assert.match(run.elements.get('base-status').textContent, /greater than zero/i);
  assert.equal(page.state.prepareCalls, 0);
  assert.equal(wallet.calls.length, 0);

  input.value = '0.0000001';
  input.listeners.input();
  assert.equal(run.elements.get('base-pay-btn').disabled, false);
  await run.elements.get('base-pay-btn').listeners.click();
  assert.match(run.elements.get('base-status').textContent, /6 decimals/i);
  assert.equal(page.state.prepareCalls, 0);
  assert.equal(wallet.calls.length, 0);
});

test('pay page: Base flow approves USDC, burns with invoice hook, waits for receipts, processes and ends PAID', async () => {
  const wallet = makeWallet({ balance: 20000000n, allowance: 0n, chainId: '0x1' });
  const page = makePageFetch();
  const run = runBasePage({ fetchHandler: page.handler, wallet });
  await flush();
  await run.elements.get('base-pay-btn').listeners.click();

  const sendCalls = wallet.calls.filter((c) => c.method === 'eth_sendTransaction');
  assert.equal(sendCalls.length, 2);
  assert.equal(sendCalls[0].params[0].to.toLowerCase(), CCTP.baseSepoliaUsdc.toLowerCase());
  assert.equal(sendCalls[0].params[0].data, planFixture().calls.approve.data);
  assert.equal(sendCalls[1].params[0].to.toLowerCase(), CCTP.tokenMessengerV2.toLowerCase());
  assert.equal(sendCalls[1].params[0].data, planFixture().calls.burn.data);
  assert.equal(wallet.calls.some((c) => c.method === 'wallet_switchEthereumChain'), true);
  assert.equal(page.state.prepareCalls, 1);
  assert.equal(page.state.processCalls, 1);
  assert.equal(page.state.processBodies[0].burnTxHash, BURN_HASH_PAGE);
  assert.equal(page.state.rpcCalls.filter((c) => c.method === 'eth_getTransactionReceipt').length, 2);
  const prepCall = run.calls.find((c) => c.url.includes('/base/prepare'));
  assert.ok(prepCall.url.includes('token=priv-token-123'));
  const procCall = run.calls.find((c) => c.url.includes('/base/process'));
  assert.ok(procCall.url.includes('token=priv-token-123'));

  assert.equal(run.elements.get('base-status').className, 'msg ok');
  assert.match(run.elements.get('base-status').textContent, /Invoice status: PAID/);
  assert.match(run.elements.get('base-status').textContent, /Stellar mint tx/);
  for (const step of ['wallet', 'approve', 'burn', 'bridge', 'minted', 'invoice']) {
    assert.equal(run.elements.get(`base-step-${step}`).className, 'done');
  }
  assert.match(run.elements.get('status-line').textContent, /^Status: PAID/);
  assert.equal(run.elements.get('base-pay-btn').disabled, true);
  assert.equal(run.elements.get('base-pay-btn').textContent, 'Paid');
  assert.equal(run.elements.get('base-resume-btn').hidden, true);
  assert.equal(run.storage.getItem('settleflow:base-pending:SF-ABCDEF'), null);
});

test('pay page: an unverified Stellar result never shows PAID and keeps the burn resumable', async () => {
  const wallet = makeWallet({ balance: 20000000n, allowance: 50000000n });
  const page = makePageFetch({
    processInvoice: pageInvoice({ status: 'UNPAID', receivedAmount: '0.0' }),
  });
  const run = runBasePage({ fetchHandler: page.handler, wallet });
  await flush();
  await run.elements.get('base-pay-btn').listeners.click();

  assert.equal(page.state.processCalls, 1);
  assert.equal(run.elements.get('base-status').className, 'msg');
  assert.match(run.elements.get('base-status').textContent, /not yet verified on Stellar/i);
  assert.doesNotMatch(run.elements.get('base-status').textContent, /Invoice status: PAID/);
  assert.match(run.elements.get('status-line').textContent, /^Status: UNPAID/);
  assert.equal(run.elements.get('base-step-bridge').className, 'error');
  assert.notEqual(run.elements.get('base-step-minted').className, 'done');
  assert.notEqual(run.elements.get('base-step-invoice').className, 'done');
  assert.equal(run.elements.get('base-pay-btn').textContent, 'Pay from Base MetaMask');
  const saved = JSON.parse(run.storage.getItem('settleflow:base-pending:SF-ABCDEF'));
  assert.equal(saved.burnTxHash, BURN_HASH_PAGE);
  assert.equal(run.elements.get('base-resume-btn').hidden, false);
});

test('pay page: sufficient existing allowance skips approve and only sends the burn', async () => {
  const wallet = makeWallet({ balance: 20000000n, allowance: 50000000n });
  const page = makePageFetch();
  const run = runBasePage({ fetchHandler: page.handler, wallet });
  await flush();
  await run.elements.get('base-pay-btn').listeners.click();
  const sendCalls = wallet.calls.filter((c) => c.method === 'eth_sendTransaction');
  assert.equal(sendCalls.length, 1);
  assert.equal(sendCalls[0].params[0].to.toLowerCase(), CCTP.tokenMessengerV2.toLowerCase());
  assert.equal(run.elements.get('base-step-approve').className, 'done');
  assert.match(run.elements.get('base-status').textContent, /Invoice status: PAID/);
});

test('pay page: missing wallet, insufficient balance and rejected network switch fail before any burn', async () => {
  const noWalletRun = runBasePage({ fetchHandler: makePageFetch().handler, wallet: null });
  await flush();
  await noWalletRun.elements.get('base-pay-btn').listeners.click();
  assert.match(noWalletRun.elements.get('base-status').textContent, /EVM wallet not found/i);
  assert.equal(noWalletRun.elements.get('base-status').className, 'msg err');

  const lowWallet = makeWallet({ balance: 10001300n - 1n });
  const lowPage = makePageFetch();
  const lowRun = runBasePage({ fetchHandler: lowPage.handler, wallet: lowWallet });
  await flush();
  await lowRun.elements.get('base-pay-btn').listeners.click();
  assert.match(lowRun.elements.get('base-status').textContent, /Insufficient Base Sepolia USDC/i);
  assert.equal(lowWallet.calls.filter((c) => c.method === 'eth_sendTransaction').length, 0);
  assert.equal(lowPage.state.prepareCalls, 1);

  const rejectedWallet = makeWallet({
    chainId: '0x1',
    switchError: Object.assign(new Error('User rejected request'), { code: 4001 }),
  });
  const rejectedPage = makePageFetch();
  const rejectedRun = runBasePage({ fetchHandler: rejectedPage.handler, wallet: rejectedWallet });
  await flush();
  await rejectedRun.elements.get('base-pay-btn').listeners.click();
  assert.match(rejectedRun.elements.get('base-status').textContent, /Network switch was rejected/i);
  assert.equal(rejectedWallet.calls.filter((c) => c.method === 'eth_sendTransaction').length, 0);
  assert.equal(rejectedPage.state.prepareCalls, 0);
});

test('pay page: rejected approval or burn wallet popup leaves no pending burn', async () => {
  const rejectedTx = Object.assign(new Error('User rejected transaction'), { code: 4001 });
  const wallet = makeWallet({ txError: rejectedTx });
  const page = makePageFetch();
  const run = runBasePage({ fetchHandler: page.handler, wallet });
  await flush();
  await run.elements.get('base-pay-btn').listeners.click();
  assert.match(run.elements.get('base-status').textContent, /USDC approval was rejected/i);
  assert.equal(run.elements.get('base-resume-btn').hidden, true);
  assert.equal(run.storage.getItem('settleflow:base-pending:SF-ABCDEF'), null);
  assert.equal(page.state.processCalls, 0);
});

test('pay page: reverted burn clears pending and never calls process', async () => {
  const wallet = makeWallet({ balance: 20000000n, allowance: 50000000n });
  const page = makePageFetch({
    receipts: (hash) => (hash === BURN_HASH_PAGE ? { status: '0x0' } : { status: '0x1' }),
  });
  const run = runBasePage({ fetchHandler: page.handler, wallet });
  await flush();
  await run.elements.get('base-pay-btn').listeners.click();
  assert.match(run.elements.get('base-status').textContent, /Burn transaction reverted/i);
  assert.equal(run.storage.getItem('settleflow:base-pending:SF-ABCDEF'), null);
  assert.equal(page.state.processCalls, 0);
  assert.equal(run.elements.get('status-line').textContent.includes('UNPAID'), true);
});

test('pay page: confirmed burn with failing process keeps the pending burn and Resume finishes PAID', async () => {
  const wallet = makeWallet({ balance: 20000000n, allowance: 50000000n });
  const page = makePageFetch({ processFirstError: 'temporary server error' });
  const run = runBasePage({ fetchHandler: page.handler, wallet });
  await flush();
  await run.elements.get('base-pay-btn').listeners.click();

  assert.equal(page.state.processCalls, 1);
  assert.match(run.elements.get('base-status').textContent, /temporary server error/i);
  assert.match(run.elements.get('base-status').textContent, /Resume interrupted payment/i);
  assert.equal(run.elements.get('base-step-bridge').className, 'error');
  assert.notEqual(run.elements.get('base-step-minted').className, 'done');
  const saved = JSON.parse(run.storage.getItem('settleflow:base-pending:SF-ABCDEF'));
  assert.equal(saved.burnTxHash, BURN_HASH_PAGE);
  assert.equal(saved.chainId, 84532);
  assert.equal(run.elements.get('base-resume-btn').hidden, false);
  assert.match(run.elements.get('base-resume-btn').textContent, /Resume interrupted payment/);
  assert.match(run.elements.get('status-line').textContent, /^Status: UNPAID/);

  await run.elements.get('base-resume-btn').listeners.click();
  assert.equal(page.state.processCalls, 2);
  assert.equal(page.state.processBodies[1].burnTxHash, BURN_HASH_PAGE);
  assert.equal(wallet.calls.filter((c) => c.method === 'eth_sendTransaction').length, 1);
  assert.match(run.elements.get('base-status').textContent, /Invoice status: PAID/);
  assert.match(run.elements.get('status-line').textContent, /^Status: PAID/);
  assert.equal(run.storage.getItem('settleflow:base-pending:SF-ABCDEF'), null);
  assert.equal(run.elements.get('base-resume-btn').hidden, true);
});

test('pay page: reload with a saved burn shows Resume, polls Base RPC until confirmed, then processes', async () => {
  const saved = JSON.stringify({
    burnTxHash: BURN_HASH_PAGE,
    chainId: 84532,
    memo: 'SF-ABCDEF',
    createdAt: '2026-12-23T00:00:00.000Z',
  });
  const storage = makeStorage({ 'settleflow:base-pending:SF-ABCDEF': saved });
  const page = makePageFetch({
    receipts: (hash, count) => (count < 4 ? null : { status: '0x1', transactionHash: hash }),
  });
  const run = runBasePage({
    fetchHandler: page.handler,
    wallet: null,
    storage,
    timer: (fn) => { fn(); return 1; },
  });
  await flush();
  assert.equal(run.elements.get('base-resume-btn').hidden, false);

  await run.elements.get('base-resume-btn').listeners.click();
  assert.equal(page.state.rpcCalls.filter((c) => c.method === 'eth_getTransactionReceipt').length, 4);
  assert.equal(page.state.processCalls, 1);
  assert.equal(page.state.processBodies[0].burnTxHash, BURN_HASH_PAGE);
  assert.match(run.elements.get('base-status').textContent, /Invoice status: PAID/);
  assert.equal(run.storage.getItem('settleflow:base-pending:SF-ABCDEF'), null);
  assert.equal(run.elements.get('base-resume-btn').hidden, true);
});

test('pay page: a settled invoice clears any stale pending burn and hides Resume', async () => {
  const saved = JSON.stringify({
    burnTxHash: BURN_HASH_PAGE,
    chainId: 84532,
    memo: 'SF-ABCDEF',
  });
  const storage = makeStorage({ 'settleflow:base-pending:SF-ABCDEF': saved });
  const run = runBasePage({
    invoice: pageInvoice({ status: 'PAID', receivedAmount: '10.0' }),
    storage,
    fetchHandler: async () => jsonResponse(pageInvoice({ status: 'PAID', receivedAmount: '10.0' })),
  });
  await flush();
  assert.equal(run.elements.get('base-resume-btn').hidden, true);
  assert.equal(run.elements.get('base-pay-btn').disabled, true);
  assert.equal(storage.getItem('settleflow:base-pending:SF-ABCDEF'), null);
});

test('pay page: XLM invoice shows a network error instead of a Base plan if invoked directly', async () => {
  const wallet = makeWallet();
  let prepareCalls = 0;
  const run = runBasePage({
    invoice: pageInvoice({ asset: { code: 'XLM' } }),
    wallet,
    fetchHandler: async ({ url }) => {
      if (url.includes('/base/prepare')) { prepareCalls += 1; return jsonResponse(planFixture(), 500); }
      return jsonResponse(pageInvoice({ asset: { code: 'XLM' } }));
    },
  });
  await flush();
  await run.elements.get('base-pay-btn').listeners.click();
  assert.equal(prepareCalls, 0);
  assert.match(run.elements.get('base-status').textContent, /only supported for USDC invoices/i);
});

test('pay page: missing USDC trustline warning is shown and Base approve/burn is blocked before any wallet tx', async () => {
  const missing = {
    checked: true, error: false, ok: false, accountFunded: true, hasTrustline: false,
    assetCode: 'USDC', issuer: USDC_ISSUER, wallet: MERCHANT,
    message: `Receiving wallet ${MERCHANT} has no testnet USDC trustline for issuer ${USDC_ISSUER}. `
      + `Add the exact USDC trustline (asset code USDC, issuer ${USDC_ISSUER}) to the receiving wallet before paying from Base.`,
  };
  const page = makePageFetch({
    trustline: missing,
    onPrepare: () => jsonResponse({
      error: missing.message, code: 'NO_TRUSTLINE', trustline: missing,
    }, 400),
  });
  const wallet = makeWallet({ balance: 20000000n, allowance: 50000000n });
  const run = runBasePage({ fetchHandler: page.handler, wallet });
  await flush();

  assert.equal(page.state.trustlineCalls, 1);
  const warning = run.elements.get('trustline-status');
  assert.equal(warning.hidden, false);
  assert.equal(warning.className, 'msg err');
  assert.match(warning.textContent, /USDC trustline warning/i);
  assert.match(warning.textContent, /Base burn\/mint is blocked until this trustline is added/);
  assert.ok(warning.textContent.includes(USDC_ISSUER));

  assert.equal(run.elements.get('trustline-upfront').hidden, false);
  assert.ok(run.elements.get('trustline-upfront-issuer').textContent.includes(USDC_ISSUER));
  const upfrontStatus = run.elements.get('trustline-upfront-status');
  assert.equal(upfrontStatus.hidden, false);
  assert.equal(upfrontStatus.className, 'msg err');
  assert.match(upfrontStatus.textContent, /Do not send yet/i);
  assert.match(upfrontStatus.textContent, /missing the exact testnet USDC trustline/i);
  assert.match(upfrontStatus.textContent, /Add the USDC trustline to the receiving wallet first, then retry/i);
  assert.match(upfrontStatus.textContent, /Base CCTP mint is blocked/i);
  assert.ok(upfrontStatus.textContent.includes(USDC_ISSUER));
  assert.equal(typeof run.elements.get('copy-base-issuer-btn').listeners.click, 'function');

  await run.elements.get('base-pay-btn').listeners.click();
  await flush();
  assert.equal(page.state.prepareCalls, 1);
  assert.equal(wallet.calls.filter((c) => c.method === 'eth_sendTransaction').length, 0);
  assert.equal(wallet.calls.filter((c) => c.method === 'eth_call').length, 0);
  assert.equal(run.storage.getItem('settleflow:base-pending:SF-ABCDEF'), null);
  assert.equal(run.elements.get('base-status').className, 'msg err');
  assert.match(run.elements.get('base-status').textContent, /no testnet USDC trustline/i);
  assert.ok(run.elements.get('base-status').textContent.includes(USDC_ISSUER));
  assert.equal(run.elements.get('base-step-approve').className, 'error');
  assert.notEqual(run.elements.get('base-step-burn').className, 'done');
});

test('pay page: resume trustline failure keeps the saved burn and shows clear trustline guidance, not Contract #13', async () => {
  const missing = {
    checked: true, error: false, ok: false, accountFunded: true, hasTrustline: false,
    assetCode: 'USDC', issuer: USDC_ISSUER, wallet: MERCHANT,
    message: `Receiving wallet ${MERCHANT} has no testnet USDC trustline for issuer ${USDC_ISSUER}. `
      + `Add the exact USDC trustline (asset code USDC, issuer ${USDC_ISSUER}) to the receiving wallet before paying from Base.`,
  };
  const saved = JSON.stringify({
    burnTxHash: BURN_HASH_PAGE, chainId: 84532, memo: 'SF-ABCDEF',
    createdAt: '2026-12-24T00:00:00.000Z',
  });
  const storage = makeStorage({ 'settleflow:base-pending:SF-ABCDEF': saved });
  const page = makePageFetch({
    trustline: missing,
    onProcess: () => jsonResponse({
      error: `${missing.message} Your Base burn ${BURN_HASH_PAGE.slice(0, 12)}… is saved — do not pay again. `
        + 'Add the exact USDC trustline to the receiving wallet, then click "Resume interrupted payment".',
      code: 'NO_TRUSTLINE',
      trustline: missing,
    }, 400),
  });
  const run = runBasePage({ fetchHandler: page.handler, wallet: null, storage });
  await flush();
  assert.equal(run.elements.get('base-resume-btn').hidden, false);
  await run.elements.get('base-resume-btn').listeners.click();
  await flush();

  assert.equal(page.state.processCalls, 1);
  assert.notEqual(storage.getItem('settleflow:base-pending:SF-ABCDEF'), null);
  assert.equal(run.elements.get('base-resume-btn').hidden, false);
  const status = run.elements.get('base-status').textContent;
  assert.match(status, /no testnet USDC trustline/i);
  assert.ok(status.includes(USDC_ISSUER));
  assert.match(status, /do not pay again/i);
  assert.match(status, /Resume interrupted payment/);
  assert.doesNotMatch(status, /Contract #13/);
  assert.equal(run.elements.get('trustline-status').className, 'msg err');
  assert.match(run.elements.get('trustline-status').textContent, /Base burn\/mint is blocked/);
});

test('pay page: live Base progress polls status while processing and stops after PAID', async () => {
  const timers = new Map();
  let nextTimerId = 100;
  const intervals = {
    setInterval(fn) {
      const id = nextTimerId++;
      timers.set(id, fn);
      return id;
    },
    clearInterval(id) { timers.delete(id); },
  };
  let releaseProcess;
  let markProcessStarted;
  const processGate = new Promise((resolve) => { releaseProcess = resolve; });
  const processStarted = new Promise((resolve) => { markProcessStarted = resolve; });
  const page = makePageFetch({
    statusHandler: (state) => {
      if (state.statusCalls === 1) {
        return jsonResponse({
          ok: true,
          stage: 'bridging',
          progress: 'Bridging / Waiting for Stellar mint...',
          message: 'Base burn confirmed; bridging USDC with Circle and waiting for attestation.',
          mintTxHash: null,
          invoiceStatus: 'UNPAID',
        });
      }
      if (state.statusCalls === 2) {
        return jsonResponse({
          ok: true,
          stage: 'waiting_stellar_mint',
          progress: 'Bridging / Waiting for Stellar mint...',
          message: 'Circle attestation received; waiting for the Stellar mint to confirm.',
          mintTxHash: null,
          invoiceStatus: 'UNPAID',
        });
      }
      return jsonResponse({
        ok: true,
        stage: 'reconciling',
        progress: 'Stellar mint confirmed',
        message: 'Stellar mint confirmed; reconciling the invoice...',
        mintTxHash: MINT_HASH,
        invoiceStatus: 'UNPAID',
      });
    },
    onProcess: async () => {
      markProcessStarted();
      await processGate;
      return jsonResponse({
        ok: true,
        duplicate: false,
        status: 'PAID',
        mintTxHash: MINT_HASH,
        invoice: pageInvoice({ status: 'PAID', receivedAmount: '10.0' }),
      });
    },
  });
  const wallet = makeWallet({ balance: 20000000n, allowance: 50000000n });
  const run = runBasePage({ fetchHandler: page.handler, wallet, intervals });
  await flush();

  const clickPromise = run.elements.get('base-pay-btn').listeners.click();
  await processStarted;
  await flush();
  assert.equal(page.state.processCalls, 1);
  assert.equal(page.state.statusCalls, 1);
  for (const step of ['wallet', 'approve', 'burn']) {
    assert.equal(run.elements.get(`base-step-${step}`).className, 'done');
  }
  assert.equal(run.elements.get('base-step-bridge').className, 'active');
  assert.equal(run.elements.get('base-step-minted').className, '');
  assert.equal(run.elements.get('base-step-invoice').className, '');
  assert.match(run.elements.get('base-status').textContent, /^Bridging \/ Waiting for Stellar mint\.\.\./);
  assert.match(run.elements.get('base-status').textContent, /waiting for Circle attestation/);
  assert.match(run.elements.get('status-line').textContent, /^Status: UNPAID/);
  const baseTimerId = [...timers.keys()].at(-1);
  assert.equal(typeof timers.get(baseTimerId), 'function');

  await timers.get(baseTimerId)();
  await flush();
  assert.equal(page.state.statusCalls, 2);
  assert.equal(run.elements.get('base-step-bridge').className, 'active');
  assert.equal(run.elements.get('base-step-minted').className, '');
  assert.match(run.elements.get('base-status').textContent, /^Bridging \/ Waiting for Stellar mint\.\.\./);
  assert.match(run.elements.get('base-status').textContent, /Circle attestation received; waiting for the Stellar mint to confirm/);
  assert.doesNotMatch(run.elements.get('base-status').textContent, /Invoice status: PAID/);

  await timers.get(baseTimerId)();
  await flush();
  assert.equal(page.state.statusCalls, 3);
  assert.equal(run.elements.get('base-step-bridge').className, 'done');
  assert.equal(run.elements.get('base-step-minted').className, 'done');
  assert.equal(run.elements.get('base-step-invoice').className, 'active');
  assert.match(run.elements.get('base-status').textContent, /Stellar mint confirmed — updating invoice/);
  assert.match(run.elements.get('status-line').textContent, /^Status: UNPAID/);
  assert.doesNotMatch(run.elements.get('base-status').textContent, /Invoice status: PAID/);
  const statusUrls = run.calls.filter((c) => c.url.includes('/base/status')).map((c) => c.url);
  assert.equal(statusUrls.length, 3);
  assert.ok(statusUrls.every((u) => u.includes('token=priv-token-123') && u.includes(`burnTxHash=${BURN_HASH_PAGE}`)));

  releaseProcess();
  await clickPromise;
  await flush();
  for (const step of ['wallet', 'approve', 'burn', 'bridge', 'minted', 'invoice']) {
    assert.equal(run.elements.get(`base-step-${step}`).className, 'done');
  }
  assert.equal(run.elements.get('base-status').className, 'msg ok');
  assert.match(run.elements.get('base-status').textContent, /Invoice status: PAID/);
  assert.doesNotMatch(run.elements.get('base-status').textContent, /Bridging/);
  assert.equal(timers.has(baseTimerId), false);
  assert.equal(page.state.statusCalls, 3);
});

test('pay page: missing hosted relayer error says burn saved, do not pay again, resume later', async () => {
  const relayerMessage = 'Hosted cross-chain relayer not configured (CROSSCHAIN_RELAYER_SECRET is missing on the server). '
    + 'Your Base burn is saved on-chain — do not pay again. Contact the operator, then click "Resume interrupted payment" later.';
  const page = makePageFetch({
    onProcess: () => jsonResponse({ error: relayerMessage, code: 'RELAYER_NOT_CONFIGURED' }, 503),
  });
  const wallet = makeWallet({ balance: 20000000n, allowance: 50000000n });
  const run = runBasePage({ fetchHandler: page.handler, wallet });
  await flush();
  await run.elements.get('base-pay-btn').listeners.click();
  await flush();

  assert.equal(wallet.calls.filter((c) => c.method === 'eth_sendTransaction').length, 1);
  assert.equal(page.state.processCalls, 1);
  assert.match(run.elements.get('base-status').textContent, /hosted cross-chain relayer not configured/i);
  assert.match(run.elements.get('base-status').textContent, /burn is saved/i);
  assert.match(run.elements.get('base-status').textContent, /do not pay again/i);
  assert.match(run.elements.get('base-status').textContent, /Resume interrupted payment/i);
  assert.notEqual(run.storage.getItem('settleflow:base-pending:SF-ABCDEF'), null);
  assert.equal(run.elements.get('base-resume-btn').hidden, false);
});
