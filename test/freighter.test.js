'use strict';
// Phase 2: Freighter pay button support.
// Offline tests for server/freighter.js, the token-gated buyer
// prepare/submit endpoints, and the pay.html wallet flow (mocked Freighter +
// mocked Horizon). No network, no secrets committed.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const {
  Account, Asset, BASE_FEE, Keypair, Memo, Networks, Operation, TransactionBuilder,
} = require('@stellar/stellar-sdk');

const ROOT = path.join(__dirname, '..');
const freighter = require('../server/freighter');
const { preparePayment, validateSignedTx, submitSignedPayment, availableXlmStroops } = freighter;
const { toStroops } = require('../server/money');

const USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const USDC = { code: 'USDC', issuer: USDC_ISSUER };
const WALLET_A = 'GAKDEMUODSWEDDC65BH3EGAEAU6X6V6CGYS36VWOIY6FIQFEB4U5XCQK';
const WALLET_B = 'GBGZID6BWPKMW2S46JSAJAL5IIF5TFOO5O7EGRLZ33C6U3GTER5RJRZH';
const HORIZON = 'https://horizon-testnet.stellar.org';
const TEST_MERCHANT_TOKEN = 'test-token-a';
const TEST_SECRET = 'sf-freighter-test-intent-secret-0123456789';

const PAYER_KP = Keypair.random();
const PAYER = PAYER_KP.publicKey();
const OTHER_KP = Keypair.random();
let baseUrl = '';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function fixtureInvoice(patch = {}) {
  return {
    id: 'inv-freighter-1',
    memoCode: 'SF-ABCDEF',
    customer: 'Freighter Co',
    amount: '10.00',
    asset: USDC,
    dueDate: '2026-12-31',
    receivingWallet: WALLET_A,
    createdAt: '2026-12-23T00:00:00.000Z',
    payments: [],
    receivedAmount: '0.0',
    status: 'UNPAID',
    ...patch,
  };
}

function accountFixture({ xlm = '10.0', usdc = null, issuer = USDC_ISSUER, subentries = 0 } = {}) {
  const balances = [{ asset_type: 'native', balance: xlm }];
  if (usdc !== null) {
    balances.push({
      asset_type: 'credit_alphanum4',
      asset_code: 'USDC',
      asset_issuer: issuer,
      balance: usdc,
    });
  }
  return {
    sequence: '123',
    subentry_count: subentries,
    num_sponsoring: 0,
    num_sponsored: 0,
    balances,
  };
}

function jsonResponse(body, status = 200) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => (typeof body === 'string' ? JSON.parse(body) : body),
    text: async () => text,
  };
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

// ---------------------------------------------------------------------------
// A. preparePayment (unsigned tx building + balance/trustline preflight)

test('freighter prepare: direct XLM payment builds an unsigned tx with the exact memo', async () => {
  const inv = fixtureInvoice({ asset: { code: 'XLM' }, amount: '5.00', memoCode: 'SF-XLM123' });
  const { result: prepared, calls } = await withOutboundMock(
    () => jsonResponse(accountFixture({ xlm: '10.0' })),
    () => preparePayment({ invoice: inv, source: 'XLM', publicKey: PAYER, horizonUrl: HORIZON })
  );
  assert.equal(prepared.network, 'TESTNET');
  assert.equal(prepared.networkPassphrase, Networks.TESTNET);
  assert.equal(prepared.memo, 'SF-XLM123');
  assert.equal(prepared.op, 'payment');
  assert.equal(prepared.publicKey, PAYER);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/accounts\//);

  const tx = TransactionBuilder.fromXDR(prepared.xdr, Networks.TESTNET);
  assert.equal(tx.signatures.length, 0);
  assert.equal(tx.memo.type, 'text');
  assert.equal(Buffer.from(tx.memo.value).toString('utf8'), 'SF-XLM123');
  assert.equal(tx.operations.length, 1);
  const op = tx.operations[0];
  assert.equal(op.type, 'payment');
  assert.equal(op.destination, WALLET_A);
  assert.equal(op.asset.isNative(), true);
  assert.equal(toStroops(op.amount), toStroops('5.0'));
});

test('freighter prepare: direct USDC payment requires a matching trustline and balance', async () => {
  const inv = fixtureInvoice({ amount: '10.00' });
  const { result: prepared } = await withOutboundMock(
    () => jsonResponse(accountFixture({ xlm: '10.0', usdc: '25.0' })),
    () => preparePayment({ invoice: inv, source: 'USDC', publicKey: PAYER, horizonUrl: HORIZON })
  );
  assert.equal(prepared.op, 'payment');
  assert.equal(prepared.source, 'USDC');
  assert.equal(prepared.payment.memo, 'SF-ABCDEF');
  const tx = TransactionBuilder.fromXDR(prepared.xdr, Networks.TESTNET);
  const op = tx.operations[0];
  assert.equal(op.type, 'payment');
  assert.equal(op.asset.code, 'USDC');
  assert.equal(op.asset.issuer, USDC_ISSUER);
  assert.equal(toStroops(op.amount), toStroops('10.0'));
});

test('freighter prepare: XLM->USDC uses live Horizon quote and pathPaymentStrictReceive', async () => {
  const inv = fixtureInvoice({ amount: '10.00' });
  const { result: prepared, calls } = await withOutboundMock(({ url }) => {
    if (url.includes('/paths/strict-receive')) {
      return jsonResponse({ _embedded: { records: [
        { source_asset_type: 'native', source_amount: '4.7', destination_amount: '10.0', path: [] },
      ] } });
    }
    return jsonResponse(accountFixture({ xlm: '10.0' }));
  }, () => preparePayment({ invoice: inv, source: 'XLM', publicKey: PAYER, horizonUrl: HORIZON }));
  assert.equal(prepared.op, 'pathPaymentStrictReceive');
  assert.equal(prepared.source, 'XLM');
  assert.equal(prepared.payment.sendMax, '4.935');
  assert.equal(prepared.payment.destAmount, '10.0');
  assert.equal(calls.length, 2);
  assert.match(calls[0].url, /\/paths\/strict-receive/);

  const tx = TransactionBuilder.fromXDR(prepared.xdr, Networks.TESTNET);
  const op = tx.operations[0];
  assert.equal(op.type, 'pathPaymentStrictReceive');
  assert.equal(op.sendAsset.isNative(), true);
  assert.equal(toStroops(op.sendMax), toStroops('4.935'));
  assert.equal(op.destAsset.code, 'USDC');
  assert.equal(op.destAsset.issuer, USDC_ISSUER);
  assert.equal(toStroops(op.destAmount), toStroops('10.0'));
  assert.equal(op.destination, WALLET_A);
  assert.equal(Buffer.from(tx.memo.value).toString('utf8'), 'SF-ABCDEF');
});

test('pay page: Varial (formerly Freighter) label, self-hosted SDK and license notice', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'pay.html'), 'utf8');
  assert.match(html, /Pay with Varial \(formerly Freighter\)/);
  assert.match(html, /href="\/vendor\/varial-sdk-7\.0\.0\.NOTICE\.md"/);
  assert.match(html, /<script src="\/vendor\/varial-sdk-7\.0\.0\.min\.js"><\/script>/);
  assert.ok(!html.includes('unpkg.com'), 'SDK must be self-hosted, not loaded from unpkg');
  assert.ok(!/https?:\/\/[^"']*varial-sdk/.test(html), 'SDK must not load from a remote host');

  const sdk = fs.readFileSync(path.join(ROOT, 'public', 'vendor', 'varial-sdk-7.0.0.min.js'), 'utf8');
  assert.ok(sdk.length > 10000);
  assert.match(sdk, /exports\.freighterApi/);
  const notice = fs.readFileSync(path.join(ROOT, 'public', 'vendor', 'varial-sdk-7.0.0.NOTICE.md'), 'utf8');
  assert.match(notice, /Apache|Stellar Development Foundation/);
  assert.match(notice, /MIT License/);
});

