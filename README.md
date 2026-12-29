# SettleFlow — The invoice memo survives the bridge. Pay from Base, reconciled on Stellar.

When a crypto client pays wrong, SettleFlow helps you fix the books in one click.

**Live demo:** https://settleflow-stellar.onrender.com/?token=demo-merchant-token — **Testnet only. 4 completed trials, zero paying users, zero revenue.**

**Demo video:** https://youtu.be/QtpQXBwin6Y

## Problem

Stablecoin invoices become spreadsheet work when payments arrive partial, from another payer, with a wrong/missing memo or from another chain. SettleFlow deterministically matches **memo + asset + wallet** on Stellar testnet, tracks `UNPAID` / `PARTIAL` / `PAID` / `OVERPAID`, triages `UNMATCHED`, exports JSON/CSV/printable reports and can attest to Soroban. Wrong-memo and missing-memo cases get up to three deterministic resolutions; the merchant confirms one and an audit trail records it. No custody, no AI.

## Judge demo — three short steps

1. **Verify `SF-KTBXNV`:** open https://settleflow-stellar.onrender.com/?token=demo-merchant-token, find `SF-KTBXNV` (`PAID`) and click **Verify attestation on Stellar** (opens the record-payment tx `e5232f6f3064c51d88f2959b43356a6abb7836936f85d0a8d0c7e2b0d1cd7c9e`; canonical contract `CBKYCYPWWD73MBXB5ZD3UEUKTDV45JSB6SA5UTJUMPW546YWXL6E2HLT`, register tx `4cb73b37080eba4be32869a30e5be16a6c088ca473bfd5c8d7da2e92bf0156a8`, **18/18 MATCH**).
2. **Resolve `SF-NOPE99` → `SF-NOPE98`:** under **Unmatched payments**, open the **seeded copy** of real wrong-memo tx `b14f31e306e2e68c5dfea610e7a0ed22ebb8cc18befeb84e17a6c2a7d781eebe` (memo `SF-NOPE99`, 7 XLM); suggestions rank `SF-NOPE98` first (135 vs 55). If SF-NOPE98 already shows PAID, click Reset demo first. Confirm once for `PAID`, then **Reset demo** to restore the seeded state.
3. **Pay `SF-DMUSDC` with XLM:** open https://settleflow-stellar.onrender.com/pay/SF-DMUSDC?token=demo-sf-dmusdc and choose **XLM (auto-convert to USDC via testnet SDEX)** under **Pay with**. The page shows a live Horizon quote and `pathPaymentStrictReceive` instructions with `sendMax` via Varial (formerly Freighter).

## Key proof links

Proofs are testnet only; tables, run history, **Legacy Soroban contract** proofs and test counts are in [docs/proofs.md](docs/proofs.md).

