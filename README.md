# SettleFlow Intelligence — stablecoin invoice reconciliation on Stellar testnet

## Problem

Merchants who invoice in stablecoins need to know which payments settled which
invoices. Sending USDC or XLM to a wallet with an invoice memo is easy; matching
that payment back to the right invoice — including partial payments from
different payers, overpayments and wrong memos — is manual spreadsheet work.

SettleFlow is a deterministic watcher and reconciliation service: it matches
**memo + asset + wallet** on Stellar testnet, tracks `UNPAID` / `PARTIAL` /
`PAID` / `OVERPAID`, triages `UNMATCHED` payments, and exports settlement
reports (JSON / CSV / printable HTML), with an optional Soroban attestation log.
No AI, no custody — exact rules, no model, no machine learning.

**Testnet only. No mainnet. No real funds. Zero users. Zero revenue.**

## Live demo

**https://settleflow-stellar.onrender.com**

| What | Link |
|---|---|
| Health check | https://settleflow-stellar.onrender.com/api/health |
| Dashboard (8 proof invoices + 1 unpaid USDC demo invoice) | https://settleflow-stellar.onrender.com/?token=demo-merchant-token |
| Buyer payment page (`SF-DMUSDC`, unpaid USDC demo) | https://settleflow-stellar.onrender.com/pay/SF-DMUSDC?token=demo-sf-dmusdc |
| Printable settlement report | https://settleflow-stellar.onrender.com/report.html?token=demo-merchant-token |
| Machine-readable report | https://settleflow-stellar.onrender.com/api/report.json?token=demo-merchant-token · https://settleflow-stellar.onrender.com/api/report.csv?token=demo-merchant-token |
| Pricing hypothesis (labelled unvalidated) | https://settleflow-stellar.onrender.com/pricing |

The live demo runs on Render's free tier (may cold-start after idle, ephemeral
disk, Node 24.11.0). The `demo-merchant-token` is a public demo token configured
in `render.yaml`, not a secret.

## Judge in 3 steps

1. **Open the dashboard:** https://settleflow-stellar.onrender.com/?token=demo-merchant-token
   — inspect the seeded proof invoices (`PAID`, `PARTIAL`, `OVERPAID`, `UNPAID`),
   create one, and open its private payment link.
2. **Open the buyer payment page:** https://settleflow-stellar.onrender.com/pay/SF-DMUSDC?token=demo-sf-dmusdc
   — see the memo, amount, receiving wallet, "Verify on Stellar" link, Freighter
   XLM/USDC/path-payment options, and the Base Sepolia CCTP flow (browser-wallet
   Base flow is offline-tested only; hosted demo has no operator/relayer keys).
3. **Open the report and proof evidence:** https://settleflow-stellar.onrender.com/report.html?token=demo-merchant-token
   — verify the reconciled totals, then check the detailed proof table and
   transaction hashes in [docs/proofs.md](docs/proofs.md).

## Key transactions and contract

All hashes are Stellar testnet unless marked Base Sepolia. Full evidence lives
in `proofs/` and [docs/proofs.md](docs/proofs.md).

