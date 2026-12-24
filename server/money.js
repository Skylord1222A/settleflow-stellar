'use strict';
// Decimal helpers. Amounts are handled as strings with up to 7 decimals
// (Stellar stroops) and internally as BigInt stroops to stay deterministic.
// No floats anywhere in the money path.

const SCALE = 7n; // Stellar uses 7 decimal places (stroops)
const SCALE_POW = 10n ** SCALE;

// Parse a human decimal string ("12.5", "0.0000001") to BigInt stroops.
// Throws on malformed input. Accepts optional leading "+".
function toStroops(input) {
  if (typeof input !== 'string' && typeof input !== 'number') {
    throw new Error(`amount must be a string or number, got ${typeof input}`);
  }
  let s = String(input).trim();
  if (s.startsWith('+')) s = s.slice(1);
  if (!/^\d+(\.\d*)?$/.test(s)) {
    throw new Error(`invalid amount: ${JSON.stringify(String(input))}`);
  }
  const [whole, frac = ''] = s.split('.');
  if (frac.length > Number(SCALE)) {
    throw new Error(`amount has more than 7 decimals: ${s}`);
  }
  const fracPadded = (frac + '0'.repeat(Number(SCALE))).slice(0, Number(SCALE));
  return BigInt(whole) * SCALE_POW + BigInt(fracPadded || '0');
}

// Format BigInt stroops as a plain decimal string, trimming trailing zeros
// but always keeping at least one decimal place ("12.5", "7.0").
function fromStroops(stroops) {
  if (typeof stroops !== 'bigint') throw new Error('fromStroops expects BigInt');
  const neg = stroops < 0n;
  const abs = neg ? -stroops : stroops;
  const whole = abs / SCALE_POW;
  const frac = (abs % SCALE_POW).toString().padStart(Number(SCALE), '0').replace(/0+$/, '') || '0';
  return `${neg ? '-' : ''}${whole}.${frac}`;
}

// Parse a buyer-entered payment amount: strict positive decimal with at most
// 7 decimals (no sign, exponent, zero, negative or extra precision).
function parsePositiveAmount(input) {
  if (typeof input !== 'string' && typeof input !== 'number') {
    throw new Error('amount must be a positive decimal string with at most 7 decimals');
  }
  const s = String(input).trim();
  if (!/^\d+(\.\d{1,7})?$/.test(s)) {
    throw new Error('amount must be a positive decimal with at most 7 decimals');
  }
  const stroops = toStroops(s);
  if (stroops <= 0n) throw new Error('amount must be greater than zero');
  return { stroops, amount: fromStroops(stroops) };
}

// Compare two decimal strings numerically: -1, 0, 1
function compareAmounts(a, b) {
  const x = toStroops(a);
  const y = toStroops(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

module.exports = { toStroops, fromStroops, parsePositiveAmount, compareAmounts, SCALE, SCALE_POW };