| Proof | Result |
|---|---|
| **Canonical Soroban contract** (testnet) | `CBKYCYPWWD73MBXB5ZD3UEUKTDV45JSB6SA5UTJUMPW546YWXL6E2HLT` — deploy tx [`c9b38188fda7a2f4a6b8bb65fbe1194717e245d29c5ed0b2948961e5ea793cc1`](https://stellar.expert/explorer/testnet/tx/c9b38188fda7a2f4a6b8bb65fbe1194717e245d29c5ed0b2948961e5ea793cc1); `SF-KTBXNV` register tx [`4cb73b37080eba4be32869a30e5be16a6c088ca473bfd5c8d7da2e92bf0156a8`](https://stellar.expert/explorer/testnet/tx/4cb73b37080eba4be32869a30e5be16a6c088ca473bfd5c8d7da2e92bf0156a8); **18/18 MATCH** |
| **Horizon verification before attestation** | Backend independently re-fetches the Stellar transaction and operation on Horizon and verifies success/ledger, recipient, asset/issuer, amount and memo (plus CCTP mint hook and balance change) before `record_payment`; mismatch/failed/missing evidence blocks attestation, duplicate on-chain operations are rejected, and evidence (tx hash, ledger, operation id, checked fields, timestamp) is persisted. **Soroban remains a trusted-operator registry, not independent payment proof.** |
| **Offline suite** | `npm test` **640/640** passed, exit 0 |
| **Soroban contract tests** | `cargo test` **11/11** passed, exit 0 |
| **Live Stellar USDC matching** (test token) | **200/200** testnet payments passed |
| **CCTP V2 Base Sepolia → Stellar mints** | **20/20** live cases passed |
| **Fresh live batch (2026-12-24)** | **11/11** cases passed; Soroban read-back **30/30 MATCH** |
| **Exact XLM live proof (`SF-KTBXNV`)** | [`d65ba75e58fa4fbb786bc47c33c2dbad7d6b2d6f63c9c2a6e23d3778b9d0f795`](https://horizon-testnet.stellar.org/transactions/d65ba75e58fa4fbb786bc47c33c2dbad7d6b2d6f63c9c2a6e23d3778b9d0f795) |

## Real trial examples (role-only)

Role-only (permission **role only**; names/photos/customer labels private).

| Trial | Role | What they did | Result | Main feedback / fix | Conditional WTP |
|---|---|---|---|---|---|
| Trial 1 | Web3 developer/tester | Phone: `SF-T5ZUW2` Base→Stellar; `SF-ND4WMJ`, `SF-WRCDPB` | `PAID`; `PARTIAL→PAID`; `OVERPAID` | Phone Varial failed → manual copy-and-paste first, Base second; trustline/relayer fixes | $9–19/month |
| Trial 2 | Studio ops/agency manager | Phone: verified `SF-KTBXNV`; resolved `SF-NOPE99`→`SF-NOPE98`; `SF-ZXS887`; `SF-46UR82` | Verified; `PAID`; `PARTIAL→PAID`; `OVERPAID` | Mobile Varial failed → **SEP-7 was tried and removed from the buyer flow**; manual copy-and-paste first, Base second; desktop Varial extension; WalletConnect planned, not built (Reown blocked; not claimed as built) | $19/month if mobile connect smooth |
| Trial 3 | Ops / Finance Lead (crypto startup) | Laptop Varial extension: `SF-U8UMVR`, `SF-ZXTSMB`, `SF-MEZJEJ` | `PAID`, `PARTIAL→PAID`, `OVERPAID` | Desktop extension smooth; editable amount + dashboard wording fixes | $19/month |
| Trial 4 | Freelance developer / remote contractor | Base Sepolia→Stellar: `SF-RT5QFH`, `SF-MB2GVV`, `SF-Q7JM67` | `PAID`, mixed `PARTIAL→PAID`, `PAID` | Wanted live progress + upfront trustline warning → six-step progress + Base-card warning with issuer Copy button | **$5–9/month starter or pay-per-invoice**; **$19/month steep for a solo freelancer** |

`SF-Q7JM67` phone check decoded `web+stellar:pay` but opened no wallet; no SEP-7 proof.

## Customer and pricing hypothesis

SMEs, exporters, freelancers, agencies and payment providers reconciling stablecoin invoices. Pricing is an **unvalidated hypothesis**: **$5–9 starter**, **$19 ops**, **$49 scale**/month. Unpaid and unvalidated: stated WTP is not revenue; **zero paying users / zero revenue** remain.

## Tech stack

Stellar Horizon, Soroban (Rust), Base Sepolia CCTP V2, Node 24.11.0, Render, Neon Postgres persistence (one JSONB snapshot; local JSON), deterministic rules—not AI.

## How to run

Requires Node 24.11.0 (engines `>=22.12`) and Rust for contract tests.

```bash
npm ci
cp .env.example .env   # set MERCHANT_TOKENS; add DB/operator values and CROSSCHAIN_RELAYER_SECRET (env only, never commit)
npm start              # http://localhost:3000/?token=<your-token>; DEMO_SEED=1 seeds empty store
npm test               # offline Node suite
cargo test --manifest-path contracts/settlement-registry/Cargo.toml
```

CI runs `npm test` and `cargo test` without secrets. API and layout: [docs/development.md](docs/development.md).

## Honest limits

- **Testnet only; no traction.** 4 completed role-only trials, zero paying users, zero revenue; pricing is an unvalidated hypothesis; stated WTP is not revenue.
- **Wallet flows are partial.** Phone is manual copy-and-paste first, Base MetaMask second; desktop keeps the Varial extension. SEP-7 was tried and removed from the buyer flow (`web+stellar:pay` had no completed proof). WalletConnect is planned, not built (Reown blocked; not claimed as built).
- **Hosted new invoices are not attested.** No hosted operator secret or live writes; seeded `SF-KTBXNV` uses recorded proof, and `SF-NOPE99`→`SF-NOPE98` uses a seeded copy, not a new payment. Base CCTP needs an injected EVM wallet + relayer secret; missing USDC trustline blocks approve/burn.
- **Soroban attestation is not independent payment proof.** Before submitting `record_payment`, the backend independently verifies the payment transaction and operation on Horizon and persists the evidence; mismatches, failed transactions, missing verification and duplicate on-chain operations are blocked. The Soroban contract remains a trusted-operator registry (single operator auth), not a trustless payment oracle.
- **Simple auth and storage.** Bearer `MERCHANT_TOKENS`, private buyer tokens; no accounts/RBAC. Neon Postgres persistence is one JSONB snapshot (last-write-wins, not HA); **Reset demo** restores the seeded state for the default tenant only.
- **Deterministic and offline-tested.** Exact rules, not AI. USDC proofs use a testnet test token via SDEX (Circle faucet reCAPTCHA-blocked). `npm test` is offline; the 11/11 proof file was reconstructed read-only after a write crash, with no new transactions.

## Docs

- [docs/proofs.md](docs/proofs.md) — proof tables, live runs, trial records, legacy contracts, test history, screenshots.
- [docs/product.md](docs/product.md) — matching rules, market feedback, pricing.
- [docs/development.md](docs/development.md) — commands, API, stack, tests, layout.
- [docs/operations.md](docs/operations.md) — auth, persistence, hosting, roadmap, licence.
