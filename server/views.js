'use strict';
// API response projections shared by route modules.

const { manualResolutionsForInvoice, resolutionView } = require('./resolutions');

function createViews({ attestation, config, store = null }) {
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
      feeTolerance: invoice.feeTolerance ?? '0.0',
      shortfallAmount: invoice.shortfallAmount ?? '0.0',
      toleranceApplied: Boolean(invoice.toleranceApplied),
      contractStatus: invoice.contractStatus || invoice.status,
      usdcIssuer: invoice.asset.issuer || config.USDC_ISSUER,
      verifyUrl,
    };
  }

  function invoiceView(invoice) {
    const view = {
      ...invoice,
      feeTolerance: invoice.feeTolerance ?? '0.0',
      contractStatus: invoice.contractStatus || invoice.status,
      toleranceApplied: Boolean(invoice.toleranceApplied),
      ...attestation.viewFor(invoice),
    };
    if (store) {
      const manual = manualResolutionsForInvoice(store, invoice).map((r) => resolutionView(r, {
        contractId: config.SETTLEMENT_CONTRACT_ID,
      }));
      if (manual.length > 0) {
        view.resolvedManually = true;
        view.resolutionLabel = 'resolved manually';
        view.manualResolutions = manual;
      } else {
        delete view.manualResolutions;
        delete view.resolvedManually;
        delete view.resolutionLabel;
      }
    }
    return view;
  }

  return { buyerPayView, invoiceView };
}

module.exports = { createViews };
