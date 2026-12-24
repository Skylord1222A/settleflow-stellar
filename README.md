# SettleFlow — stablecoin invoice reconciliation on Stellar testnet

## Problem

Merchants who invoice in stablecoins need to know which payments settled which
invoices. Matching a payment back to the right invoice — including partial
payments from different payers, overpayments and wrong memos — is manual
spreadsheet work.

SettleFlow is a deterministic watcher and reconciliation service: it matches
**memo + asset + wallet** on Stellar testnet, tracks `UNPAID` / `PARTIAL` /
`PAID` / `OVERPAID`, triages `UNMATCHED` payments, exports JSON / CSV / printable
HTML settlement reports (CSV includes every matched payment tx hash), supports
optional per-invoice fee tolerance (off by default), and can attest records to
a Soroban contract. Exact rules, no custody, no AI.

**Resolve unmatched payment:** When a client pays with the wrong memo, missing
memo or small fee shortfall, SettleFlow helps the merchant resolve it safely in
one confirmation. Every unmatched payment gets up to 3 deterministic suggestions
with plain-English reasons and a score, an ambiguity warning when the top two are
close, and an exact preview of the resulting status and remaining balance. The
merchant confirms a suggestion, the original memo stays unchanged, the resolution
is recorded with an audit trail, and reports/CSV label it `resolved manually`.
Resolution never auto-assigns a payment, is tenant-isolated (including shared
wallets), and is idempotent across double-clicks. On-chain attestation uses only
the canonical contract below; undo is allowed only before attestation is
submitted or confirmed. When operator keys are configured, confirmed resolutions
are queued and tracked as pending/failed/confirmed with safe retries.

## 60-second judge demo

Hosted demo: **https://settleflow-stellar.onrender.com** (Render free tier,
Node 24.11.0; may cold-start after idle).

1. **Open the dashboard:** https://settleflow-stellar.onrender.com/?token=demo-merchant-token
   — inspect 9 seeded proof/judge-demo invoices plus one unpaid USDC demo invoice
   (`SF-DMUSDC`), create an invoice, and open its private payment link.
   Under **Unmatched payments**, the seeded copy of the real wrong-memo testnet
   payment `SF-NOPE99` (tx `b14f31…7d781eebe`, 7 XLM) is clearly labelled and
   suggests unpaid invoice `SF-NOPE98` first (score 135; next best 55). Review
   the reasons, select `SF-NOPE98`, see the projected `PAID` / remaining `0.0`,
   and click **Confirm resolution** — one confirmation resolves it. Use **Reset
   demo** (shown when `DEMO_SEED=1`) to restore the seed for the next judge.
2. **Open the buyer page:** https://settleflow-stellar.onrender.com/pay/SF-DMUSDC?token=demo-sf-dmusdc
   — see the memo, amount, receiving wallet, Varial (formerly Freighter)
   XLM/USDC/path-payment options, and the Base Sepolia CCTP flow. "Verify on
   Stellar" appears only after an invoice or payment is confirmed on-chain.
