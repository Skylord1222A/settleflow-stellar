'use strict';
// Copy the built wasm out of target/ into the contract directory so it can
// be committed (it is the exact artifact that was deployed) and used by the
// offline tests without a Rust toolchain.

const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..', 'contracts', 'settlement-registry', 'target', 'wasm32-unknown-unknown', 'release', 'settlement_registry.wasm');
const DST = path.join(__dirname, '..', 'contracts', 'settlement-registry', 'settlement_registry.wasm');

if (!fs.existsSync(SRC)) {
  console.error(`built wasm not found: ${SRC}`);
  process.exit(1);
}
fs.copyFileSync(SRC, DST);
console.log(`copied ${path.relative(process.cwd(), SRC)} -> ${path.relative(process.cwd(), DST)} (${fs.statSync(DST).size} bytes)`);