test('pay page: payment cards are ordered manual, Base, SEP-7 with desktop Varial kept prominent', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'pay.html'), 'utf8');
  const manual = html.indexOf('id="manual-pay-card"');
  const sep7 = html.indexOf('id="sep7-card"');
  const base = html.indexOf('id="base-card"');
  const freighter = html.indexOf('id="freighter-card"');
  assert.ok(manual > 0, 'manual payment card must exist');
  assert.ok(manual < base, 'manual payment must come before Base');
  assert.ok(base < sep7, 'Base must come before SEP-7 on phones');
  assert.ok(sep7 < freighter, 'desktop extension card must remain in the markup');
  assert.match(html, /<div class="pay-methods">/);
  assert.match(html, /<h3>Pay manually from phone wallet<\/h3>/);
  assert.match(html, /<h3>Try open in Stellar wallet app \(SEP-7\)<\/h3>/);
  assert.match(html, /<h3>Pay from Base MetaMask \(USDC\)<\/h3>/);
  assert.match(html, /<h3>Pay with Varial \(formerly Freighter\)<\/h3>/);
  assert.match(html, /opens blank\/black or does not load[\s\S]*?use the manual payment above/i);
  assert.match(html, /Remaining balance on this invoice/i);
  assert.match(html, /dashboard will show PARTIAL, PAID or OVERPAID/i);
  assert.match(html, /id="buyer-amount-input"/);
  assert.match(html, /id="manual-remaining"/);
  assert.match(html, /id="trustline-status"/);

  const css = fs.readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8');
  assert.match(css, /@media \(min-width: 721px\) \{[\s\S]*?\.pay-methods #freighter-card \{ order: -1; \}/);
  assert.match(css, /\.manual-steps \{/);
});

test('freighter prepare: missing USDC trustline is a clear NO_TRUSTLINE error', async () => {
  const inv = fixtureInvoice({ amount: '10.00' });
  await withOutboundMock(
    () => jsonResponse(accountFixture({ xlm: '10.0', usdc: null })),
    () => assert.rejects(
      preparePayment({ invoice: inv, source: 'USDC', publicKey: PAYER, horizonUrl: HORIZON }),
      (err) => err.code === 'NO_TRUSTLINE' && /no USDC trustline/i.test(err.message) && /Add the testnet USDC trustline/i.test(err.message)
    )
  );
  // Wrong issuer trustline is equally absent.
  await withOutboundMock(
    () => jsonResponse(accountFixture({ xlm: '10.0', usdc: '50.0', issuer: WALLET_B })),
    () => assert.rejects(
      preparePayment({ invoice: inv, source: 'USDC', publicKey: PAYER, horizonUrl: HORIZON }),
      (err) => err.code === 'NO_TRUSTLINE'
    )
  );
});

test('freighter prepare: low XLM and low USDC balances are clear LOW_BALANCE errors', async () => {
  const xlmInv = fixtureInvoice({ asset: { code: 'XLM' }, amount: '5.00' });
  await withOutboundMock(
    () => jsonResponse(accountFixture({ xlm: '2.0' })),
    () => assert.rejects(
      preparePayment({ invoice: xlmInv, source: 'XLM', publicKey: PAYER, horizonUrl: HORIZON }),
      (err) => err.code === 'LOW_BALANCE' && /Low XLM balance/i.test(err.message) && /need 5\.00001 XLM/.test(err.message)
    )
  );

  const usdcInv = fixtureInvoice({ amount: '10.00' });
  await withOutboundMock(
    () => jsonResponse(accountFixture({ xlm: '10.0', usdc: '3.0' })),
    () => assert.rejects(
      preparePayment({ invoice: usdcInv, source: 'USDC', publicKey: PAYER, horizonUrl: HORIZON }),
      (err) => err.code === 'LOW_BALANCE' && /Low USDC balance/i.test(err.message) && /only 3\.0 USDC/.test(err.message)
    )
  );
});

test('freighter prepare: reserve calculation and path low balance use spendable XLM', async () => {
  const inv = fixtureInvoice({ amount: '10.00' });
  // 5.0 XLM with 1 subentry: reserve (2+1)*0.5 = 1.5, spendable = 3.5 XLM.
  const acct = accountFixture({ xlm: '5.0', subentries: 1 });
  assert.equal(availableXlmStroops(acct), 35_000_000n);
  await withOutboundMock(({ url }) => {
    if (url.includes('/paths/strict-receive')) {
      return jsonResponse({ _embedded: { records: [
        { source_asset_type: 'native', source_amount: '4.7', destination_amount: '10.0', path: [] },
      ] } });
    }
    return jsonResponse(acct);
  }, () => assert.rejects(
    preparePayment({ invoice: inv, source: 'XLM', publicKey: PAYER, horizonUrl: HORIZON }),
    (err) => err.code === 'LOW_BALANCE' && /Low XLM balance/i.test(err.message)
  ));
});

test('freighter prepare: unfunded account, bad key, unsupported source and settled invoice', async () => {
  const inv = fixtureInvoice({ amount: '10.00' });
  await withOutboundMock(
    () => jsonResponse({ error: 'not found' }, 404),
    () => assert.rejects(
      preparePayment({ invoice: inv, source: 'USDC', publicKey: PAYER, horizonUrl: HORIZON }),
      (err) => err.code === 'ACCOUNT_NOT_FUNDED' && /not funded/.test(err.message) && /Friendbot/.test(err.message)
    )
  );
  await withOutboundMock(
    () => { throw new Error('should not fetch'); },
    () => assert.rejects(
      preparePayment({ invoice: inv, source: 'USDC', publicKey: 'NOPE', horizonUrl: HORIZON }),
      (err) => err.code === 'INVALID_WALLET'
    )
  );
  await withOutboundMock(
    () => { throw new Error('should not fetch'); },
    () => assert.rejects(
      preparePayment({ invoice: inv, source: 'EURC', publicKey: PAYER, horizonUrl: HORIZON }),
      (err) => err.code === 'UNSUPPORTED_SOURCE'
    )
  );
  await withOutboundMock(
    () => { throw new Error('should not fetch'); },
    () => assert.rejects(
      preparePayment({
        invoice: fixtureInvoice({ status: 'PAID', receivedAmount: '10.0' }),
        source: 'USDC', publicKey: PAYER, horizonUrl: HORIZON,
      }),
      (err) => err.statusCode === 409 && err.code === 'ALREADY_SETTLED'
    )
  );
});

test('freighter prepare: a PARTIAL invoice asks only for the remainder', async () => {
  const inv = fixtureInvoice({ amount: '10.00', receivedAmount: '4.0', status: 'PARTIAL' });
  const { result: prepared } = await withOutboundMock(
    () => jsonResponse(accountFixture({ xlm: '10.0', usdc: '20.0' })),
    () => preparePayment({ invoice: inv, source: 'USDC', publicKey: PAYER, horizonUrl: HORIZON })
  );
  assert.equal(prepared.payment.amount, '6.0');
});

test('freighter prepare: buyer-edited partial amount keeps destination, asset, issuer and memo locked', async () => {
  const inv = fixtureInvoice({ amount: '10.00', memoCode: 'SF-EDIT01' });
  const { result: prepared } = await withOutboundMock(
    () => jsonResponse(accountFixture({ xlm: '10.0', usdc: '20.0' })),
    () => preparePayment({ invoice: inv, source: 'USDC', publicKey: PAYER, horizonUrl: HORIZON, amount: '4.0' })
  );
  assert.equal(prepared.payment.amount, '4.0');
  assert.equal(prepared.payment.destination, WALLET_A);
  assert.equal(prepared.payment.asset.code, 'USDC');
  assert.equal(prepared.payment.asset.issuer, USDC_ISSUER);
  assert.equal(prepared.payment.memo, 'SF-EDIT01');
  const tx = TransactionBuilder.fromXDR(prepared.xdr, Networks.TESTNET);
  const op = tx.operations[0];
  assert.equal(toStroops(op.amount), toStroops('4.0'));
  assert.equal(op.destination, WALLET_A);
  assert.equal(op.asset.code, 'USDC');
  assert.equal(op.asset.issuer, USDC_ISSUER);
  assert.equal(Buffer.from(tx.memo.value).toString('utf8'), 'SF-EDIT01');
});

test('freighter prepare: buyer-edited overpayment and XLM path quote use the edited target', async () => {
  const inv = fixtureInvoice({ amount: '10.00' });
  const { result: over } = await withOutboundMock(
    () => jsonResponse(accountFixture({ xlm: '10.0', usdc: '20.0' })),
    () => preparePayment({ invoice: inv, source: 'USDC', publicKey: PAYER, horizonUrl: HORIZON, amount: '12.5' })
  );
  assert.equal(over.payment.amount, '12.5');

  const quoteCalls = [];
  const { result: path } = await withOutboundMock(({ url }) => {
    quoteCalls.push(String(url));
    if (url.includes('/paths/strict-receive')) {
      return jsonResponse({ _embedded: { records: [
        { source_asset_type: 'native', source_amount: '1.9', destination_amount: '4.0', path: [] },
      ] } });
    }
    return jsonResponse(accountFixture({ xlm: '10.0' }));
  }, () => preparePayment({ invoice: inv, source: 'XLM', publicKey: PAYER, horizonUrl: HORIZON, amount: '4.0' }));
  assert.equal(path.payment.destAmount, '4.0');
  assert.equal(path.payment.sendMax, '1.995');
  const quoteUrl = new URL(quoteCalls[0]);
  assert.equal(quoteUrl.searchParams.get('destination_amount'), '4.0');
  const tx = TransactionBuilder.fromXDR(path.xdr, Networks.TESTNET);
  assert.equal(toStroops(tx.operations[0].destAmount), toStroops('4.0'));
  assert.equal(tx.operations[0].destination, WALLET_A);
  assert.equal(tx.operations[0].destAsset.issuer, USDC_ISSUER);
});

test('freighter prepare: zero, negative, malformed and >7 decimal buyer amounts are rejected before Horizon', async () => {
  const inv = fixtureInvoice({ amount: '10.00' });
  for (const amount of ['0', '0.0', '-1', 'abc', '1.00000001', '']) {
    const { calls } = await withOutboundMock(
      () => { throw new Error('should not call Horizon'); },
      async () => {
        await assert.rejects(
          () => preparePayment({ invoice: inv, source: 'USDC', publicKey: PAYER, horizonUrl: HORIZON, amount }),
          (e) => e.code === 'INVALID_AMOUNT' && e.statusCode === 400
        );
        return {};
      }
    );
    assert.equal(calls.length, 0, `invalid amount ${JSON.stringify(amount)} must not call Horizon`);
  }
});

// ---------------------------------------------------------------------------
// B. signed transaction validation + submit

function makeSignedTx({
  kp = PAYER_KP, invoice = fixtureInvoice(), operations, signWith = [kp], memo = invoice.memoCode,
} = {}) {
  const account = new Account(kp.publicKey(), '123');
  let builder = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET });
  const ops = operations || [Operation.payment({
    destination: invoice.receivingWallet,
    asset: new Asset('USDC', USDC_ISSUER),
    amount: '10.0',
  })];
  for (const op of ops) builder = builder.addOperation(op);
  const tx = builder.addMemo(Memo.text(memo)).setTimeout(60).build();
  for (const signer of signWith) if (signer) tx.sign(signer);
  return tx.toXDR();
}

