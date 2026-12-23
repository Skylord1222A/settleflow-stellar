'use strict';
// API response projections shared by route modules.

function createViews({ attestation, config }) {
  function buyerPayView(invoice) {
    const { verifyUrl } = attestation.viewFor(invoice);
    return {
      memoCode: invoice.memoCode,
      customer: invoice.customer,
      amount: invoice.amount,
      asset: invoice.asset,
      dueDate: invoice.dueDate,
      receivingWallet: invoice.receivingWallet,
      status: invoice.status,
      receivedAmount: invoice.receivedAmount,
      usdcIssuer: invoice.asset.issuer || config.USDC_ISSUER,
      verifyUrl,
    };
  }

  function invoiceView(invoice) {
    return { ...invoice, ...attestation.viewFor(invoice) };
  }

  return { buyerPayView, invoiceView };
}

module.exports = { createViews };
