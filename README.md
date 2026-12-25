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

When a client pays with the wrong memo, missing memo or small fee shortfall,
SettleFlow suggests up to 3 deterministic resolutions with plain-English
reasons and an ambiguity warning when the top two are close. The merchant
confirms one suggestion; the original memo stays unchanged, the resolution is
recorded with an audit trail, reports/CSV label it `resolved manually`, and
resolution is tenant-isolated (including shared wallets) and idempotent.
On-chain resolution attestation uses the canonical contract below; undo is
allowed only before attestation is submitted or confirmed.

## Judge demo — three short steps

Hosted demo: **https://settleflow-stellar.onrender.com** (Render free tier;
may cold-start after idle). The hosted demo sets the public demo merchant token
in the host environment (`MERCHANT_TOKENS=demo-merchant-token=default`);
`render.yaml` leaves it `sync: false` and no token is committed in git.

1. **See the attestation proof / Verify attestation on Stellar.**
   Open the dashboard: https://settleflow-stellar.onrender.com/?token=demo-merchant-token
   Find `SF-KTBXNV` (Exact Co, 5.0 XLM, `PAID`) and click **Verify attestation on Stellar**
   — it opens the real canonical-contract registration tx
   `4cb73b37080eba4be32869a30e5be16a6c088ca473bfd5c8d7da2e92bf0156a8` on
   stellar.expert. The same confirmed attestation and link appear on the buyer
   page: https://settleflow-stellar.onrender.com/pay/SF-KTBXNV?token=demo-sf-ktbxnv
   The seeded attestation is built only from `proofs/onchain-registry.json`
   (18/18 MATCH) for canonical contract
   `CBKYCYPWWD73MBXB5ZD3UEUKTDV45JSB6SA5UTJUMPW546YWXL6E2HLT`, is validated
   against the seeded invoice's memo, amount, asset, wallet, payment identity,
   customer hash + salt, and invoice/report hashes, and survives **Reset demo**.
   Due dates: all demo invoices show **31 Jan 2027** except `SF-KTBXNV`, whose
   `31 Dec 2026` due date is part of its on-chain invoice hash commitment
   (changing it would break the verified proof).
2. **Resolve the wrong-memo payment `SF-NOPE99` to `SF-NOPE98`.**
   Under **Unmatched payments** on the dashboard, open the clearly labelled
   seeded copy of the real Step 2 wrong-memo testnet transaction
   `b14f31e306e2e68c5dfea610e7a0ed22ebb8cc18befeb84e17a6c2a7d781eebe`
   (memo `SF-NOPE99`, 7 XLM). Suggestions rank unpaid invoice `SF-NOPE98`
   first (score **135** vs next best **55**, not ambiguous) with plain-English
   reasons and projected `PAID` / remaining `0.0`. Confirm once to resolve it
   to `PAID`; **Reset demo** restores the seed (including the confirmed
   `SF-KTBXNV` attestation) for the next judge.
3. **Pay `SF-DMUSDC` with XLM through the any-asset path.**
   Open https://settleflow-stellar.onrender.com/pay/SF-DMUSDC?token=demo-sf-dmusdc
   and choose **XLM (auto-convert to USDC via testnet SDEX)** in **Pay with**.
   The page shows a live Horizon testnet strict-receive quote
   (`/paths/strict-receive`) with `sendMax` and a `pathPaymentStrictReceive`
   instruction that pays the USDC invoice from XLM; a funded testnet wallet can
   submit it through Varial (formerly Freighter). The hosted demo is read-only
   for on-chain writes unless an operator secret is configured.

`demo-merchant-token` is a public demo token from the host's environment; the
hosted demo uses `DEMO_SEED=1` for the seeded state above.

## Key proof links

Short proof summary — all transactions are Stellar testnet unless marked Base
Sepolia; full tables, live run history, legacy Soroban contract IDs and
detailed test-count history are in [docs/proofs.md](docs/proofs.md), with
machine-readable evidence in `proofs/`.