test('freighter validate: signed tx matching the invoice passes; malformed/mismatched ones fail clearly', () => {
  const inv = fixtureInvoice();
  const good = validateSignedTx(makeSignedTx({ invoice: inv }), inv);
  assert.equal(good.operations.length, 1);

  assert.throws(() => validateSignedTx('', inv), (e) => e.code === 'INVALID_XDR');
  assert.throws(() => validateSignedTx('not-xdr', inv), (e) => e.code === 'INVALID_XDR');
  assert.throws(
    () => validateSignedTx(makeSignedTx({ invoice: inv, signWith: [] }), inv),
    (e) => e.code === 'UNSIGNED_TX'
  );
  assert.throws(
    () => validateSignedTx(makeSignedTx({ invoice: inv, signWith: [OTHER_KP] }), inv),
    (e) => e.code === 'INVALID_SIGNATURE'
  );
  assert.throws(
    () => validateSignedTx(makeSignedTx({ invoice: inv, memo: 'SF-WRONG1' }), inv),
    (e) => e.code === 'MEMO_MISMATCH'
  );
  assert.throws(
    () => validateSignedTx(makeSignedTx({
      invoice: inv,
      operations: [Operation.payment({ destination: WALLET_B, asset: new Asset('USDC', USDC_ISSUER), amount: '10.0' })],
    }), inv),
    (e) => e.code === 'DESTINATION_MISMATCH'
  );
  assert.throws(
    () => validateSignedTx(makeSignedTx({
      invoice: inv,
      operations: [Operation.payment({ destination: WALLET_A, asset: Asset.native(), amount: '10.0' })],
    }), inv),
    (e) => e.code === 'ASSET_MISMATCH'
  );
  assert.throws(
    () => validateSignedTx(makeSignedTx({
      invoice: inv,
      operations: [Operation.payment({ destination: WALLET_A, asset: new Asset('USDC', USDC_ISSUER), amount: '9.0' })],
    }), inv),
    (e) => e.code === 'AMOUNT_CHANGED' && e.statusCode === 409
  );
  assert.throws(
    () => validateSignedTx(makeSignedTx({
      invoice: inv,
      operations: [
        Operation.payment({ destination: WALLET_A, asset: new Asset('USDC', USDC_ISSUER), amount: '10.0' }),
        Operation.payment({ destination: WALLET_A, asset: new Asset('USDC', USDC_ISSUER), amount: '1.0' }),
      ],
    }), inv),
    (e) => e.code === 'INVALID_OPERATION'
  );
  assert.throws(
    () => validateSignedTx(makeSignedTx({ invoice: inv }), fixtureInvoice({ receivedAmount: '10.0', status: 'PAID' })),
    (e) => e.code === 'ALREADY_SETTLED' && e.statusCode === 409
  );
});

test('freighter validate: explicit buyer amount accepts partial/overpaid tx and still locks destination, asset, issuer and memo', () => {
  const inv = fixtureInvoice();
  const partial = makeSignedTx({
    invoice: inv,
    operations: [Operation.payment({ destination: WALLET_A, asset: new Asset('USDC', USDC_ISSUER), amount: '4.0' })],
  });
  assert.equal(toStroops(validateSignedTx(partial, inv, { amount: '4.0' }).operations[0].amount), toStroops('4.0'));

  const over = makeSignedTx({
    invoice: inv,
    operations: [Operation.payment({ destination: WALLET_A, asset: new Asset('USDC', USDC_ISSUER), amount: '12.5' })],
  });
  assert.equal(toStroops(validateSignedTx(over, inv, { amount: '12.5' }).operations[0].amount), toStroops('12.5'));

  assert.throws(
    () => validateSignedTx(partial, inv, { amount: '5.0' }),
    (e) => e.code === 'AMOUNT_CHANGED' && e.statusCode === 409
  );
  assert.throws(
    () => validateSignedTx(partial, inv, { amount: '0' }),
    (e) => e.code === 'INVALID_AMOUNT' && e.statusCode === 400
  );
  assert.throws(
    () => validateSignedTx(makeSignedTx({
      invoice: inv,
      operations: [Operation.payment({ destination: WALLET_B, asset: new Asset('USDC', USDC_ISSUER), amount: '4.0' })],
    }), inv, { amount: '4.0' }),
    (e) => e.code === 'DESTINATION_MISMATCH'
  );
  assert.throws(
    () => validateSignedTx(makeSignedTx({
      invoice: inv,
      operations: [Operation.payment({ destination: WALLET_A, asset: new Asset('USDC', USDC_ISSUER), amount: '4.0' })],
      memo: 'SF-WRONG1',
    }), inv, { amount: '4.0' }),
    (e) => e.code === 'MEMO_MISMATCH'
  );
  assert.throws(
    () => validateSignedTx(makeSignedTx({
      invoice: inv,
      operations: [Operation.payment({ destination: WALLET_A, asset: Asset.native(), amount: '4.0' })],
    }), inv, { amount: '4.0' }),
    (e) => e.code === 'ASSET_MISMATCH'
  );
  const pathPartial = makeSignedTx({
    invoice: inv,
    operations: [Operation.pathPaymentStrictReceive({
      sendAsset: Asset.native(),
      sendMax: '1.995',
      destination: WALLET_A,
      destAsset: new Asset('USDC', USDC_ISSUER),
      destAmount: '4.0',
      path: [],
    })],
  });
  assert.equal(toStroops(validateSignedTx(pathPartial, inv, { amount: '4.0' }).operations[0].destAmount), toStroops('4.0'));
  assert.throws(
    () => validateSignedTx(pathPartial, inv, { amount: '5.0' }),
    (e) => e.code === 'AMOUNT_CHANGED'
  );
});

test('freighter validate: pathPaymentStrictReceive XLM->USDC matches the invoice', () => {
  const inv = fixtureInvoice();
  const pathTx = makeSignedTx({
    invoice: inv,
    operations: [Operation.pathPaymentStrictReceive({
      sendAsset: Asset.native(),
      sendMax: '4.935',
      destination: WALLET_A,
      destAsset: new Asset('USDC', USDC_ISSUER),
      destAmount: '10.0',
      path: [],
    })],
  });
  const tx = validateSignedTx(pathTx, inv);
  assert.equal(tx.operations[0].type, 'pathPaymentStrictReceive');

  const wrongDest = makeSignedTx({
    invoice: inv,
    operations: [Operation.pathPaymentStrictReceive({
      sendAsset: Asset.native(),
      sendMax: '4.935',
      destination: WALLET_A,
      destAsset: Asset.native(),
      destAmount: '10.0',
      path: [],
    })],
  });
  assert.throws(() => validateSignedTx(wrongDest, inv), (e) => e.code === 'ASSET_MISMATCH');
});

test('freighter submit: submits signed XDR to Horizon, waits for inclusion, returns hash and ledger', async () => {
  const inv = fixtureInvoice();
  const signedXdr = makeSignedTx({ invoice: inv });
  const hash = 'abc123hash';
  const { result, calls } = await withOutboundMock(({ url, opts }) => {
    if (url.endsWith('/transactions') && opts.method === 'POST') {
      return jsonResponse({ hash });
    }
    if (url.endsWith(`/transactions/${hash}`)) {
      return jsonResponse({ hash, successful: true, ledger: 42 });
    }
    throw new Error(`unexpected Horizon call ${url}`);
  }, () => submitSignedPayment({ invoice: inv, xdr: signedXdr, horizonUrl: HORIZON }));
  assert.deepEqual(result, { txHash: hash, ledger: 42, successful: true });
  assert.equal(calls.length, 2);
  assert.match(calls[0].opts.body, /^tx=/);
});

test('freighter submit: Horizon rejection is surfaced as SUBMIT_FAILED', async () => {
  const inv = fixtureInvoice();
  const signedXdr = makeSignedTx({ invoice: inv });
  await withOutboundMock(
    () => jsonResponse({ extras: { result_codes: { transaction: 'tx_bad_seq' } } }, 400),
    () => assert.rejects(
      submitSignedPayment({ invoice: inv, xdr: signedXdr, horizonUrl: HORIZON }),
      (e) => e.code === 'SUBMIT_FAILED' && /tx_bad_seq/.test(e.message)
    )
  );
});

// ---------------------------------------------------------------------------
// C. HTTP buyer endpoints (private-token gated, no merchant auth needed)

let server = null;
let serverStore = null;
let serverTmp = null;

async function httpReq(pathname, opts = {}) {
  const { method = 'GET', body, merchant = true } = opts;
  const headers = { ...(opts.headers || {}) };
  if (merchant) headers.Authorization = `Bearer ${TEST_MERCHANT_TOKEN}`;
  const res = await fetch(baseUrl + pathname, { method, headers, body });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  return { status: res.status, headers: res.headers, text, json };
}

function postJson(pathname, body, opts = {}) {
  return httpReq(pathname, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    ...opts,
  });
}

