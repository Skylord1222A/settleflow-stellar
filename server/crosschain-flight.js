'use strict';
// Serializes CCTP burn processing per scope so a retried/resumed request
// cannot invoke mint_and_forward a second time while the first is in flight.

const { processCrosschainBurn, normalizeBurnTxHash } = require('./crosschain');

function createCrosschainRunner(defaultRunner = processCrosschainBurn) {
  const inFlight = new Map();

  return function processOnce(scope, storeArg, opts, runner = defaultRunner) {
    const txId = normalizeBurnTxHash(opts.burnTxHash) || String(opts.burnTxHash);
    const key = `${scope}:${txId}`;
    if (inFlight.has(key)) return inFlight.get(key);
    const pending = Promise.resolve()
      .then(() => runner(storeArg, opts))
      .finally(() => inFlight.delete(key));
    inFlight.set(key, pending);
    return pending;
  };
}

module.exports = { createCrosschainRunner };
