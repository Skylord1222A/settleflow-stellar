'use strict';
// Offline tests for Phase 6: CI workflow, route-module split, README cleanup.
// No network.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const SECRET_RE = /\bS[A-Z2-7]{55}\b/;
const HASH_RE = /\b[0-9a-f]{64}\b/g;

test('branding: visible name is SettleFlow, without the old Intelligence suffix', () => {
  for (const file of [
    'README.md', 'package.json', 'render.yaml', 'public/index.html',
    'public/pricing.html', 'server/index.js', 'server/report.js',
  ]) {
    const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
    assert.ok(!text.includes('Intelligence'), `${file} still shows old visible name`);
  }
});

test('ci: GitHub Actions runs npm test and cargo test without secrets', () => {
  const workflowPath = path.join(ROOT, '.github', 'workflows', 'ci.yml');
  const yaml = fs.readFileSync(workflowPath, 'utf8');
  assert.match(yaml, /^on:\s*$/m);
  assert.match(yaml, /^\s*push:\s*$/m);
  assert.match(yaml, /^\s*pull_request:\s*$/m);
  assert.match(yaml, /permissions:\s*\n\s*contents:\s*read/);
  assert.match(yaml, /uses:\s*actions\/checkout@v4/);
  assert.match(yaml, /uses:\s*actions\/setup-node@v4/);
  assert.match(yaml, /node-version:\s*'24'/);
  assert.match(yaml, /run:\s*npm ci/);
  assert.match(yaml, /run:\s*npm test/);
  assert.match(yaml, /uses:\s*dtolnay\/rust-toolchain@stable/);
  assert.match(yaml, /run:\s*cargo test --manifest-path contracts\/settlement-registry\/Cargo\.toml/);
  assert.ok(!SECRET_RE.test(yaml), 'workflow must not contain secret keys');
  assert.ok(!/_SECRET|DATABASE_URL|MERCHANT_TOKENS/.test(yaml), 'workflow must not reference secret env vars');
});

test('routes: server/index.js delegates to route modules', () => {
  const index = fs.readFileSync(path.join(ROOT, 'server', 'index.js'), 'utf8');
  assert.ok(index.split('\n').length < 250, 'index.js should stay a thin entry point');
  assert.match(index, /require\('\.\/routes\/api'\)/);
  assert.match(index, /require\('\.\/routes\/pages'\)/);
  assert.ok(!index.includes('async function handleApi'));
  assert.ok(!index.includes('function buyerPayView'));
  assert.ok(!index.includes("url.pathname === '/api/invoices'"));
  assert.ok(!index.includes("url.pathname === '/api/report.json'"));

  const routeFiles = ['shared', 'api', 'pages', 'invoices', 'pay', 'agent', 'wallets', 'crosschain', 'reports'];
  for (const name of routeFiles) {
    assert.ok(fs.existsSync(path.join(ROOT, 'server', 'routes', `${name}.js`)), `missing route module ${name}`);
  }
  assert.equal(typeof require('../server/routes/api').createApiRouter, 'function');
  assert.equal(typeof require('../server/routes/pages').createPageRouter, 'function');
  for (const name of ['invoices', 'pay', 'agent', 'wallets', 'crosschain', 'reports']) {
    assert.equal(typeof require(`../server/routes/${name}`).handle, 'function', name);
  }
});