before(async () => {
  serverTmp = tmpDir('sf-freighter-');
  process.env.PORT = '0';
  process.env.DATA_DIR = serverTmp;
  process.env.DEMO_SEED = '0';
  process.env.NODE_ENV = 'test';
  process.env.MERCHANT_TOKENS = 'test-token-a=default';
  process.env.WATCH_WALLETS = ',';
  process.env.INTENT_SECRET = TEST_SECRET;
  const mod = require('../server/index');
  server = mod.server;
  serverStore = mod.store;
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

test('api freighter: prepare/submit require the invoice private token and merchant auth is not needed', async () => {
  const created = await postJson('/api/invoices', {
    customer: 'Freighter API Co', amount: '5.00', asset: 'XLM',
    dueDate: '2027-01-15', receivingWallet: WALLET_B,
  });
  assert.equal(created.status, 201);
  const { memoCode, privateToken } = created.json.invoice;

  const missing = await postJson(`/api/pay/${memoCode}/prepare`, { source: 'XLM', publicKey: PAYER }, { merchant: false });
  assert.equal(missing.status, 403);
  assert.match(missing.json.error, /private token/);
  const wrong = await postJson(`/api/pay/${memoCode}/submit?token=bad`, { xdr: 'x' }, { merchant: false });
  assert.equal(wrong.status, 403);

  const badKey = await withOutboundMock(
    () => { throw new Error('should not call Horizon'); },
    () => postJson(`/api/pay/${memoCode}/prepare?token=${privateToken}`,
      { source: 'XLM', publicKey: 'NOPE' }, { merchant: false })
  );
  assert.equal(badKey.result.status, 400);
  assert.equal(badKey.result.json.code, 'INVALID_WALLET');
  assert.equal(badKey.calls.length, 0);

  const good = await withOutboundMock(
    () => jsonResponse(accountFixture({ xlm: '10.0' })),
    () => postJson(`/api/pay/${memoCode}/prepare?token=${privateToken}`,
      { source: 'XLM', publicKey: PAYER }, { merchant: false })
  );
  assert.equal(good.result.status, 200);
  assert.equal(good.result.json.memo, memoCode);
  assert.equal(good.result.json.network, 'TESTNET');
  const tx = TransactionBuilder.fromXDR(good.result.json.xdr, Networks.TESTNET);
  assert.equal(Buffer.from(tx.memo.value).toString('utf8'), memoCode);
  assert.equal(tx.operations[0].asset.isNative(), true);
});

test('api freighter: submit reconciles the invoice to PAID immediately after testnet confirmation', async () => {
  const created = await postJson('/api/invoices', {
    customer: 'Freighter Submit Co', amount: '10.00', asset: 'USDC',
    dueDate: '2027-01-15', receivingWallet: WALLET_A,
  });
  assert.equal(created.status, 201);
  const { memoCode, privateToken } = created.json.invoice;
  const hash = 'feedface1234567890';
  const signedXdr = makeSignedTx({
    invoice: fixtureInvoice({ memoCode, receivingWallet: WALLET_A }),
  });
  const record = {
    type: 'payment',
    id: 'op-1',
    paging_token: '1',
    transaction_hash: hash,
    from: PAYER,
    to: WALLET_A,
    amount: '10.0',
    asset_type: 'credit_alphanum4',
    asset_code: 'USDC',
    asset_issuer: USDC_ISSUER,
    created_at: '2026-12-23T00:00:00Z',
    transaction: { memo: memoCode },
  };
  const { result, calls } = await withOutboundMock(({ url, opts }) => {
    if (url.endsWith('/transactions') && opts.method === 'POST') return jsonResponse({ hash });
    if (url.endsWith(`/transactions/${hash}`)) return jsonResponse({ hash, successful: true, ledger: 77 });
    if (url.includes(`/accounts/${WALLET_A}/payments`)) {
      return jsonResponse({ _embedded: { records: [record] } });
    }
    throw new Error(`unexpected Horizon call ${url}`);
  }, () => postJson(`/api/pay/${memoCode}/submit?token=${privateToken}`,
    { xdr: signedXdr }, { merchant: false }));
  assert.equal(result.status, 200, JSON.stringify(result.json));
  assert.equal(result.json.txHash, hash);
  assert.equal(result.json.ledger, 77);
  assert.equal(result.json.successful, true);
  assert.equal(result.json.invoice.status, 'PAID');
  assert.equal(result.json.invoice.receivedAmount, '10.0');
  assert.ok(calls.some((c) => c.url.endsWith('/transactions') && c.opts.method === 'POST'));
  assert.ok(calls.some((c) => c.url.includes(`/accounts/${WALLET_A}/payments`)));

  const payView = await httpReq(`/api/pay/${memoCode}?token=${privateToken}`, { merchant: false });
  assert.equal(payView.status, 200);
  assert.equal(payView.json.status, 'PAID');
  assert.equal(payView.json.receivedAmount, '10.0');
  assert.equal(serverStore.getInvoiceByMemo(memoCode).status, 'PAID');
});

test('api freighter: submit accepts a buyer-edited partial amount and reconciles PARTIAL immediately', async () => {
  const created = await postJson('/api/invoices', {
    customer: 'Freighter Partial Co', amount: '10.00', asset: 'USDC',
    dueDate: '2027-01-15', receivingWallet: WALLET_A,
  });
  assert.equal(created.status, 201);
  const { memoCode, privateToken } = created.json.invoice;
  const hash = 'feedface9876543210';
  const signedXdr = makeSignedTx({
    invoice: fixtureInvoice({ memoCode, receivingWallet: WALLET_A }),
    operations: [Operation.payment({
      destination: WALLET_A,
      asset: new Asset('USDC', USDC_ISSUER),
      amount: '4.0',
    })],
  });
  const record = {
    type: 'payment',
    id: 'op-partial-1',
    paging_token: '2',
    transaction_hash: hash,
    from: PAYER,
    to: WALLET_A,
    amount: '4.0',
    asset_type: 'credit_alphanum4',
    asset_code: 'USDC',
    asset_issuer: USDC_ISSUER,
    created_at: '2026-12-23T00:00:00Z',
    transaction: { memo: memoCode },
  };
  const { result, calls } = await withOutboundMock(({ url, opts }) => {
    if (url.endsWith('/transactions') && opts.method === 'POST') return jsonResponse({ hash });
    if (url.endsWith(`/transactions/${hash}`)) return jsonResponse({ hash, successful: true, ledger: 79 });
    if (url.includes(`/accounts/${WALLET_A}/payments`)) {
      return jsonResponse({ _embedded: { records: [record] } });
    }
    throw new Error(`unexpected Horizon call ${url}`);
  }, () => postJson(`/api/pay/${memoCode}/submit?token=${privateToken}`,
    { xdr: signedXdr, amount: '4.0' }, { merchant: false }));
  assert.equal(result.status, 200, JSON.stringify(result.json));
  assert.equal(result.json.invoice.status, 'PARTIAL');
  assert.equal(result.json.invoice.receivedAmount, '4.0');
  assert.equal(serverStore.getInvoiceByMemo(memoCode).status, 'PARTIAL');
  assert.ok(calls.some((c) => c.url.endsWith('/transactions') && c.opts.method === 'POST'));
});

test('api freighter: submit detects the first payment after confirm when the wallet cursor was "now"', async () => {
  const previousCursor = serverStore.data.cursors[WALLET_B];
  try {
    serverStore.setCursor(WALLET_B, 'now');
    const created = await postJson('/api/invoices', {
      customer: 'Freighter Baseline Co', amount: '10.00', asset: 'USDC',
      dueDate: '2027-01-15', receivingWallet: WALLET_B,
    });
    assert.equal(created.status, 201);
    const { memoCode, privateToken } = created.json.invoice;
    const hash = 'cafebabe1234567890';
    const signedXdr = makeSignedTx({
      invoice: fixtureInvoice({ memoCode, receivingWallet: WALLET_B }),
    });
    const oldRecord = {
      type: 'payment', id: 'op-old', paging_token: '50', transaction_hash: 'old-hash',
      from: PAYER, to: WALLET_B, amount: '10.0',
      asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: USDC_ISSUER,
      created_at: '2026-12-22T00:00:00Z', transaction: { memo: 'SF-OLDOLD' },
    };
    const newRecord = {
      type: 'payment', id: 'op-new', paging_token: '60', transaction_hash: hash,
      from: PAYER, to: WALLET_B, amount: '10.0',
      asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: USDC_ISSUER,
      created_at: '2026-12-23T00:00:00Z', transaction: { memo: memoCode },
    };
    const { result, calls } = await withOutboundMock(({ url, opts }) => {
      if (url.endsWith('/transactions') && opts.method === 'POST') return jsonResponse({ hash });
      if (url.endsWith(`/transactions/${hash}`)) return jsonResponse({ hash, successful: true, ledger: 78 });
      if (url.includes(`/accounts/${WALLET_B}/payments`)) {
        const u = new URL(url);
        if (u.searchParams.get('order') === 'desc') {
          return jsonResponse({ _embedded: { records: [oldRecord] } });
        }
        if (u.searchParams.get('cursor') === '50') {
          return jsonResponse({ _embedded: { records: [newRecord] } });
        }
        throw new Error(`unexpected payments cursor ${u.searchParams.get('cursor')}`);
      }
      throw new Error(`unexpected Horizon call ${url}`);
    }, () => postJson(`/api/pay/${memoCode}/submit?token=${privateToken}`,
      { xdr: signedXdr }, { merchant: false }));
    assert.equal(result.status, 200, JSON.stringify(result.json));
    assert.equal(result.json.invoice.status, 'PAID');
    assert.equal(result.json.invoice.receivedAmount, '10.0');
    assert.equal(serverStore.getCursor(WALLET_B), '60');
    assert.equal(serverStore.getInvoiceByMemo(memoCode).status, 'PAID');
    assert.ok(calls.some((c) => {
      if (!c.url.includes(`/accounts/${WALLET_B}/payments`)) return false;
      const u = new URL(c.url);
      return u.searchParams.get('order') === 'asc' && u.searchParams.get('cursor') === '50';
    }));
  } finally {
    if (previousCursor === undefined) {
      delete serverStore.data.cursors[WALLET_B];
      serverStore.save();
    } else {
      serverStore.setCursor(WALLET_B, previousCursor);
    }
  }
});

test('api freighter: submit rejects a transaction that does not match the invoice without calling Horizon', async () => {
  const created = await postJson('/api/invoices', {
    customer: 'Freighter Mismatch Co', amount: '3.00', asset: 'XLM',
    dueDate: '2027-01-15', receivingWallet: WALLET_B,
  });
  const { memoCode, privateToken } = created.json.invoice;
  const wrongXdr = makeSignedTx({
    invoice: fixtureInvoice({ memoCode: 'SF-WRONG1', receivingWallet: WALLET_B }),
    memo: 'SF-WRONG1',
  });
  const { result, calls } = await withOutboundMock(
    () => { throw new Error('should not call Horizon'); },
    () => postJson(`/api/pay/${memoCode}/submit?token=${privateToken}`, { xdr: wrongXdr }, { merchant: false })
  );
  assert.equal(result.status, 400);
  assert.equal(result.json.code, 'MEMO_MISMATCH');
  assert.equal(calls.length, 0);
});

// ---------------------------------------------------------------------------
// D. pay.html Freighter UI (mock DOM + mock Freighter API)

function payPageHtml() {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'pay.html'), 'utf8');
  const m = /<script>([\s\S]*?)<\/script>/.exec(html);
  assert.ok(m);
  return m[1];
}