3. **Open the report and proof evidence:** https://settleflow-stellar.onrender.com/report.html?token=demo-merchant-token
   (CSV: https://settleflow-stellar.onrender.com/api/report.csv?token=demo-merchant-token)
   — verify totals and payment tx hashes, then check [docs/proofs.md](docs/proofs.md).

`demo-merchant-token` is a public demo token set in the host's environment
(`MERCHANT_TOKENS=demo-merchant-token=default`); `render.yaml` leaves it
`sync: false` and no token is committed in git.

## Key proof links

All transactions are Stellar testnet unless marked Base Sepolia. Full evidence is
in `proofs/` and [docs/proofs.md](docs/proofs.md).

| What | Value |
|---|---|
| **Canonical Soroban contract** (testnet) | `CBKYCYPWWD73MBXB5ZD3UEUKTDV45JSB6SA5UTJUMPW546YWXL6E2HLT` |
| Soroban deploy tx | [`c9b38188fda7a2f4a6b8bb65fbe1194717e245d29c5ed0b2948961e5ea793cc1`](https://stellar.expert/explorer/testnet/tx/c9b38188fda7a2f4a6b8bb65fbe1194717e245d29c5ed0b2948961e5ea793cc1) |
| Soroban on-chain attestation read-back | **18/18 MATCH** — `proofs/onchain-registry.json` |
| Real exact-payment tx (XLM) | [`d65ba75e58fa4fbb786bc47c33c2dbad7d6b2d6f63c9c2a6e23d3778b9d0f795`](https://horizon-testnet.stellar.org/transactions/d65ba75e58fa4fbb786bc47c33c2dbad7d6b2d6f63c9c2a6e23d3778b9d0f795) |
| Live testnet USDC proofs (test token): exact `PAID`, partial `PARTIAL`, wrong memo `UNMATCHED` | `41de525aa329d18aa405f99f4e77235c31e2d55d2eb0b34f53c6277fd506a3da` · `3750d40bab2de9d6ddbf3d36c9fb35ca55f2faf1f822c5d3bc9ea126e9357fe8` · `72c846be3084c0f8aac0b86b936c10a78c404281e43302537e59b4320f849dfa` |
| Any-asset path-convert example (XLM → USDC, test token) | `990481f0e36ac98ef3a7d0b96147736cb1413bec1675e251fb69cfe29fde188f` |
| Agent auto-pay example (XLM → USDC, test token) | `860895ecf7778cfd974e7fe7340ba6316110632d74ffc9129e6631c0b47e3116` |
| CCTP V2 live testnet mints (Base Sepolia burns): exact, partial, wrong memo | `a3d6b73ebbd7dc49a054beee716fd0fa733c2bcd205fda8a951c63c7d8e53ea3` · `c00efbe6cea86d63182f87dbcf785d8f05f258cb238ce4f1e86790fadcbcc4ea` · `5997e59acad7777ce505afd30008e83fa196a41b3acae248a460b1d70c7a3f83` |
| Resolve unmatched payment (judge demo) | Seeded unpaid invoice `SF-NOPE98` paired with a **clearly labelled seeded copy** of the real Step 2 wrong-memo testnet tx `b14f31e306e2e68c5dfea610e7a0ed22ebb8cc18befeb84e17a6c2a7d781eebe` (memo `SF-NOPE99`, 7 XLM). Deterministic suggestion scores 135 vs 55; one confirmation resolves; **not a new live payment**. Canonical contract ID for resolution attestation; new attestation path offline-tested with mocked invoke (no new live attestation tx claimed). Evidence: `proofs/resolve-unmatched.json`. |
| **Legacy Soroban contract** (superseded, historical proofs only) | `CDZ3QBNDYO62IMO2H5KRNVRBUCKRE5RQUN4NWPUAL3AVI2L7QFDQQUEE` · legacy instances `CAONRI7T4OWNLTRFBG6YMIVI2MGR3SWC7YUIGZGYQIYRXOQFAYULJZBE`, `CAPQW7G5QAXRBEKMZHEYDCCICWHOYI6IWZDXKUCZI3SDZ7CBGXSDTQH7`, `CCYBJFS33DTS76PDO6EXMBNETO34W6H4P2CRNXXRIDE5SNCD73P53A2B` · legacy deploy tx `e5bfa12972445fece4acac08ab96bcc6cfdaeb5fbd0b89e92c089b2de645e25c` |

## How to run

Requires Node 24.11.0 (engines `>=22.12`) and Rust for contract tests.

```bash
npm ci
cp .env.example .env   # set MERCHANT_TOKENS; add optional operator/relayer/DB values
npm start              # http://localhost:3000/?token=<your-token>; DEMO_SEED=1 seeds an empty store
npm test               # offline Node suite (580/580; baseline 442/442 incl. 200 new hard tests)
cargo test --manifest-path contracts/settlement-registry/Cargo.toml   # Soroban contract tests (11/11)
```

GitHub Actions runs `npm test` and `cargo test` on every push/PR without secrets.
Full API, layout and test detail: [docs/development.md](docs/development.md).

## Honest limits

- **Testnet only; zero users, zero revenue.** No mainnet, no real funds. Pricing
  (`$19/$49` on `/pricing`) is an unvalidated hypothesis: nobody has paid or
  signed up, and stated willingness-to-pay in [docs/product.md](docs/product.md)
  is not revenue.
- **Deterministic, not AI.** Matching is exact memo + asset + wallet rules; no
  model, no training data, no machine learning.
- **Fee tolerance is opt-in and off-chain only.** It is off by default; when a
  merchant sets a per-invoice absolute tolerance, a positive shortfall within
  it settles the invoice as `PAID` off-chain while the shortfall and the strict
  on-chain contract status (`PARTIAL`) are shown clearly in the API/UI/report.
  The Soroban contract still derives status strictly from received amount.
- **USDC is a testnet test token.** The Circle faucet was reCAPTCHA-blocked
  (`proofs/circle-faucet-attempt.json`), so proof USDC was acquired by testnet
  SDEX self-swap. All live proofs are testnet only.
- **Simple bearer auth, not accounts.** `MERCHANT_TOKENS` is required and
  fail-closed; one active token per tenant with tenant isolation across
  invoices, wallets, scans, unmatched payments, reports and cross-chain
  processing. No accounts, sessions, RBAC or rotation UI; buyer routes use
  private link tokens; the hosted demo uses the public `demo-merchant-token`
  from the host environment (not committed in `render.yaml`). Shared wallets
  fail closed on unknown, missing or ambiguous memos.
- **Storage is scaffold-grade.** Local JSON is the default. Render's free disk
  is ephemeral; optional Neon Postgres snapshot persistence is offline-tested
  only (no live database configured), single-row last-write-wins, and not a
  backup/HA or multi-instance schema.
- **Base Sepolia CCTP browser flow is offline-tested only.** No live
  browser-wallet Base burn is claimed. It needs an injected EVM wallet, Circle
  fee quote and funded Stellar relayer; pending burn hashes live only in the
  browser's `localStorage`. The hosted demo sets no relayer or operator keys.
- **Agent auto-pay is scaffold-grade.** Intent signatures use shared symmetric
  HMAC (`INTENT_SECRET`, ephemeral per boot on the hosted demo); the demo agent
  is testnet-only and refuses tampered/expired/unknown intents, with no further
  spending policy.
- **On-chain registry is an attestation log, not custody.** It never holds or
  moves funds. The canonical contract uses a single-operator constructor trust
  root (the merchant field is metadata, not proof of merchant ownership). The
  hosted demo disables on-chain writes; legacy contracts are labelled historical
  proofs only.
- **Tests are offline; CI runs the same commands.** The offline suite includes
  the 442/442 baseline and 200 new hard tests plus later proof/volume/
  cross-chain/agent/resolve-unmatched tests (full suite 580/580);
  `cargo test` passes 11/11. No live network proofs are rerun by `npm test`.
  Resolve-unmatched live demo evidence is a seeded copy of the real Step 2
  testnet transaction; no new live payment or live resolution-attestation
  transaction is claimed.

## Docs

- [docs/proofs.md](docs/proofs.md) — proof table, live examples, Step 2/3 details, legacy contracts, screenshots.
- [docs/product.md](docs/product.md) — pricing hypothesis, market feedback, matching rules.
- [docs/development.md](docs/development.md) — commands, API, stack, tests, layout.
- [docs/operations.md](docs/operations.md) — auth, persistence, Render hosting, roadmap, licence.