test('readme: concise problem, judge demo 3 steps, proof summary, how to run, honest limits; legacy/test history in docs', () => {
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  const proofsDoc = fs.readFileSync(path.join(ROOT, 'docs', 'proofs.md'), 'utf8');
  assert.match(readme, /^# SettleFlow — /m);
  assert.ok(!readme.includes('Intelligence'), 'visible name must not include Intelligence');
  assert.match(readme, /^## Problem$/m);
  assert.match(readme, /^## Judge demo — three short steps$/m);
  assert.match(readme, /^## Key proof links$/m);
  assert.match(readme, /^## How to run$/m);
  assert.match(readme, /^## Honest limits$/m);
  assert.match(readme, /^## Docs$/m);
  assert.equal((readme.match(/^## Honest limits$/gm) || []).length, 1, 'honest limits once');
  assert.ok(readme.includes('When a crypto client pays wrong, SettleFlow helps you fix the books in one click.'));
  assert.ok(readme.includes('If SF-NOPE98 already shows PAID, click Reset demo first.'));
  assert.ok(!/^## Screenshots$/m.test(readme), 'README screenshots section removed');
  assert.ok(!readme.includes('<details>'), 'README collapsed details removed');
  assert.ok(readme.includes('https://settleflow-stellar.onrender.com'));
  assert.ok(new Set(readme.match(HASH_RE) || []).size >= 5, 'key tx hashes stay in README');
  assert.ok(readme.includes('CBKYCYPWWD73MBXB5ZD3UEUKTDV45JSB6SA5UTJUMPW546YWXL6E2HLT'));
  assert.ok(!readme.includes('CDZ3QBNDYO62IMO2H5KRNVRBUCKRE5RQUN4NWPUAL3AVI2L7QFDQQUEE'), 'legacy IDs moved to docs');
  assert.match(readme, /18\/18 MATCH/);
  assert.match(readme, /Legacy Soroban contract/i);
  assert.match(readme, /Node 24\.11\.0/);
  assert.match(readme, /Testnet only/i);
  assert.match(readme, /4 completed trials/i);
  assert.match(readme, /zero paying users/i);
  assert.match(readme, /zero revenue/i);
  assert.match(readme, /seeded copy/i);
  assert.match(readme, /operator secret/i);
  assert.match(readme, /unvalidated hypothesis/i);
  assert.ok(!SECRET_RE.test(readme), 'README must not contain secret keys');
  assert.ok(proofsDoc.includes('CDZ3QBNDYO62IMO2H5KRNVRBUCKRE5RQUN4NWPUAL3AVI2L7QFDQQUEE'));
  assert.ok(proofsDoc.includes('e5bfa12972445fece4acac08ab96bcc6cfdaeb5fbd0b89e92c089b2de645e25c'));
  assert.match(proofsDoc, /442\/442/);
  assert.match(proofsDoc, /200 new hard tests/);
  assert.match(proofsDoc, /585\/585/);

  for (const movedHeading of [
    /^## Live demo/m,
    /^## Judge in 3 steps/m,
    /^## 60-second judge demo/m,
    /^## Key transactions and contract/m,
    /^## Final proof table/m,
    /^## CCTP V2 cross-chain hook/m,
    /^## Run, API, stack/m,
    /^## Merchant auth, tenant isolation/m,
    /^## Hosting on Render/m,
    /^## Layout/m,
  ]) {
    assert.ok(!movedHeading.test(readme), `README should not keep moved section ${movedHeading}`);
  }
  for (const doc of ['proofs.md', 'product.md', 'development.md', 'operations.md']) {
    assert.ok(readme.includes(`docs/${doc}`), `README should link docs/${doc}`);
  }
});

test('docs: moved details are preserved and local markdown links resolve', () => {
  const expected = {
    'proofs.md': ['## Final proof table', '## CCTP V2 cross-chain hook', '## Real examples', '## Step 2 detail', '## Step 3 detail', '### Legacy contract proofs', '## Automatic on-chain attestation', '## Screenshots'],
    'product.md': ['## Who pays', '### Market feedback', '## How it works'],
    'development.md': ['## Run, API, stack', '### API', '### Pages', '### Stack', '### Tests', '## Layout'],
    'operations.md': ['## Merchant auth, tenant isolation & persistence', '## Hosting on Render', '## Next milestones', '## Licence'],
  };
  for (const [file, headings] of Object.entries(expected)) {
    const fullPath = path.join(ROOT, 'docs', file);
    const text = fs.readFileSync(fullPath, 'utf8');
    assert.ok(text.length > 1000, `${file} should contain moved detail`);
    assert.ok(!SECRET_RE.test(text), `${file} must not contain secret keys`);
    for (const heading of headings) {
      assert.ok(text.includes(heading), `${file} missing ${heading}`);
    }
    const linkRe = /!?\[[^\]]*\]\(([^)]+)\)/g;
    let match;
    while ((match = linkRe.exec(text)) !== null) {
      const target = match[1].split('#')[0];
      if (!target || /^https?:\/\//.test(target)) continue;
      const resolved = path.resolve(path.dirname(fullPath), target);
      assert.ok(fs.existsSync(resolved), `${file} broken link ${target}`);
    }
  }
});