async function flush(rounds = 20) {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r));
}

const DEFAULT_TRUSTLINE = {
  checked: true, error: false, ok: true, accountFunded: true, hasTrustline: true,
  assetCode: 'USDC', issuer: USDC_ISSUER, wallet: WALLET_A,
  message: `Receiving wallet has the testnet USDC trustline for issuer ${USDC_ISSUER}.`,
};

function runPayPage({
  freighterApi, fetchHandler, sourceValue = '', intervalHook = null,
  navigator = undefined, trustline = DEFAULT_TRUSTLINE,
}) {
  const elements = new Map();
  function makeEl(id, extra = {}) {
    const el = {
      id, hidden: false, textContent: '', className: '', listeners: {},
      value: '', children: [], attributes: {},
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
    'issuer', 'due', 'status-line', 'source-heading', 'not-found', 'convert-card',
    'quote-error', 'instr-op', 'instr-sendmax', 'instr-dest', 'instr-path',
    'instr-dest-wallet', 'instr-note', 'freighter-card', 'freighter-memo',
    'freighter-pay-btn', 'freighter-status', 'manual-pay-card', 'manual-wallet',
    'manual-amount', 'manual-remaining', 'manual-asset', 'manual-issuer-dt', 'manual-issuer', 'manual-memo',
    'manual-copy-status', 'copy-wallet-btn', 'copy-amount-btn', 'copy-asset-btn',
    'copy-issuer-btn', 'copy-memo-btn', 'sep7-card', 'sep7-uri', 'sep7-qr',
    'sep7-qr-note', 'sep7-open-link', 'copy-sep7-btn', 'sep7-copy-status',
    'trustline-status', 'base-card', 'buyer-amount-box', 'buyer-amount-input',
    'buyer-amount-asset', 'buyer-amount-help', 'buyer-amount-remaining',
    'buyer-amount-projection', 'buyer-amount-error',
  ]) makeEl(id);
  elements.get('buyer-amount-box').hidden = true;
  elements.get('buyer-amount-error').hidden = true;
  elements.get('freighter-card').hidden = true;
  elements.get('freighter-status').hidden = true;
  elements.get('manual-pay-card').hidden = true;
  elements.get('manual-copy-status').hidden = true;
  elements.get('sep7-card').hidden = true;
  elements.get('sep7-qr').hidden = true;
  elements.get('sep7-qr-note').hidden = true;
  elements.get('sep7-copy-status').hidden = true;
  elements.get('trustline-status').hidden = true;
  elements.get('base-card').hidden = true;
  const xlmOption = { disabled: false, textContent: '' };
  makeEl('source-select', {
    value: sourceValue,
    querySelector(selector) { return selector.includes('option[value="XLM"]') ? xlmOption : null; },
  });

  const calls = [];
  const fetchMock = async (url, opts = {}) => {
    const entry = { url: String(url), opts };
    calls.push(entry);
    if (entry.url.includes('/trustline?')) return jsonResponse({ trustline });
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
    window: freighterApi ? { freighterApi } : {},
    ...(navigator ? { navigator } : {}),
    ...(intervalHook || {}),
  });
  vm.runInContext(payPageHtml(), context, { filename: 'pay.html' });
  return { elements, calls, xlmOption };
}

function payInvoiceFixture(patch = {}) {
  return {
    memoCode: 'SF-ABCDEF', customer: 'Pay Page Co', amount: '10.0', asset: USDC,
    dueDate: '2027-01-15', receivingWallet: WALLET_A, status: 'UNPAID',
    receivedAmount: '0.0', usdcIssuer: USDC_ISSUER, ...patch,
  };
}

function makeFreighterMock(overrides = {}) {
  const calls = { sign: [], access: 0, network: 0 };
  const api = {
    isConnected: async () => ({ isConnected: true }),
    requestAccess: async () => { calls.access++; return { address: PAYER }; },
    getNetwork: async () => {
      calls.network++;
      return { network: 'TESTNET', networkPassphrase: Networks.TESTNET };
    },
    signTransaction: async (xdr, opts) => {
      calls.sign.push({ xdr, opts });
      return { signedTxXdr: 'signed-test-xdr', signerAddress: PAYER };
    },
    ...overrides,
  };
  return { api, calls };
}

test('pay page: tolerance-paid invoice shows the shortfall and strict contract status honestly', async () => {
  const inv = payInvoiceFixture({
    status: 'PAID', receivedAmount: '9.99', feeTolerance: '0.01',
    shortfallAmount: '0.01', toleranceApplied: true, contractStatus: 'PARTIAL',
  });
  const run = runPayPage({
    freighterApi: null,
    fetchHandler: async () => jsonResponse(inv),
  });
  await flush();
  const text = run.elements.get('status-line').textContent;
  assert.match(text, /^Status: PAID — received 9\.99 USDC of 10\.0/);
  assert.match(text, /shortfall 0\.01 USDC within 0\.01 fee tolerance/);
  assert.match(text, /on-chain contract status: PARTIAL/);
  assert.equal(run.elements.get('freighter-pay-btn').textContent, 'Paid');
  assert.equal(run.elements.get('freighter-pay-btn').disabled, true);
});