| What | Value |
|---|---|
| **Canonical Soroban contract** (single-operator constructor-auth, testnet) | `CBKYCYPWWD73MBXB5ZD3UEUKTDV45JSB6SA5UTJUMPW546YWXL6E2HLT` |
| Soroban deploy tx | [`c9b38188fda7a2f4a6b8bb65fbe1194717e245d29c5ed0b2948961e5ea793cc1`](https://stellar.expert/explorer/testnet/tx/c9b38188fda7a2f4a6b8bb65fbe1194717e245d29c5ed0b2948961e5ea793cc1) |
| Soroban on-chain attestation read-back | **18/18 MATCH** — `proofs/onchain-registry.json` |
| Real exact-payment tx (testnet, XLM) | [`d65ba75e58fa4fbb786bc47c33c2dbad7d6b2d6f63c9c2a6e23d3778b9d0f795`](https://horizon-testnet.stellar.org/transactions/d65ba75e58fa4fbb786bc47c33c2dbad7d6b2d6f63c9c2a6e23d3778b9d0f795) |
| Testnet USDC acquisition via SDEX self-swap (test token) | `d2f673a355e514c08cfdba0586327c14540d80ffdf37609d7e67423c11840828` |
| Live testnet USDC match — exact `PAID` (test token) | `41de525aa329d18aa405f99f4e77235c31e2d55d2eb0b34f53c6277fd506a3da` |
| Live testnet USDC match — partial `PARTIAL` (test token) | `3750d40bab2de9d6ddbf3d36c9fb35ca55f2faf1f822c5d3bc9ea126e9357fe8` |
| Live testnet USDC match — wrong memo `UNMATCHED` (test token) | `72c846be3084c0f8aac0b86b936c10a78c404281e43302537e59b4320f849dfa` |
| Volume run 2 example — exact `PAID` (test token) | `ca83d3d34d9891b0f7f38873fed63da50ef72a1ddbcdc8c078016302b3718db5` |
| Volume run 2 example — wrong memo `UNMATCHED` (test token) | `3c2c9558c93017ad25760a35235fab4834f0c92ec69fc30f2e31bc18036858ee` |
| Any-asset path-convert example (XLM → USDC, test token) | `990481f0e36ac98ef3a7d0b96147736cb1413bec1675e251fb69cfe29fde188f` |
| Agent auto-pay example (XLM → USDC, test token) | `860895ecf7778cfd974e7fe7340ba6316110632d74ffc9129e6631c0b47e3116` |
| CCTP V2 exact example — Stellar mint (Base Sepolia burn `0x8154…9ac2`) | `a3d6b73ebbd7dc49a054beee716fd0fa733c2bcd205fda8a951c63c7d8e53ea3` |
| CCTP V2 partial example — Stellar mint (Base Sepolia burn `0xd8ec…093b`) | `c00efbe6cea86d63182f87dbcf785d8f05f258cb238ce4f1e86790fadcbcc4ea` |
| CCTP V2 wrong-memo example — Stellar mint (Base Sepolia burn `0x4966…34bf`) | `5997e59acad7777ce505afd30008e83fa196a41b3acae248a460b1d70c7a3f83` |
| CCTP V2 volume 2 exact example — Stellar mint | `a795d3eedf865820d0caff11d307e616300990796b25b237e7517e65d59b7258` |
| **Legacy Soroban contract** (superseded no-auth, historical proofs only) | `CDZ3QBNDYO62IMO2H5KRNVRBUCKRE5RQUN4NWPUAL3AVI2L7QFDQQUEE` |
| Legacy auth-contract instance (superseded, historical proofs only) | `CAONRI7T4OWNLTRFBG6YMIVI2MGR3SWC7YUIGZGYQIYRXOQFAYULJZBE` |
| Legacy constructor-auth instance (superseded, historical proofs only) | `CAPQW7G5QAXRBEKMZHEYDCCICWHOYI6IWZDXKUCZI3SDZ7CBGXSDTQH7` |
| Legacy single-operator constructor-auth instance (superseded, historical proofs only) | `CCYBJFS33DTS76PDO6EXMBNETO34W6H4P2CRNXXRIDE5SNCD73P53A2B` |
| Legacy Soroban deploy tx (no-auth, superseded) | `e5bfa12972445fece4acac08ab96bcc6cfdaeb5fbd0b89e92c089b2de645e25c` |

Headline results: latest offline `npm test` is **533/533** passing (including
100 + 200 new hard tests and Phase 5/6 tests); earlier baseline was
**442/442**; `cargo test` is **11/11**. GitHub Actions runs `npm test` and
`cargo test` on every push/PR. Full commands, per-file counts and coverage
notes: [docs/development.md](docs/development.md).

## Honest limits

- **Testnet only.** Stellar testnet, Soroban testnet. No mainnet, no real
  funds. Never point this at real money without a full review.
- **Zero users, zero revenue.** Nobody has signed up or paid anything.
- **Pricing is an unvalidated hypothesis; market feedback is stated WTP only.**
  $19/$49 on `/pricing` are guesses, labelled as such on the page and in the
  report. Customer (Solo) $19/month, Business $49/month — unvalidated. The 5
  role-only replies in [docs/product.md](docs/product.md) are informal
  stated reactions (2 conditional yes at $19; 3 no at $19 as-is, with 2 naming
  $5–$9-style lower/usage-based pricing and 1 gating $19 on bookkeeping
  exports/webhooks). No one has paid, signed up, or become a user; stated WTP
  is not revenue.
- **Deterministic, not AI.** "Intelligence" = exact rules: memo + asset +
  wallet. No model, no training data, no machine learning anywhere.
- **USDC is a testnet test token, acquired on testnet SDEX.** The Circle
  testnet faucet is reCAPTCHA-gated (`RECAPTCHA_ERROR`, recorded verbatim in
  `proofs/circle-faucet-attempt.json`), so the 20 testnet USDC used for live
  proofs were acquired via a `pathPaymentStrictReceive` self-swap on the
  testnet SDEX XLM/USDC orderbook (issuer `GBBD47…FLA5`, spent `9.4420166`
  XLM). Live USDC proofs now exist: exact `PAID`, partial `PARTIAL`, wrong
  memo `UNMATCHED` (2026-12-23, `proofs/usdc-proof-cases.json`). Test token
  only — no mainnet, no real funds, no value.
- **Simple token auth, not a full account system.** Merchant dashboard, reports
  and merchant API routes now require a configured `MERCHANT_TOKENS` token and
  fail closed when none is set; one active token per merchant tenant, with
  tenant isolation scoping invoices, wallets, scans, unmatched payments, reports
  and cross-chain processing per token tenant. Token rotation means replacing
  the token in the secret env and restarting/redeploying (no rotation UI). This
  is still a scaffold: static shared bearer tokens with no user accounts,
  sessions, RBAC or password reset, and the hosted demo uses a public demo token
  (`demo-merchant-token`) for judge access. Buyer routes keep their separate
  private-link token; `CROSSCHAIN_RELAYER_SECRET` still gates live CCTP minting.
- **Durable storage is optional and offline-tested only here.** Phase 5 adds
  Neon Free Postgres snapshot persistence (`pg`, secret `DATABASE_URL`) because
  Render's free web service disk is ephemeral. The free plan is $0/month with
  1 GB Postgres storage per project, 20 GB account total and 100
  CU-hours/project/month (neon.com/pricing, checked 2026-12-23; provider terms
  can change). No live Neon database was created or connected in this pass;
  tests use a fake `pg` pool. Without `DATABASE_URL` the server keeps the local
  JSON store and the hosted Render demo stays ephemeral. The snapshot model is
  single-row last-write-wins intended for this single Render instance, not a
  multi-instance relational schema or backup/HA solution.
- **Agent auto-pay / private link limits (scaffold).** The private token is a
  bearer secret in the link (anyone holding the link can view/pay). Intent
  signatures are symmetric HMAC-SHA256 with a shared `INTENT_SECRET` (no
  asymmetric PKI); the hosted demo auto-generates an ephemeral key per boot,
  so signatures verify within that boot only. The demo agent is a testnet
  script using the testnet PAYER1 wallet; it refuses tampered, expired or
  unknown-op intents but has no further spending policy.
- **On-chain registry is an attestation log, not custody.** The contract
  stores invoice records, payment attestations, and hash commitments; it never
  holds or moves funds. Phase 3 adds automatic registration/attestation from
  the server when `SOROBAN_OPERATOR_SECRET` is configured (persisted receipts,
  serialized writes, duplicate-error recovery, retry on startup/scan/watcher).
  Offline tests mock the Soroban invoke, and the hosted demo sets no operator
  key, so its writes stay disabled; only the manual `npm run register` proof
  run has live on-chain transactions recorded.
  The canonical contract was redeployed on 2026-12-23 (`CCYB…P53A2B`): the
  trusted operator is stored at deploy time by `__constructor`, every write
  calls `require_operator` (returning `Unauthorized` for any other address
  before `require_auth()`), merchant addresses are stored metadata with no
  merchant signature required, operation-level payment identity rejects
  duplicate attestations while two distinct operations in one transaction both
  count, and unauthorized / duplicate calls were rejected on live testnet
  (18/18 read-back checks including state unchanged after rejections). The
  single-operator trust model means the operator key is the sole write trust
  root; the merchant field does not prove merchant ownership on-chain. Earlier
  `CAPQW…TQH7` (constructor operator with merchant co-signatures),
  `CAON…JZBE` auth contract and old unauthenticated `CDZ3…QUEE` contract are
  kept only as clearly labelled legacy proofs; they are not the canonical
  contract.
- **Pay from Base (Phase 4) limits (offline-tested scaffold).** The browser
  flow is verified offline with a mocked EIP-1193 wallet, mocked Base Sepolia
  RPC receipts and mocked fee quote; **no live browser-wallet Base Sepolia
  burn has been run or claimed**. A real payment needs an injected EVM wallet
  with Base Sepolia ETH + USDC, the Circle sandbox fast-fee quote to respond,
  a server `CROSSCHAIN_RELAYER_SECRET` with a funded Stellar testnet relayer
  for `mint_and_forward`, and a USDC invoice remainder exactly representable
  in Base's 6 decimals (a non-zero 7th decimal is rejected with
  `UNSUPPORTED_PRECISION`). Pending burn hashes are saved only in the current
  browser's `localStorage` per invoice memo (no server-side job queue or
  cross-device resume); clearing browser storage loses the automatic Resume
  entry, though the burn is still idempotent on re-process if the hash is
  known. The page polls Base receipts through the public
  `https://sepolia.base.org` RPC; real wallet/provider availability,
  fee volatility, and MetaMask-style UX are not exercised by the offline
  tests. Testnet only.
