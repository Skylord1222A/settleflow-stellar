'use strict';
// Buyer payment routes: private pay view, Varial (formerly Freighter)
// prepare/submit, and Base Sepolia CCTP V2 prepare/process.

const { scanWallets, ensureWalletBaseline, checkUsdcTrustline } = require('../horizon');
const { preparePayment, submitSignedPayment } = require('../freighter');
const { tokensMatch } = require('../intent');
const { normalizeBurnTxHash, getCrosschainProgress } = require('../crosschain');
const { prepareBasePayment, processBasePayment } = require('../base-pay');
const {
  decodeSegment, isPlainObject, readBody, RELAYER_NOT_CONFIGURED_MESSAGE,
} = require('./shared');

async function handle(req, res, url, parts, ctx) {
  const { store, config, attestation, views, sendJson, processCrosschainBurnOnce } = ctx;

  // Buyer payment page data. PRIVATE INVOICE LINK: without the invoice's
  // private token only memo + status are exposed; with the token the buyer
  // gets the full (still limited) view. Intentionally no payments/id ever.
  if (req.method === 'GET' && parts[0] === 'api' && parts[1] === 'pay' && parts[2] && parts.length === 3) {
    const invoice = store.getInvoiceByMemo(decodeSegment(parts[2]));
    if (!invoice) {
      await sendJson(res, 404, { error: 'invoice not found' });
      return true;
    }
    const token = url.searchParams.get('token') || '';
    if (!invoice.privateToken || !tokensMatch(token, invoice.privateToken)) {
      await sendJson(res, 200, {
        memoCode: invoice.memoCode,
        status: invoice.status,
        private: true,
        note: 'private invoice: amount, customer and wallet are hidden - open the private payment link (with token) the merchant sent you',
      });
      return true;
    }
    await sendJson(res, 200, views.buyerPayView(invoice));
    return true;
  }

  // Read-only USDC trustline preflight for a USDC invoice's receiving wallet.
  // Private-token gated because it exposes the receiving wallet/issuer status.
  if (req.method === 'GET' && parts[0] === 'api' && parts[1] === 'pay'
    && parts[2] && parts[3] === 'trustline' && parts.length === 4) {
    const invoice = store.getInvoiceByMemo(decodeSegment(parts[2]));
    if (!invoice) {
      await sendJson(res, 404, { error: 'invoice not found' });
      return true;
    }
    if (!invoice.privateToken) {
      await sendJson(res, 403, { error: 'invoice has no private token (legacy or seeded invoice) - create a new invoice to get one' });
      return true;
    }
    const token = url.searchParams.get('token') || '';
    if (!tokensMatch(token, invoice.privateToken)) {
      await sendJson(res, 403, { error: 'invalid or missing private token' });
      return true;
    }
    if (!invoice.asset || invoice.asset.code !== 'USDC') {
      await sendJson(res, 400, {
        error: 'USDC trustline checks are only for USDC invoices',
        code: 'UNSUPPORTED_ASSET',
      });
      return true;
    }
    const trustline = await checkUsdcTrustline({
      horizonUrl: config.HORIZON_URL,
      wallet: invoice.receivingWallet,
      issuer: invoice.asset.issuer || config.USDC_ISSUER,
    });
    if (trustline.error) {
      await sendJson(res, 502, {
        error: trustline.message, code: 'HORIZON_ERROR', trustline,
      });
      return true;
    }
    await sendJson(res, 200, { trustline });
    return true;
  }

  // Varial (formerly Freighter) pay button: build an unsigned testnet
  // transaction for this invoice (exact memo included) after checking the
  // payer's account funds. Both POST routes require the invoice's private token.
  if (req.method === 'POST' && parts[0] === 'api' && parts[1] === 'pay'
    && parts[2] && (parts[3] === 'prepare' || parts[3] === 'submit') && parts.length === 4) {
    const invoice = store.getInvoiceByMemo(decodeSegment(parts[2]));
    if (!invoice) {
      await sendJson(res, 404, { error: 'invoice not found' });
      return true;
    }
    if (!invoice.privateToken) {
      await sendJson(res, 403, { error: 'invoice has no private token (legacy or seeded invoice) - create a new invoice to get one' });
      return true;
    }
    const token = url.searchParams.get('token') || '';
    if (!tokensMatch(token, invoice.privateToken)) {
      await sendJson(res, 403, { error: 'invalid or missing private token' });
      return true;
    }
    const body = await readBody(req);
    if (!isPlainObject(body)) {
      await sendJson(res, 400, { error: 'request body must be a JSON object', details: ['request body must be a JSON object'] });
      return true;
    }

    if (parts[3] === 'prepare') {
      const source = typeof body.source === 'string' ? body.source : invoice.asset.code;
      const publicKey = typeof body.publicKey === 'string' ? body.publicKey.trim() : '';
      try {
        const prepared = await preparePayment({
          invoice,
          source,
          publicKey,
          horizonUrl: config.HORIZON_URL,
          amount: body.amount,
        });
        await sendJson(res, 200, prepared);
      } catch (err) {
        await sendJson(res, err.statusCode || 500, { error: err.message, code: err.code });
      }
      return true;
    }

    try {
      const result = await submitSignedPayment({
        invoice,
        xdr: body.xdr,
        amount: body.amount,
        horizonUrl: config.HORIZON_URL,
        beforeSubmit: () => ensureWalletBaseline(store, {
          horizonUrl: config.HORIZON_URL,
          wallet: invoice.receivingWallet,
        }),
      });
      await scanWallets(store, {
        horizonUrl: config.HORIZON_URL,
        wallets: [invoice.receivingWallet],
        logger: null,
        attestation,
      });
      const updated = store.getInvoiceByMemo(invoice.memoCode) || invoice;
      await sendJson(res, 200, { ...result, invoice: views.buyerPayView(updated) });
    } catch (err) {
      await sendJson(res, err.statusCode || 502, {
        error: err.message,
        code: err.code,
        ...(err.txHash ? { txHash: err.txHash } : {}),
      });
    }
    return true;
  }

  // Read-only live progress for one Base burn: bridging/attestation → waiting
  // for Stellar mint → confirmed. Private-token gated like the pay actions.
  if (req.method === 'GET' && parts[0] === 'api' && parts[1] === 'pay'
    && parts[2] && parts[3] === 'base' && parts[4] === 'status' && parts.length === 5) {
    const invoice = store.getInvoiceByMemo(decodeSegment(parts[2]));
    if (!invoice) {
      await sendJson(res, 404, { error: 'invoice not found' });
      return true;
    }
    if (!invoice.privateToken) {
      await sendJson(res, 403, { error: 'invoice has no private token (legacy or seeded invoice) - create a new invoice to get one' });
      return true;
    }
    const token = url.searchParams.get('token') || '';
    if (!tokensMatch(token, invoice.privateToken)) {
      await sendJson(res, 403, { error: 'invalid or missing private token' });
      return true;
    }
    if (!invoice.asset || invoice.asset.code !== 'USDC') {
      await sendJson(res, 400, {
        error: 'Base Sepolia USDC payments are only supported for USDC invoices',
        code: 'UNSUPPORTED_ASSET',
      });
      return true;
    }
    const burnTxHash = normalizeBurnTxHash(url.searchParams.get('burnTxHash'));
    if (!burnTxHash) {
      await sendJson(res, 400, { error: 'burnTxHash must be a 32-byte 0x-prefixed transaction hash' });
      return true;
    }
    try {
      const progress = getCrosschainProgress(store, {
        burnTxHash,
        invoice: store.getInvoiceByMemo(invoice.memoCode) || invoice,
      });
      await sendJson(res, 200, progress);
    } catch (err) {
      await sendJson(res, err.statusCode || 500, { error: err.message });
    }
    return true;
  }

  // Phase 4: pay a USDC invoice from a Base Sepolia browser wallet through
  // CCTP V2. Both routes require the invoice's private token. `prepare`
  // returns the fee-grossed burn plan + wallet calldata; `process` is
  // idempotent by Base burn hash and resumes an interrupted payment.
  if (req.method === 'POST' && parts[0] === 'api' && parts[1] === 'pay'
    && parts[2] && parts[3] === 'base'
    && (parts[4] === 'prepare' || parts[4] === 'process') && parts.length === 5) {
    const invoice = store.getInvoiceByMemo(decodeSegment(parts[2]));
    if (!invoice) {
      await sendJson(res, 404, { error: 'invoice not found' });
      return true;
    }
    if (!invoice.privateToken) {
      await sendJson(res, 403, { error: 'invoice has no private token (legacy or seeded invoice) - create a new invoice to get one' });
      return true;
    }
    const token = url.searchParams.get('token') || '';
    if (!tokensMatch(token, invoice.privateToken)) {
      await sendJson(res, 403, { error: 'invalid or missing private token' });
      return true;
    }
    const body = await readBody(req);
    if (!isPlainObject(body)) {
      await sendJson(res, 400, { error: 'request body must be a JSON object', details: ['request body must be a JSON object'] });
      return true;
    }

    if (parts[4] === 'prepare') {
      let trustline = null;
      if (invoice.asset && invoice.asset.code === 'USDC') {
        trustline = await checkUsdcTrustline({
          horizonUrl: config.HORIZON_URL,
          wallet: invoice.receivingWallet,
          issuer: invoice.asset.issuer || config.USDC_ISSUER,
        });
        if (trustline.error) {
          await sendJson(res, 502, {
            error: trustline.message, code: 'HORIZON_ERROR', trustline,
          });
          return true;
        }
        if (!trustline.hasTrustline) {
          await sendJson(res, 400, {
            error: trustline.message, code: 'NO_TRUSTLINE', trustline,
          });
          return true;
        }
      }
      try {
        const plan = await prepareBasePayment({
          invoice,
          amount: body.amount,
          irisUrl: config.CROSSCHAIN_IRIS_URL,
          forwarderContractId: config.CCTP_FORWARDER_CONTRACT_ID,
        });
        await sendJson(res, 200, trustline ? { ...plan, trustline } : plan);
      } catch (err) {
        await sendJson(res, err.statusCode || 500, { error: err.message, code: err.code });
      }
      return true;
    }

    const burnTxHash = normalizeBurnTxHash(body.burnTxHash);
    if (!burnTxHash) {
      await sendJson(res, 400, { error: 'burnTxHash must be a 32-byte 0x-prefixed transaction hash' });
      return true;
    }
    if (!config.CROSSCHAIN_RELAYER_SECRET) {
      await sendJson(res, 503, {
        error: RELAYER_NOT_CONFIGURED_MESSAGE,
        code: 'RELAYER_NOT_CONFIGURED',
      });
      return true;
    }
    if (invoice.asset && invoice.asset.code === 'USDC') {
      const trustline = await checkUsdcTrustline({
        horizonUrl: config.HORIZON_URL,
        wallet: invoice.receivingWallet,
        issuer: invoice.asset.issuer || config.USDC_ISSUER,
      });
      if (trustline.error) {
        await sendJson(res, 502, {
          error: trustline.message, code: 'HORIZON_ERROR', trustline,
        });
        return true;
      }
      if (!trustline.hasTrustline) {
        await sendJson(res, 400, {
          error: `${trustline.message} Your Base burn ${burnTxHash.slice(0, 12)}… is saved — do not pay again. `
            + 'Add the exact USDC trustline to the receiving wallet, then click "Resume interrupted payment".',
          code: 'NO_TRUSTLINE',
          trustline,
        });
        return true;
      }
    }
    try {
      const result = await processCrosschainBurnOnce(`invoice:${invoice.memoCode}`, store, {
        invoice,
        burnTxHash: body.burnTxHash,
        irisUrl: config.CROSSCHAIN_IRIS_URL,
        forwarderContractId: config.CCTP_FORWARDER_CONTRACT_ID,
        usdcIssuer: config.USDC_ISSUER,
        rpcUrl: config.SOROBAN_RPC_URL,
        relayerSecret: config.CROSSCHAIN_RELAYER_SECRET,
      }, processBasePayment);
      let updated = store.getInvoiceByMemo(invoice.memoCode) || invoice;
      if (result.status !== 'UNMATCHED') {
        try {
          await attestation.syncInvoice(updated);
          updated = store.getInvoiceByMemo(invoice.memoCode) || updated;
        } catch (err) {
          console.error(`[attest] crosschain ${invoice.memoCode}: ${err.message}`);
        }
      }
      await sendJson(res, result.duplicate ? 200 : 201, {
        ...result,
        invoice: views.buyerPayView(updated),
      });
    } catch (err) {
      await sendJson(res, err.statusCode || 502, { error: err.message, code: err.code });
    }
    return true;
  }

  return false;
}

module.exports = { handle };