test('pay page: Pay with Varial signs the prepared tx and updates the page to PAID without reload', async () => {
  const freighterMock = makeFreighterMock();
  const prepareBodies = [];
  const submitBodies = [];
  const { elements, calls, xlmOption } = runPayPage({
    freighterApi: freighterMock.api,
    fetchHandler: async ({ url, opts }) => {
      if (url === '/api/pay/SF-ABCDEF?token=priv-token-123') {
        return jsonResponse(payInvoiceFixture());
      }
      if (url.startsWith('/api/pay/SF-ABCDEF/prepare?token=priv-token-123') && opts.method === 'POST') {
        prepareBodies.push(JSON.parse(opts.body));
        return jsonResponse({
          xdr: 'unsigned-test-xdr',
          networkPassphrase: Networks.TESTNET,
          memo: 'SF-ABCDEF',
          op: 'payment',
          source: 'USDC',
        });
      }
      if (url.startsWith('/api/pay/SF-ABCDEF/submit?token=priv-token-123') && opts.method === 'POST') {
        submitBodies.push(JSON.parse(opts.body));
        return jsonResponse({
          txHash: 'abcdef1234567890',
          ledger: 99,
          successful: true,
          invoice: payInvoiceFixture({ status: 'PAID', receivedAmount: '10.0' }),
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    },
  });
  await flush();
  assert.equal(elements.get('invoice-card').hidden, false);
  assert.equal(elements.get('freighter-card').hidden, false);
  assert.equal(elements.get('manual-pay-card').hidden, false);
  assert.equal(elements.get('freighter-memo').textContent, 'SF-ABCDEF');
  assert.equal(xlmOption.disabled, false);

  elements.get('freighter-pay-btn').listeners.click();
  await flush(30);

  assert.deepEqual(prepareBodies, [{ source: 'USDC', publicKey: PAYER, amount: '10.0' }]);
  assert.equal(freighterMock.calls.sign.length, 1);
  assert.equal(freighterMock.calls.sign[0].xdr, 'unsigned-test-xdr');
  assert.equal(freighterMock.calls.sign[0].opts.network, 'TESTNET');
  assert.equal(freighterMock.calls.sign[0].opts.networkPassphrase, Networks.TESTNET);
  assert.deepEqual(submitBodies, [{ xdr: 'signed-test-xdr', amount: '10.0' }]);
  assert.match(elements.get('status-line').textContent, /^Status: PAID — received 10\.0 USDC of 10\.0/);
  assert.equal(elements.get('freighter-pay-btn').disabled, true);
  assert.equal(elements.get('freighter-pay-btn').textContent, 'Paid');
  assert.match(elements.get('freighter-status').textContent, /Payment confirmed on testnet/);
  assert.match(elements.get('freighter-status').textContent, /PAID/);
  assert.ok(calls.some((c) => c.url === '/api/pay/SF-ABCDEF?token=priv-token-123'));
});

test('pay page: source chooser XLM passes source XLM to prepare for path payment', async () => {
  const freighterMock = makeFreighterMock();
  const prepareBodies = [];
  const { elements } = runPayPage({
    freighterApi: freighterMock.api,
    sourceValue: 'XLM',
    fetchHandler: async ({ url, opts }) => {
      if (url === '/api/pay/SF-ABCDEF?token=priv-token-123') return jsonResponse(payInvoiceFixture());
      if (url.startsWith('/api/pay/SF-ABCDEF/prepare')) {
        prepareBodies.push(JSON.parse(opts.body));
        return jsonResponse({
          xdr: 'unsigned-path-xdr', networkPassphrase: Networks.TESTNET,
          memo: 'SF-ABCDEF', op: 'pathPaymentStrictReceive', source: 'XLM',
        });
      }
      if (url.startsWith('/api/pay/SF-ABCDEF/submit')) {
        return jsonResponse({
          txHash: 'path1234567890', ledger: 100, successful: true,
          invoice: payInvoiceFixture({ status: 'PAID', receivedAmount: '10.0' }),
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    },
  });
  await flush();
  elements.get('freighter-pay-btn').listeners.click();
  await flush(30);
  assert.deepEqual(prepareBodies, [{ source: 'XLM', publicKey: PAYER, amount: '10.0' }]);
  assert.equal(elements.get('status-line').textContent.includes('PAID'), true);
});

test('pay page: buyer amount defaults to remaining, projects PARTIAL/PAID/OVERPAID and updates manual + SEP-7', async () => {
  const run = runPayPage({
    freighterApi: makeFreighterMock().api,
    fetchHandler: async ({ url }) => {
      if (url === '/api/pay/SF-ABCDEF?token=priv-token-123') return jsonResponse(payInvoiceFixture());
      throw new Error(`unexpected fetch ${url}`);
    },
  });
  await flush();
  const { elements } = run;
  const input = elements.get('buyer-amount-input');
  assert.equal(elements.get('buyer-amount-box').hidden, false);
  assert.equal(input.value, '10.0');
  assert.match(elements.get('buyer-amount-remaining').textContent, /Remaining balance: 10\.0 USDC/);
  assert.match(elements.get('buyer-amount-projection').textContent, /Projected status: PAID/);
  assert.match(elements.get('buyer-amount-projection').textContent, /Remaining after payment: 0\.0 USDC/);
  assert.equal(elements.get('manual-amount').textContent, '10.0');
  assert.equal(elements.get('manual-remaining').textContent, '10.0 USDC');
  assert.equal(elements.get('buyer-amount-error').hidden, true);
  assert.equal(elements.get('freighter-pay-btn').disabled, false);
  let params = new URLSearchParams(elements.get('sep7-uri').textContent.slice('web+stellar:pay?'.length));
  assert.equal(params.get('amount'), '10.0');

  input.value = '4.0';
  input.listeners.input();
  assert.match(elements.get('buyer-amount-projection').textContent, /Projected status: PARTIAL/);
  assert.match(elements.get('buyer-amount-projection').textContent, /Remaining after payment: 6\.0 USDC/);
  assert.equal(elements.get('manual-amount').textContent, '4.0');
  assert.equal(elements.get('manual-remaining').textContent, '10.0 USDC');
  assert.equal(elements.get('buyer-amount-remaining').textContent, 'Remaining balance: 10.0 USDC.');
  assert.equal(elements.get('freighter-pay-btn').disabled, false);
  params = new URLSearchParams(elements.get('sep7-uri').textContent.slice('web+stellar:pay?'.length));
  assert.equal(params.get('amount'), '4.0');
  assert.equal(elements.get('sep7-open-link').href, elements.get('sep7-uri').textContent);

  input.value = '12.5';
  input.listeners.input();
  assert.match(elements.get('buyer-amount-projection').textContent, /Projected status: OVERPAID/);
  assert.match(elements.get('buyer-amount-projection').textContent, /Remaining after payment: 0\.0 USDC/);
  assert.match(elements.get('buyer-amount-projection').textContent, /over by 2\.5 USDC/);
  assert.equal(elements.get('manual-amount').textContent, '12.5');
  params = new URLSearchParams(elements.get('sep7-uri').textContent.slice('web+stellar:pay?'.length));
  assert.equal(params.get('amount'), '12.5');
  assert.equal(params.get('destination'), WALLET_A);
  assert.equal(params.get('asset_code'), 'USDC');
  assert.equal(params.get('asset_issuer'), USDC_ISSUER);
  assert.equal(params.get('memo'), 'SF-ABCDEF');
});

test('pay page: partial invoice buyer amount defaults to the remaining balance', async () => {
  const inv = payInvoiceFixture({
    amount: '10.3', receivedAmount: '3.1', status: 'PARTIAL', shortfallAmount: '7.2',
  });
  const run = runPayPage({
    freighterApi: null,
    fetchHandler: async ({ url }) => {
      if (url === '/api/pay/SF-ABCDEF?token=priv-token-123') return jsonResponse(inv);
      throw new Error(`unexpected fetch ${url}`);
    },
  });
  await flush();
  const { elements } = run;
  assert.equal(elements.get('buyer-amount-input').value, '7.2');
  assert.equal(elements.get('buyer-amount-remaining').textContent, 'Remaining balance: 7.2 USDC.');
  assert.match(elements.get('buyer-amount-projection').textContent, /Projected status: PAID/);
  assert.match(elements.get('buyer-amount-projection').textContent, /Remaining after payment: 0\.0 USDC/);
  assert.equal(elements.get('manual-amount').textContent, '7.2');
  assert.equal(elements.get('manual-remaining').textContent, '7.2 USDC');
  const params = new URLSearchParams(elements.get('sep7-uri').textContent.slice('web+stellar:pay?'.length));
  assert.equal(params.get('amount'), '7.2');
});

test('pay page: zero, negative, malformed and >7 decimal buyer amounts are blocked before signing', async () => {
  const freighterMock = makeFreighterMock();
  const run = runPayPage({
    freighterApi: freighterMock.api,
    fetchHandler: async ({ url }) => {
      if (url === '/api/pay/SF-ABCDEF?token=priv-token-123') return jsonResponse(payInvoiceFixture());
      throw new Error(`unexpected fetch ${url}`);
    },
  });
  await flush();
  const { elements } = run;
  const input = elements.get('buyer-amount-input');
  for (const [bad, pattern] of [
    ['0', /greater than zero/i],
    ['0.0000000', /greater than zero/i],
    ['-1', /positive amount/i],
    ['abc', /positive amount/i],
    ['1.00000001', /at most 7 decimals/i],
  ]) {
    input.value = bad;
    input.listeners.input();
    assert.equal(elements.get('buyer-amount-error').hidden, false, bad);
    assert.match(elements.get('buyer-amount-error').textContent, pattern, bad);
    assert.match(elements.get('buyer-amount-projection').textContent, /unavailable until the amount above is valid/i, bad);
    assert.equal(elements.get('manual-amount').textContent, '—');
    assert.equal(elements.get('freighter-pay-btn').disabled, true, bad);
    assert.match(elements.get('sep7-uri').textContent, /Enter a valid amount above/i, bad);
    assert.equal(elements.get('sep7-open-link').href, '#', bad);
  }
  input.value = '';
  input.listeners.input();
  assert.match(elements.get('buyer-amount-error').textContent, /greater than zero/i);
  assert.equal(elements.get('freighter-pay-btn').disabled, true);

  input.value = '0';
  input.listeners.input();
  elements.get('freighter-pay-btn').listeners.click();
  await flush(10);
  assert.match(elements.get('freighter-status').textContent, /greater than zero/i);
  assert.equal(freighterMock.calls.access, 0);
  assert.equal(freighterMock.calls.sign.length, 0);
  assert.equal(run.calls.some((c) => c.opts && c.opts.method === 'POST'), false);
});

test('pay page: Varial signs the buyer-edited amount with locked destination, asset, issuer and memo', async () => {
  const freighterMock = makeFreighterMock();
  const prepareBodies = [];
  const submitBodies = [];
  const { elements } = runPayPage({
    freighterApi: freighterMock.api,
    fetchHandler: async ({ url, opts }) => {
      if (url === '/api/pay/SF-ABCDEF?token=priv-token-123') return jsonResponse(payInvoiceFixture());
      if (url.startsWith('/api/pay/SF-ABCDEF/prepare?token=priv-token-123') && opts.method === 'POST') {
        prepareBodies.push(JSON.parse(opts.body));
        return jsonResponse({
          xdr: 'unsigned-partial-xdr',
          networkPassphrase: Networks.TESTNET,
          memo: 'SF-ABCDEF',
          op: 'payment',
          source: 'USDC',
        });
      }
      if (url.startsWith('/api/pay/SF-ABCDEF/submit?token=priv-token-123') && opts.method === 'POST') {
        submitBodies.push(JSON.parse(opts.body));
        return jsonResponse({
          txHash: 'partial1234567890',
          ledger: 101,
          successful: true,
          invoice: payInvoiceFixture({
            status: 'PARTIAL', receivedAmount: '4.0', shortfallAmount: '6.0',
          }),
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    },
  });
  await flush();
  const input = elements.get('buyer-amount-input');
  input.value = '4.0';
  input.listeners.input();
  assert.equal(elements.get('manual-wallet').textContent, WALLET_A);
  assert.equal(elements.get('manual-asset').textContent, 'USDC');
  assert.equal(elements.get('manual-issuer').textContent, USDC_ISSUER);
  assert.equal(elements.get('manual-memo').textContent, 'SF-ABCDEF');
  assert.equal(elements.get('manual-amount').textContent, '4.0');

  elements.get('freighter-pay-btn').listeners.click();
  await flush(30);
  assert.deepEqual(prepareBodies, [{ source: 'USDC', publicKey: PAYER, amount: '4.0' }]);
  assert.deepEqual(submitBodies, [{ xdr: 'signed-test-xdr', amount: '4.0' }]);
  assert.equal(freighterMock.calls.sign.length, 1);
  assert.match(elements.get('status-line').textContent, /^Status: PARTIAL — received 4\.0/);
});

test('pay page: polling refreshes status to PARTIAL then PAID without manual reload', async () => {
  let state = 'UNPAID';
  let intervalFn = null;
  let cleared = false;
  const { elements } = runPayPage({
    freighterApi: makeFreighterMock().api,
    intervalHook: {
      setInterval: (fn) => { intervalFn = fn; return 1; },
      clearInterval: () => { cleared = true; },
    },
    fetchHandler: async ({ url }) => {
      if (url === '/api/pay/SF-ABCDEF?token=priv-token-123') {
        if (state === 'UNPAID') return jsonResponse(payInvoiceFixture());
        if (state === 'PARTIAL') {
          return jsonResponse(payInvoiceFixture({
            status: 'PARTIAL', receivedAmount: '4.0',
          }));
        }
        return jsonResponse(payInvoiceFixture({ status: 'PAID', receivedAmount: '10.0' }));
      }
      throw new Error(`unexpected fetch ${url}`);
    },
  });
  await flush();
  assert.equal(typeof intervalFn, 'function');
  state = 'PARTIAL';
  await intervalFn();
  await flush();
  assert.match(elements.get('status-line').textContent, /^Status: PARTIAL — received 4\.0 USDC of 10\.0/);
  assert.equal(elements.get('freighter-pay-btn').textContent, 'Pay remaining with Varial');
  state = 'PAID';
  await intervalFn();
  await flush();
  assert.match(elements.get('status-line').textContent, /^Status: PAID — received 10\.0 USDC of 10\.0/);
  assert.equal(elements.get('freighter-pay-btn').disabled, true);
  assert.equal(cleared, true);
});

test('pay page: missing wallet, wrong network, rejection, no trustline and low balance show clear messages', async () => {
  async function runClick(props) {
    const run = runPayPage(props);
    await flush();
    run.elements.get('freighter-pay-btn').listeners.click();
    await flush(30);
    return run;
  }
  const baseFetch = () => async ({ url }) => {
    if (url === '/api/pay/SF-ABCDEF?token=priv-token-123') return jsonResponse(payInvoiceFixture());
    throw new Error(`unexpected fetch ${url}`);
  };

  // 1. Missing Varial extension.
  const missing = await runClick({ freighterApi: null, fetchHandler: baseFetch() });
  assert.match(missing.elements.get('freighter-status').textContent, /Varial wallet not found/i);
  assert.equal(missing.calls.some((c) => c.opts.method === 'POST'), false);
  assert.equal(missing.elements.get('manual-pay-card').hidden, false);

  // 2. Wallet on the wrong network.
  const publicNet = makeFreighterMock({
    getNetwork: async () => ({
      network: 'PUBLIC',
      networkPassphrase: 'Public Global Stellar Network ; September 2015',
    }),
  });
  const wrongNet = await runClick({ freighterApi: publicNet.api, fetchHandler: baseFetch() });
  assert.match(wrongNet.elements.get('freighter-status').textContent, /not TESTNET/i);
  assert.equal(wrongNet.calls.some((c) => c.opts.method === 'POST'), false);

  // 3. User rejects the signature in Varial.
  const rejecting = makeFreighterMock({
    signTransaction: async () => ({ error: { message: 'The user rejected this request.' } }),
  });
  const rejected = await runClick({
    freighterApi: rejecting.api,
    fetchHandler: async ({ url, opts }) => {
      if (url === '/api/pay/SF-ABCDEF?token=priv-token-123') return jsonResponse(payInvoiceFixture());
      if (url.startsWith('/api/pay/SF-ABCDEF/prepare')) {
        return jsonResponse({ xdr: 'unsigned-test-xdr', networkPassphrase: Networks.TESTNET, memo: 'SF-ABCDEF' });
      }
      throw new Error(`unexpected fetch ${url} ${opts.method}`);
    },
  });
  assert.match(rejected.elements.get('freighter-status').textContent, /rejected in Varial/i);
  assert.equal(rejected.calls.some((c) => c.url.includes('/submit')), false);

  // 4. No USDC trustline (server prepare error).
  const noTrust = makeFreighterMock();
  const trustErr = await runClick({
    freighterApi: noTrust.api,
    fetchHandler: async ({ url }) => {
      if (url === '/api/pay/SF-ABCDEF?token=priv-token-123') return jsonResponse(payInvoiceFixture());
      if (url.startsWith('/api/pay/SF-ABCDEF/prepare')) {
        return jsonResponse({
          error: `Your wallet has no USDC trustline for issuer ${USDC_ISSUER}. Add the testnet USDC trustline in Varial (formerly Freighter), then try again.`,
          code: 'NO_TRUSTLINE',
        }, 400);
      }
      throw new Error(`unexpected fetch ${url}`);
    },
  });
  assert.match(trustErr.elements.get('freighter-status').textContent, /no USDC trustline/i);
  assert.equal(noTrust.calls.sign.length, 0);

  // 5. Low XLM balance (server prepare error).
  const lowBal = makeFreighterMock();
  const lowErr = await runClick({
    freighterApi: lowBal.api,
    fetchHandler: async ({ url }) => {
      if (url === '/api/pay/SF-ABCDEF?token=priv-token-123') return jsonResponse(payInvoiceFixture());
      if (url.startsWith('/api/pay/SF-ABCDEF/prepare')) {
        return jsonResponse({
          error: 'Low XLM balance: need 10.00001 XLM after the account reserve, but only 2.0 XLM is available. Add testnet XLM and try again.',
          code: 'LOW_BALANCE',
        }, 400);
      }
      throw new Error(`unexpected fetch ${url}`);
    },
  });
  assert.match(lowErr.elements.get('freighter-status').textContent, /Low XLM balance/i);
  assert.equal(lowBal.calls.sign.length, 0);
});

test('pay page: mobile shows manual payment panel, copyable exact fields and no extension-required message', async () => {
  const copied = [];
  const mobileNavigator = {
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
    maxTouchPoints: 5,
    clipboard: { writeText: async (value) => { copied.push(value); } },
  };
  const run = runPayPage({
    freighterApi: { isConnected: async () => ({ isConnected: false }) },
    navigator: mobileNavigator,
    fetchHandler: async ({ url }) => {
      if (url === '/api/pay/SF-ABCDEF?token=priv-token-123') return jsonResponse(payInvoiceFixture());
      throw new Error(`unexpected fetch ${url}`);
    },
  });
  await flush();
  const { elements } = run;
  assert.equal(elements.get('manual-pay-card').hidden, false);
  assert.equal(elements.get('freighter-card').hidden, true);
  assert.equal(elements.get('manual-wallet').textContent, WALLET_A);
  assert.equal(elements.get('manual-amount').textContent, '10.0');
  assert.equal(elements.get('manual-asset').textContent, 'USDC');
  assert.equal(elements.get('manual-issuer').textContent, USDC_ISSUER);
  assert.equal(elements.get('manual-issuer-dt').hidden, false);
  assert.equal(elements.get('manual-issuer').hidden, false);
  assert.equal(elements.get('manual-memo').textContent, 'SF-ABCDEF');
  assert.equal(elements.get('trustline-status').hidden, false);
  assert.match(elements.get('trustline-status').textContent, /USDC trustline on receiving wallet: OK/);
  assert.ok(elements.get('trustline-status').textContent.includes(USDC_ISSUER));

  const html = fs.readFileSync(path.join(ROOT, 'public', 'pay.html'), 'utf8');
  assert.match(html, /id="manual-pay-card"/);
  assert.match(html, /Pay manually from phone wallet/i);
  assert.match(html, /Manual copy-and-paste is the main phone method/i);
  assert.match(html, /On laptop Chrome, the\s+<strong>Varial \(formerly Freighter\)<\/strong> browser extension can connect and sign\s+inside SettleFlow/i);
  assert.match(html, /On a phone, the Varial app does not connect like MetaMask yet/i);
  assert.match(html, /copy the wallet, amount, asset and memo into your wallet app/i);
  assert.match(html, /The memo is required\. If you can't find where to enter it, don't send yet; ask the merchant\./i);
  assert.match(html, /if a payment was already sent without the memo, the merchant can resolve it in the dashboard/i);
  assert.match(html, /Memo: None/);
  assert.match(html, /MetaMask&rsquo;s mobile browser/);
  assert.match(html, /Missing or wrong memo payments go to Unmatched/);
  assert.ok(!/payment can still be sent/i.test(html), 'must not say the payment can still be sent without memo');
  assert.ok(!/reliable phone/i.test(html), 'manual payment must be called the main phone method, not reliable');
  assert.match(html, /Asset issuer \(testnet\) <button type="button" class="copy-btn" id="copy-issuer-btn">Copy<\/button>/);

  for (const [btnId, expected] of [
    ['copy-wallet-btn', WALLET_A],
    ['copy-amount-btn', '10.0'],
    ['copy-asset-btn', 'USDC'],
    ['copy-issuer-btn', USDC_ISSUER],
    ['copy-memo-btn', 'SF-ABCDEF'],
  ]) {
    await elements.get(btnId).listeners.click();
    assert.equal(copied[copied.length - 1], expected, btnId);
  }
  assert.equal(copied.length, 5);
  await flush();
  assert.match(elements.get('manual-copy-status').textContent, /^Copied /);
  assert.equal(elements.get('manual-copy-status').className, 'msg ok');

  await elements.get('freighter-pay-btn').listeners.click();
  await flush();
  const message = elements.get('freighter-status').textContent;
  assert.match(message, /On a phone, the Varial app does not connect like MetaMask yet/i);
  assert.match(message, /main phone method/i);
  assert.match(message, /The memo is required/i);
  assert.match(message, /ask the merchant/i);
  assert.match(message, /MetaMask.*mobile browser/i);
  assert.match(message, /Missing or wrong memo payments go to Unmatched/i);
  assert.doesNotMatch(message, /installed but not available/i);
  assert.equal(run.calls.some((c) => c.opts && c.opts.method === 'POST'), false);
});

test('pay page: SEP-7 USDC URI prefills destination, amount, asset, memo and testnet passphrase; copy link works', async () => {
  const copied = [];
  const navigatorMock = {
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
    clipboard: { writeText: async (value) => { copied.push(value); } },
  };
  const run = runPayPage({
    freighterApi: makeFreighterMock().api,
    navigator: navigatorMock,
    fetchHandler: async ({ url }) => {
      if (url === '/api/pay/SF-ABCDEF?token=priv-token-123') return jsonResponse(payInvoiceFixture());
      throw new Error(`unexpected fetch ${url}`);
    },
  });
  await flush();
  const { elements } = run;
  const uri = elements.get('sep7-uri').textContent;
  assert.ok(uri.startsWith('web+stellar:pay?'));
  assert.ok(uri.includes('network_passphrase=Test%20SDF%20Network%20%3B%20September%202015'));
  const params = new URLSearchParams(uri.slice('web+stellar:pay?'.length));
  assert.equal(params.get('destination'), WALLET_A);
  assert.equal(params.get('amount'), '10.0');
  assert.equal(params.get('asset_code'), 'USDC');
  assert.equal(params.get('asset_issuer'), USDC_ISSUER);
  assert.equal(params.get('memo'), 'SF-ABCDEF');
  assert.equal(params.get('memo_type'), 'MEMO_TEXT');
  assert.equal(params.get('network_passphrase'), Networks.TESTNET);
  assert.equal(elements.get('sep7-open-link').href, uri);
  assert.equal(elements.get('sep7-card').hidden, false);
  assert.equal(elements.get('manual-pay-card').hidden, false);
  assert.equal(elements.get('freighter-card').hidden, false);

  await elements.get('copy-sep7-btn').listeners.click();
  assert.equal(copied.length, 1);
  assert.equal(copied[0], uri);
  assert.match(elements.get('sep7-copy-status').textContent, /^Copied SEP-7 payment link/);
  assert.equal(elements.get('sep7-copy-status').className, 'msg ok');

  const html = fs.readFileSync(path.join(ROOT, 'public', 'pay.html'), 'utf8');
  assert.match(html, /id="sep7-card"/);
  assert.match(html, /Try open in Stellar wallet app/i);
  assert.match(html, /secondary\/fallback option to the manual payment above/i);
  assert.match(html, /Copy SEP-7 link/);
  assert.match(html, /If the wallet app opens with details prefilled, review amount\/address\/memo before signing/i);
  assert.match(html, /opens blank\/black or does not load, return to this page and use the manual payment above/i);
});

test('pay page: SEP-7 XLM partial URI uses remaining amount, omits asset params and encodes memo safely', async () => {
  const inv = payInvoiceFixture({
    asset: { code: 'XLM' },
    amount: '10.3',
    receivedAmount: '3.1',
    status: 'PARTIAL',
    memoCode: 'SF-AB CD&X=1',
  });
  const run = runPayPage({
    freighterApi: null,
    fetchHandler: async ({ url }) => {
      if (url === '/api/pay/SF-ABCDEF?token=priv-token-123') return jsonResponse(inv);
      throw new Error(`unexpected fetch ${url}`);
    },
  });
  await flush();
  const uri = run.elements.get('sep7-uri').textContent;
  assert.equal(run.elements.get('manual-amount').textContent, '7.2');
  assert.equal(run.elements.get('manual-issuer-dt').hidden, true);
  assert.equal(run.elements.get('manual-issuer').hidden, true);
  assert.ok(uri.includes('memo=SF-AB%20CD%26X%3D1'));
  assert.ok(!uri.includes('asset_code='));
  assert.ok(!uri.includes('asset_issuer='));
  const params = new URLSearchParams(uri.slice('web+stellar:pay?'.length));
  assert.equal(params.get('destination'), WALLET_A);
  assert.equal(params.get('amount'), '7.2');
  assert.equal(params.get('asset_code'), null);
  assert.equal(params.get('asset_issuer'), null);
  assert.equal(params.get('memo'), 'SF-AB CD&X=1');
  assert.equal(params.get('memo_type'), 'MEMO_TEXT');
  assert.equal(params.get('network_passphrase'), Networks.TESTNET);
});

function serializeNode(node) {
  const attrs = Object.entries(node.attributes)
    .map(([k, v]) => ` ${k}="${String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"`)
    .join('');
  if (!node.children.length) return `<${node.tagName}${attrs}/>`;
  return `<${node.tagName}${attrs}>${node.children.map(serializeNode).join('')}</${node.tagName}>`;
}

function qrSvgFromElement(el) {
  return el.children.length ? serializeNode(el.children[0]) : '';
}

function parseQrSvgModules(svg) {
  const pathMatch = /<path d="([^"]+)"/.exec(svg);
  assert.ok(pathMatch, 'QR SVG must contain a path');
  const modules = Array.from({ length: 65 }, () => new Array(65).fill(false));
  const runRe = /M(\d+) (\d+)h(\d+)v1h-\d+z/g;
  let match;
  let count = 0;
  while ((match = runRe.exec(pathMatch[1])) !== null) {
    const sx = Number(match[1]);
    const sy = Number(match[2]);
    const run = Number(match[3]);
    assert.ok(sx >= 4 && sy >= 4 && sx + run <= 69 && sy < 69, 'QR dark modules must stay inside the 4-module quiet zone');
    const x = sx - 4;
    const y = sy - 4;
    for (let i = 0; i < run; i++) modules[y][x + i] = true;
    count++;
  }
  assert.ok(count > 0, 'QR path must contain dark modules');
  return modules;
}

function assertQrFinder(modules, ox, oy) {
  const pattern = [
    '1111111',
    '1000001',
    '1011101',
    '1011101',
    '1011101',
    '1000001',
    '1111111',
  ];
  for (let dy = 0; dy < 7; dy++) {
    for (let dx = 0; dx < 7; dx++) {
      assert.equal(modules[oy + dy][ox + dx], pattern[dy][dx] === '1', `finder mismatch at ${ox + dx},${oy + dy}`);
    }
  }
}

test('pay page: SEP-7 QR renders inline SVG with quiet zone, finders and no external resource', async () => {
  const makeRun = () => runPayPage({
    freighterApi: makeFreighterMock().api,
    fetchHandler: async ({ url }) => {
      if (url === '/api/pay/SF-ABCDEF?token=priv-token-123') return jsonResponse(payInvoiceFixture());
      throw new Error(`unexpected fetch ${url}`);
    },
  });
  const run = makeRun();
  await flush();
  const qr = run.elements.get('sep7-qr');
  assert.equal(qr.hidden, false);
  const svg = qrSvgFromElement(qr);
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 73 73" width="220" height="220" role="img" aria-label="QR code for SEP-7 payment link"/);
  assert.ok(!svg.includes('<img'));
  assert.ok(!svg.includes('src='));
  assert.ok(!svg.includes('href='));
  assert.ok(!svg.includes('<script'));
  const modules = parseQrSvgModules(svg);
  assertQrFinder(modules, 0, 0);
  assertQrFinder(modules, 58, 0);
  assertQrFinder(modules, 0, 58);
  assert.equal(modules[57][8], true, 'dark module must be set');
  assert.equal(run.elements.get('sep7-qr-note').hidden, true);

  const run2 = makeRun();
  await flush();
  assert.equal(qrSvgFromElement(run2.elements.get('sep7-qr')), svg, 'QR must be deterministic for the same URI');
});

test('pay page: SEP-7 QR changes with URI and hides with a clear fallback when URI exceeds capacity', async () => {
  const usdcRun = runPayPage({
    freighterApi: makeFreighterMock().api,
    fetchHandler: async ({ url }) => {
      if (url === '/api/pay/SF-ABCDEF?token=priv-token-123') return jsonResponse(payInvoiceFixture());
      throw new Error(`unexpected fetch ${url}`);
    },
  });
  await flush();
  const usdcSvg = qrSvgFromElement(usdcRun.elements.get('sep7-qr'));

  const xlmRun = runPayPage({
    freighterApi: null,
    fetchHandler: async ({ url }) => {
      if (url === '/api/pay/SF-ABCDEF?token=priv-token-123') {
        return jsonResponse(payInvoiceFixture({
          asset: { code: 'XLM' }, amount: '10.3', receivedAmount: '3.1', status: 'PARTIAL',
        }));
      }
      throw new Error(`unexpected fetch ${url}`);
    },
  });
  await flush();
  assert.equal(xlmRun.elements.get('sep7-qr').hidden, false);
  const xlmSvg = qrSvgFromElement(xlmRun.elements.get('sep7-qr'));
  assert.notEqual(xlmSvg, usdcSvg);
  const xlmModules = parseQrSvgModules(xlmSvg);
  assertQrFinder(xlmModules, 0, 0);
  assert.equal(xlmRun.elements.get('sep7-qr-note').hidden, true);

  const longMemo = `SF-${'A'.repeat(400)}`;
  const longRun = runPayPage({
    freighterApi: null,
    fetchHandler: async ({ url }) => {
      if (url === '/api/pay/SF-ABCDEF?token=priv-token-123') {
        return jsonResponse(payInvoiceFixture({ memoCode: longMemo }));
      }
      throw new Error(`unexpected fetch ${url}`);
    },
  });
  await flush();
  assert.equal(longRun.elements.get('sep7-card').hidden, false);
  assert.equal(longRun.elements.get('sep7-qr').hidden, true);
  assert.equal(qrSvgFromElement(longRun.elements.get('sep7-qr')), '');
  assert.equal(longRun.elements.get('sep7-qr-note').hidden, false);
  assert.match(longRun.elements.get('sep7-qr-note').textContent, /too long to render as a QR code/i);
  assert.match(longRun.elements.get('sep7-qr-note').textContent, /Open button or copy the link/i);
  assert.ok(longRun.elements.get('sep7-open-link').href.startsWith('web+stellar:pay?'));
  assert.equal(longRun.elements.get('sep7-open-link').href, longRun.elements.get('sep7-uri').textContent);
});