- **Hosted demo caveats:** the live demo at
  https://settleflow-stellar.onrender.com runs on Render's free tier, spins
  down when idle (~15 min), and has an ephemeral disk. With `DEMO_SEED=1` it
  re-seeds the bundled public proof state on boot, and created invoices may
  reset **unless the service is configured with the Phase 5 secret
  `DATABASE_URL`** in Render's secret env (not in `render.yaml`). It runs Node
  24.11.0 and holds no wallet or operator keys, so auto-attestation stays
  disabled there. Open the dashboard with
  `/?token=demo-merchant-token` (the public demo token configured in
  `render.yaml`); this token is visible in the repo and is not a secret.
- **Tests are offline; CI runs the same commands.** Earlier suite baseline
  passed **442/442**. The offline suite includes 100 + 200 new hard tests plus
  Phase 1–5 tests and Phase 6 route/CI/docs checks; GitHub Actions runs
  `npm test` and `cargo test` (8/8 Rust tests) without secrets. No live network
  proofs are rerun by `npm test`.

## Docs

- [docs/proofs.md](docs/proofs.md) — full proof table, CCTP V2 hook/API,
  live examples, Step 2/3 details, legacy contracts, auto-attestation, screenshots.
- [docs/product.md](docs/product.md) — pricing hypothesis, market feedback,
  matching/status/report rules.
- [docs/development.md](docs/development.md) — run commands, API/pages, stack,
  tests/results/coverage, layout.
- [docs/operations.md](docs/operations.md) — merchant auth, persistence,
  Render hosting, roadmap status, licence.