| What | Value |
|---|---|
| **Canonical Soroban contract** (testnet) | `CBKYCYPWWD73MBXB5ZD3UEUKTDV45JSB6SA5UTJUMPW546YWXL6E2HLT` |
| Soroban deploy tx & on-chain attestation | deploy [`c9b38188fda7a2f4a6b8bb65fbe1194717e245d29c5ed0b2948961e5ea793cc1`](https://stellar.expert/explorer/testnet/tx/c9b38188fda7a2f4a6b8bb65fbe1194717e245d29c5ed0b2948961e5ea793cc1) · `SF-KTBXNV` register tx [`4cb73b37080eba4be32869a30e5be16a6c088ca473bfd5c8d7da2e92bf0156a8`](https://stellar.expert/explorer/testnet/tx/4cb73b37080eba4be32869a30e5be16a6c088ca473bfd5c8d7da2e92bf0156a8) · **18/18 MATCH** (`proofs/onchain-registry.json`) |
| Real exact XLM payment (Step 2, `SF-KTBXNV`) | [`d65ba75e58fa4fbb786bc47c33c2dbad7d6b2d6f63c9c2a6e23d3778b9d0f795`](https://horizon-testnet.stellar.org/transactions/d65ba75e58fa4fbb786bc47c33c2dbad7d6b2d6f63c9c2a6e23d3778b9d0f795) — live Horizon watcher, 7/7 XLM cases |
| Live testnet USDC proofs (test token): exact `PAID`, partial `PARTIAL`, wrong memo `UNMATCHED` | `41de525aa329d18aa405f99f4e77235c31e2d55d2eb0b34f53c6277fd506a3da` · `3750d40bab2de9d6ddbf3d36c9fb35ca55f2faf1f822c5d3bc9ea126e9357fe8` · `72c846be3084c0f8aac0b86b936c10a78c404281e43302537e59b4320f849dfa` |
| Any-asset path-convert (XLM → USDC, test token) | 10/10 live cases; example tx `990481f0e36ac98ef3a7d0b96147736cb1413bec1675e251fb69cfe29fde188f` |
| Agent auto-pay + private link | 10/10 live end-to-end cases; example tx `860895ecf7778cfd974e7fe7340ba6316110632d74ffc9129e6631c0b47e3116` |
| CCTP V2 live testnet mints (Base Sepolia burns) | 3/3 + 20/20 cases; exact/partial/wrong-memo mint txs `a3d6b73ebbd7dc49a054beee716fd0fa733c2bcd205fda8a951c63c7d8e53ea3` · `c00efbe6cea86d63182f87dbcf785d8f05f258cb238ce4f1e86790fadcbcc4ea` · `5997e59acad7777ce505afd30008e83fa196a41b3acae248a460b1d70c7a3f83` |
| Resolve unmatched payment (judge demo) | Seeded unpaid invoice `SF-NOPE98` paired with a **clearly labelled seeded copy** of real testnet wrong-memo tx `b14f31e306e2e68c5dfea610e7a0ed22ebb8cc18befeb84e17a6c2a7d781eebe` (memo `SF-NOPE99`, 7 XLM); deterministic scores **135 vs 55**; one confirmation resolves to `PAID`; **not a new live payment**. Evidence: `proofs/resolve-unmatched.json` |
| **Adversarial audit batch** (2026-12-24, commit `fb099c5`) | **Offline/simulated, not live testnet**: 2 reproduced bugs fixed (tenant payment attribution under memo collisions; legacy default resolution undo) + 10 new regression tests in `test/adversarial.test.js`; targeted **66/66**, full `npm test` **595/595** twice, `cargo test` **11/11** — all exit 0. No live payments, deployments or new hashes created. Full table and commands: [docs/proofs.md](docs/proofs.md#adversarial-audit-batch--2026-12-24-offline-only) |

Fresh live batch (2026-12-24): **11/11 cases passed** on **LIVE Stellar testnet / Base Sepolia** (A–K: XLM exact/partial/overpay/wrong-memo + resolve, USDC test-token exact/partial, XLM→USDC path payment, replay with no double-counting, Base Sepolia CCTP exact + wrong-memo resolve, canonical Soroban attestation read-back **30/30**). Spent `2.1105238` XLM, invoiced `1.849844` test-token USDC, burned `1.2` Base Sepolia USDC; all caps OK. The proof file was reconstructed read-only after an original proof-write crash (documented honestly; no new transactions during reconstruction): [`proofs/live-testnet-batch-2026-12-24.json`](proofs/live-testnet-batch-2026-12-24.json); full table in [docs/proofs.md](docs/proofs.md).

**Trial 1 (2026-12-24, real phone trial — role-only Web3 dev/tester; 1 of 4 completed trials):**
one tester completed a real phone trial on testnet (`SF-T5ZUW2`, Base Sepolia →
Stellar `PAID`), plus two manual-settlement cases (`SF-ND4WMJ` XLM without
memo arrived `PARTIAL -> PAID`, `SF-WRCDPB` `OVERPAID`). Report and CSV were
checked; conditional WTP **$9–19/month**. **Zero paying users and zero
revenue.** Frictions found: phone Chrome showed "Pay with Varial" as installed
but unavailable (the Android Varial app is not a browser extension), the
Android send flow showed `Memo: None` with no clear memo field, the hosted
relayer secret was missing on Render, and the receiving wallet lacked the exact
testnet USDC trustline (`GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`,
contract error #13). Fixes: a mobile manual-payment panel with copyable
wallet/amount/asset/memo and clear memo warnings, USDC trustline preflight
before Base approve/burn plus pay-page/dashboard warnings and re-check on
resume, and clearer hosted `CROSSCHAIN_RELAYER_SECRET` setup/error wording.
Tester name is not published. Details: [docs/proofs.md](docs/proofs.md#trial-1--2026-12-24-phone-trial-role-only).

**Trial 2 (2026-12-24, real phone trial — role-only Studio ops/agency manager; 2 of 4 completed trials):**
a second role-only tester (Studio ops/agency manager, name not published)
completed a real phone trial on testnet. Evidence: verified `SF-KTBXNV` on
Stellar; resolved wrong-memo `SF-NOPE99` to `SF-NOPE98` (`PAID`); created
`SF-ZXS887` (2 XLM) and resolved missing-memo payments `PARTIAL -> PAID` (txs
[`2a3dcfea76156caf50edf67f19661c6e93d7960ddd71475769b801d2040b19aa`](https://stellar.expert/explorer/testnet/tx/2a3dcfea76156caf50edf67f19661c6e93d7960ddd71475769b801d2040b19aa)
and
[`e012439c5739e01e947778f601e59381201a75d39bdd5bbc4d6c141b68855a4a`](https://stellar.expert/explorer/testnet/tx/e012439c5739e01e947778f601e59381201a75d39bdd5bbc4d6c141b68855a4a));
created `SF-46UR82` (2 XLM), received 5 XLM, `OVERPAID` (tx
[`aa1859a6cde7ee39ab27b32844c1ef6ce794c80bd5913feebeeec1f8bb9fcc45`](https://stellar.expert/explorer/testnet/tx/aa1859a6cde7ee39ab27b32844c1ef6ce794c80bd5913feebeeec1f8bb9fcc45)).
Settlement report and CSV were checked. Feedback: mobile Varial connect was
expected to work like MetaMask on Base; Varial Android opened black/stuck on the
SEP-7 link; the Varial Android memo field was unclear. Manual copy-and-paste is
the main phone method; Base from MetaMask is second for USDC cross-chain. The
tester liked unmatched resolution, clear `PARTIAL`/`PAID`/`OVERPAID` statuses,
copyable manual fields, and report/bookkeeping. Conditional WTP **$19/month** if
mobile wallet connect is smooth (**not revenue**). **Zero paying users and zero
revenue remain.** Tester name is not published. **SEP-7 removed (2026-12-25):**
SEP-7 was tried and removed from the buyer flow after phone tests failed to open
a wallet smoothly: in Trial 2 the SEP-7 link opened Varial Android black/stuck,
and in the 2026-12-25 phone test on invoice `SF-Q7JM67` the QR scan decoded
`web+stellar:pay` text correctly but the phone treated it as text/Google search
instead of opening a prefilled wallet, and tapping Open in the Stellar wallet app
did nothing; there is no completed SEP-7 payment proof. The buyer page now shows
manual phone payment first, Base MetaMask second for USDC, and keeps the desktop
Varial extension connect/sign prominent. **Buyer page update
(built, offline-tested):** editable buyer amount before signing, defaulting to
remaining balance, with projected `PARTIAL`/`PAID`/`OVERPAID` status while
destination, asset, issuer and memo stay locked from the invoice; applied to
manual, Varial extension and Base MetaMask payments (Base rejects non-zero 7th
decimal). **Next upgrade (planned, not built):** Stellar WalletConnect mobile
connect/sign. Reown dashboard maintenance blocked project ID creation on 24 Dec,
so this is not claimed as built. Details:
[docs/proofs.md](docs/proofs.md#trial-2--2026-12-24-phone-trial-role-only).

**Trial 3 (2026-12-25 WAT, laptop Varial extension trial — role-only Ops / Finance Lead (crypto startup); 3 of 4 completed trials):**
a third role-only tester (Ops / Finance Lead at a crypto startup; public quote
permission **role only**, name and photo not published) completed a laptop
**Varial extension** trial on **LIVE Stellar testnet** (testnet only; no real
funds; no Soroban attestation submitted) at tested commit `c5d8fda`. Three XLM
invoices were paid to receiving wallet
`GCZCUSAE2MO6WOEEGG5UMPA5ZZ4K6SZO2SW24HATXTYZ4YCFE63VX7GK`: `SF-U8UMVR` (2.0
XLM invoiced, 2.0 received, **`PAID`**, pay-page tx prefix `a97094942283...`,
full tx
[`a97094942283486ac3ef9c287288453546fcc22856602cd16ab40a246d07a0aa`](https://stellar.expert/explorer/testnet/tx/a97094942283486ac3ef9c287288453546fcc22856602cd16ab40a246d07a0aa));
`SF-ZXTSMB` (2.0 XLM invoiced, partial 1.0 then remaining 1.0, **`PARTIAL ->
PAID`**, 2 payments, partial tx prefix `a7ac4e3a7a62...`, full txs
[`a7ac4e3a7a629f5f592a6d7404545d5978abd19df41bd682438f94d378032e7c`](https://stellar.expert/explorer/testnet/tx/a7ac4e3a7a629f5f592a6d7404545d5978abd19df41bd682438f94d378032e7c)
and
[`66d7735ef3f3e8af5cebac1d72336ecd5713c2589bbbb29bbd69e8e1d1cf79af`](https://stellar.expert/explorer/testnet/tx/66d7735ef3f3e8af5cebac1d72336ecd5713c2589bbbb29bbd69e8e1d1cf79af));
`SF-MEZJEJ` (2.0 XLM invoiced, 5.0 received, **`OVERPAID`**, full tx
[`598729d572f69217915446a6a42424d5f284f9547aff2000e20ddae846832913`](https://stellar.expert/explorer/testnet/tx/598729d572f69217915446a6a42424d5f284f9547aff2000e20ddae846832913)).
All four full hashes came from live `/api/invoices`/`/api/report.csv` and were
checked on Horizon (HTTP 200, `successful: true`, matching memo); none were
invented from prefixes. Live report checked: **13 invoices — 5 `PAID`, 2
`PARTIAL`, 2 `OVERPAID`, 4 `UNPAID`, 2 unmatched**; CSV downloaded/checked (14
lines: header + 13 rows) with the exact full hashes. Feedback: desktop Varial
extension flow smooth; full, partial→remaining and overpaid by editing amount
before signing worked; dashboard `PAID`/`PARTIAL`→`PAID`/`OVERPAID` statuses
accurate; memo automatic; projected status clear; report/CSV clean for
bookkeeping. Fixes from this trial: editable buyer amount before signing (old
remaining-locked amount blocked partial/overpaid through the extension) and
clearer dashboard wording (`Payment on Horizon · Soroban attestation not
submitted` instead of confusing "Not confirmed on-chain"). Conditional WTP
**$19/month** because the desktop extension, automatic memo and CSV/settlement
exports cut manual bookkeeping (**not revenue**). **Zero paying users and zero
revenue remain.** Details:
[docs/proofs.md](docs/proofs.md#trial-3--2026-12-25-wat-laptop-trial-role-only).

**Trial 4 (2026-12-25 WAT, cross-chain Base Sepolia + Stellar testnet trial — role-only Freelance developer / remote contractor; 4 of 4 completed trials):**
a fourth role-only tester (Freelance developer / remote contractor; public quote
permission **role only**, name, photo and customer label not published) completed
a **cross-chain Base Sepolia + Stellar testnet** trial on **LIVE testnet**
(testnet only; no real funds; no Soroban attestation submitted) at tested commit
`52374d9`. Three USDC invoices were paid to the same receiving wallet
`GBM6XPTZ7GJFZY4A32EAFDGSLWA4NST4BQWLZ7HGUTJZZUHAAQV5763F` (USDC issuer
`GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`): `SF-RT5QFH` (5.0
USDC, **`PAID`**, full Base CCTP; Base burn
[`0xf59e7e79f5de789f9bb2fc62c3a49ef925d5cc1561566d33d9d34e52eee3e8af`](https://sepolia.basescan.org/tx/0xf59e7e79f5de789f9bb2fc62c3a49ef925d5cc1561566d33d9d34e52eee3e8af),
burn 5.00065, fee 0.00065, Stellar mint
[`a9b6116bbe5aef806b3e92b85808e56e6b201c81d40dff5506974a8087a42148`](https://stellar.expert/explorer/testnet/tx/a9b6116bbe5aef806b3e92b85808e56e6b201c81d40dff5506974a8087a42148));
`SF-MB2GVV` (3.0 USDC, **`PARTIAL -> PAID`**, mixed Base CCTP + Stellar: Base 2.0
USDC burn
[`0x34838f862c48bd315c705f82ef63e5caa602d75340d359c293c0c7b7c8ff4578`](https://sepolia.basescan.org/tx/0x34838f862c48bd315c705f82ef63e5caa602d75340d359c293c0c7b7c8ff4578),
Stellar mint
[`70933db2affb42b81320276e7906e79b99301b265e38f70ef25426dcc6e3e447`](https://stellar.expert/explorer/testnet/tx/70933db2affb42b81320276e7906e79b99301b265e38f70ef25426dcc6e3e447),
Stellar 1.0 USDC completion
[`8b8e4cf212e0b24e74dc4abd723bc282824c0124c0382867ab92a3fe5293bf5b`](https://stellar.expert/explorer/testnet/tx/8b8e4cf212e0b24e74dc4abd723bc282824c0124c0382867ab92a3fe5293bf5b)
with memo `SF-MB2GVV`); and `SF-Q7JM67` (10.0 USDC, **`PAID`**, full Base CCTP;
Base burn
[`0x39c638bd6f8ca226e3fb27d1d67f0cfd1ae8b62102eabbe356ef24b651302b4a`](https://sepolia.basescan.org/tx/0x39c638bd6f8ca226e3fb27d1d67f0cfd1ae8b62102eabbe356ef24b651302b4a),
burn 10.0013, fee 0.0013, Stellar mint
[`330fe746753bbab0ce1898ff377381d0547bbe202596f8c5dc807568e07df04d`](https://stellar.expert/explorer/testnet/tx/330fe746753bbab0ce1898ff377381d0547bbe202596f8c5dc807568e07df04d)).
Total received **18.0 USDC testnet**. Report/CSV checked: **13 invoices — 6
`PAID`, 2 `PARTIAL`, 1 `OVERPAID`, 4 `UNPAID`, 2 unmatched**; CSV 14 lines
(header + 13 rows) with full hashes. Feedback: cross-chain Base→Stellar worked;
dashboard showed `PAID` on all three and mixed 3 USDC `PARTIAL -> PAID`; memo
carried automatically from Base; reconciliation clean for Base or Base+Stellar;
report/CSV straightforward. Confusing: waiting for CCTP mint was uncertain —
tester wants live progress (“Bridging / Waiting for Stellar mint...”); USDC
trustline must be set before transfer and non-technical users may trip if not
flagged upfront. Conditional WTP **$5–9/month starter or pay-per-invoice**;
**$19/month steep for a solo freelancer** (**not revenue**). **Zero paying users
and zero revenue remain.** Tester name and customer label are not published.
Both Trial 4 requested improvements are now implemented (offline-tested; no new
live payment): six-step live Base→Stellar progress (“Bridging / Waiting for
Stellar mint...”) and an upfront USDC trustline warning with issuer Copy button
on the Base card before transfer.
Details: [docs/proofs.md](docs/proofs.md#trial-4--2026-12-25-wat-cross-chain-trial-role-only).

## How to run

Requires Node 24.11.0 (engines `>=22.12`) and Rust for contract tests.

```bash
npm ci
cp .env.example .env   # set MERCHANT_TOKENS; add operator/DB values and CROSSCHAIN_RELAYER_SECRET for Base CCTP minting (env only, never commit)
npm start              # http://localhost:3000/?token=<your-token>; DEMO_SEED=1 seeds an empty store
npm test               # offline Node suite (run locally; historical test-count detail in docs/proofs.md)
cargo test --manifest-path contracts/settlement-registry/Cargo.toml   # Soroban contract tests (11/11)
```

GitHub Actions runs `npm test` and `cargo test` on every push/PR without secrets.
Full API, layout and test detail: [docs/development.md](docs/development.md).

## Honest limits

- **Testnet only; 4 completed trials, zero paying users and zero revenue.** No
  mainnet, no real funds. Four completed role-only trials on testnet (two phone
  trials, one laptop Varial extension trial and one cross-chain Base Sepolia +
  Stellar testnet trial: Web3 developer/tester, studio ops/agency manager,
  ops/finance lead at a crypto startup, and freelance developer/remote
  contractor) are documented above and in [docs/proofs.md](docs/proofs.md); they
  are feedback, not customers, signups or payments. Pricing (`$19/$49` on
  `/pricing`) is an unvalidated hypothesis: nobody has paid or signed up, and
  stated willingness-to-pay in [docs/product.md](docs/product.md) is not
  revenue.
- **Resolve demo uses a seeded copy.** The `SF-NOPE99` → `SF-NOPE98` flow uses a
  clearly labelled seeded copy of a real testnet wrong-memo payment, not a new
  live payment; no new live resolution-attestation transaction is claimed.
- **Hosted auto-attestation is disabled unless an operator secret is
  configured.** The hosted demo configures no operator key and makes no live
  on-chain writes; the seeded `SF-KTBXNV` confirmed record comes from the
  recorded proof transactions above. The registry is an attestation log, not
  custody; legacy contracts are historical proofs only.
- **Deterministic, not AI.** Matching is exact memo + asset + wallet rules; no
  model, no training data, no machine learning. Fee tolerance is opt-in and
  off-chain only; the Soroban contract still derives status strictly from the
  received amount.
- **USDC is a testnet test token.** The Circle faucet was reCAPTCHA-blocked
  (`proofs/circle-faucet-attempt.json`), so proof USDC was acquired by testnet
  SDEX self-swap. All live proofs are testnet only.
- **Simple bearer auth, not accounts.** `MERCHANT_TOKENS` is required and
  fail-closed; one active token per tenant with tenant isolation across
  invoices, wallets, scans, unmatched payments, resolutions, reports and
  cross-chain processing. No accounts, sessions, RBAC or rotation UI; buyer
  routes use private link tokens; shared wallets fail closed on unknown,
  missing or ambiguous memos. Demo reset only restores the default tenant.
- **Storage is simple single-row snapshots.** Local JSON is the default when
  `DATABASE_URL` is unset. The hosted demo uses Neon Postgres persistence
  (`DATABASE_URL` is set in Render's secret environment, never in git),
  restoring the snapshot on boot and awaiting each write before responding.
  **Reset demo** restores the seeded state for the default tenant only. Render's
  local disk is still ephemeral and the Postgres store is one JSONB row with
  last-write-wins semantics, not a backup/HA or multi-instance schema.
- **Base Sepolia CCTP browser flow: Trial 1 was the one real phone trial of this flow; automated proof is offline-tested.** Trial 1 completed `SF-T5ZUW2` from Base Sepolia to Stellar `PAID`; the automated browser-wallet suite remains offline-tested. The flow needs an injected EVM wallet, Circle fee quote and funded Stellar relayer (`CROSSCHAIN_RELAYER_SECRET` is required for hosted Base CCTP resume/mint; set the value only in Render/local env, never commit). Before Base approve/burn, USDC invoices preflight the receiving wallet's testnet USDC trustline (`GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`) and block the burn with the exact asset code + issuer if missing. Pending burn hashes live only in the browser's `localStorage`. If the hosted relayer secret is missing, the UI says the hosted relayer is not configured, the burn is saved, do not pay again, and to contact the operator and resume later.
- **Agent auto-pay is scaffold-grade.** Intent signatures use shared symmetric
  HMAC (`INTENT_SECRET`, ephemeral per boot on the hosted demo); the demo agent
  is testnet-only and refuses tampered/expired/unknown intents, with no further
  spending policy.
- **Tests are offline; CI runs the same commands.** No live network proofs are
  rerun by `npm test`. Legacy contract IDs and detailed test-count history are
  in [docs/proofs.md](docs/proofs.md).

## Docs

- [docs/proofs.md](docs/proofs.md) — full proof tables, live examples, Step 2/3 details, seeded attestation details, legacy Soroban contract IDs, test-count history, screenshots.
- [docs/product.md](docs/product.md) — pricing hypothesis, market feedback, matching rules.
- [docs/development.md](docs/development.md) — commands, API, stack, tests, layout.
- [docs/operations.md](docs/operations.md) — auth, persistence, Render hosting, roadmap, licence.
