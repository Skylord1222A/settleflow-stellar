# SettleFlow Intelligence — stablecoin invoice reconciliation on Stellar testnet

**Hook:** send a stablecoin to a merchant wallet with the invoice's memo code —
SettleFlow's deterministic watcher matches **memo + asset + wallet** on Stellar
testnet, accumulates partials from different payers, tracks `UNPAID` /
`PARTIAL` / `PAID` / `OVERPAID`, triages `UNMATCHED` payments, and exports
settlement reports (JSON / CSV / printable HTML). No AI, no custody — exact
rules and an on-chain attestation log.

## Judge in 30 seconds

| What | Link |
|---|---|
| **Live demo** (Render free tier; may cold-start after ~15 min idle) | **https://settleflow-stellar.onrender.com** |
| Health check | https://settleflow-stellar.onrender.com/api/health |
| Demo dashboard (8 seeded testnet proof invoices) | https://settleflow-stellar.onrender.com/?token=demo-merchant-token |
| Demo buyer payment page (`SF-KTBXNV`) | https://settleflow-stellar.onrender.com/pay/SF-KTBXNV?token=demo-sf-ktbxnv |
| Settlement report (printable HTML) | https://settleflow-stellar.onrender.com/report.html?token=demo-merchant-token |
| Machine-readable report | https://settleflow-stellar.onrender.com/api/report.json?token=demo-merchant-token · https://settleflow-stellar.onrender.com/api/report.csv?token=demo-merchant-token |
| Pricing hypothesis (labelled unvalidated) | https://settleflow-stellar.onrender.com/pricing |
| **CCTP V2 proofs** (3 live cases + 20 live cases) | `proofs/crosschain.json` · `proofs/crosschain2.json` |
| **CCTP V2 API** | `POST /api/crosschain/process` and buyer-token routes `POST /api/pay/:memo/base/prepare` · `POST /api/pay/:memo/base/process` — see [CCTP V2 hook, judge, API](#cctp-v2-cross-chain-hook-judge-api) |
| **Pay from Base (Phase 4)** | `pay.html` browser-wallet flow on Base Sepolia USDC via CCTP V2 with fee-aware burn plan, step progress and localStorage resume; offline mocked tests only — no live browser-wallet Base burn claimed yet |
| **Real merchants + durable storage (Phase 5)** | one active private bearer token per merchant tenant via secret `MERCHANT_TOKENS`; tenant isolation tested; optional **Neon Free Postgres** snapshot persistence (`pg`, secret `DATABASE_URL`, $0 plan) with local JSON fallback — offline-tested with a fake pool, no live Neon database connected yet; hosted demo stays ephemeral until `DATABASE_URL` is added in Render secret env |
| **Soroban contract** (single-operator constructor-auth contract, testnet) | `CCYBJFS33DTS76PDO6EXMBNETO34W6H4P2CRNXXRIDE5SNCD73P53A2B` — [Stellar Expert testnet](https://stellar.expert/explorer/testnet/contract/CCYBJFS33DTS76PDO6EXMBNETO34W6H4P2CRNXXRIDE5SNCD73P53A2B) |
| Soroban deploy tx (testnet) | [`2edf4c02ddacd3ffbdb3abac95dc6558478153ed43b1cfd55e80dbed6e062f9a`](https://stellar.expert/explorer/testnet/tx/2edf4c02ddacd3ffbdb3abac95dc6558478153ed43b1cfd55e80dbed6e062f9a) |
| **Auto-attestation (Phase 3)** | new invoices registered and matched payments attested by the watcher when `SOROBAN_OPERATOR_SECRET` is set; idempotent receipts, retries, "Verify on Stellar" links on dashboard + buyer page (hosted demo has no operator key, so writes stay disabled there) |
| **Legacy Soroban contract** (superseded no-auth `CDZ3…QUEE`, historical proofs only) | `CDZ3QBNDYO62IMO2H5KRNVRBUCKRE5RQUN4NWPUAL3AVI2L7QFDQQUEE` — see `proofs/soroban-deploy-legacy-cdz3.json` · `proofs/onchain-registry-legacy-cdz3.json` |
| Legacy auth-contract instance (superseded `CAON…JZBE`, historical proofs only) | `CAONRI7T4OWNLTRFBG6YMIVI2MGR3SWC7YUIGZGYQIYRXOQFAYULJZBE` — see `proofs/soroban-deploy-legacy-caon.json` · `proofs/onchain-registry-legacy-caon.json` |
| Legacy constructor-auth instance (superseded `CAPQW…TQH7`, historical proofs only) | `CAPQW7G5QAXRBEKMZHEYDCCICWHOYI6IWZDXKUCZI3SDZ7CBGXSDTQH7` — see `proofs/soroban-deploy-legacy-capq.json` · `proofs/onchain-registry-legacy-capq.json` |
| Legacy Soroban deploy tx (no-auth, superseded) | [`e5bfa12972445fece4acac08ab96bcc6cfdaeb5fbd0b89e92c089b2de645e25c`](https://stellar.expert/explorer/testnet/tx/e5bfa12972445fece4acac08ab96bcc6cfdaeb5fbd0b89e92c089b2de645e25c) |
| Real exact-payment tx (testnet, XLM) | [`d65ba75e58fa4fbb786bc47c33c2dbad7d6b2d6f63c9c2a6e23d3778b9d0f795`](https://horizon-testnet.stellar.org/transactions/d65ba75e58fa4fbb786bc47c33c2dbad7d6b2d6f63c9c2a6e23d3778b9d0f795) |

**Testnet only. No mainnet. No real funds. Zero users. Zero revenue.**

## Final proof table — true numbers, all Stellar testnet (offline/simulated marked)

| Proof | Result | Honest label | Evidence |
|---|---|---|---|
| **Live USDC acquisition** (testnet SDEX self-swap, XLM → 20 USDC, `pathPaymentStrictReceive`, path `[]`) | **SUCCESS** — quote `9.4416590 XLM → 20 USDC`, sendMax `9.9137420`, spent **`9.4420166` XLM** (incl. fee), USDC **`0.0000000 → 20.0000000`** — tx `d2f673a355e514c08cfdba0586327c14540d80ffdf37609d7e67423c11840828` | **testnet USDC (test token, acquired via testnet SDEX after Circle faucet reCAPTCHA failure)** | `proofs/usdc-sdex-acquire.json`, `proofs/usdc-sdex-quote.json` |
| **Live USDC payment matching** — exact → `PAID`, partial → `PARTIAL`, wrong memo → `UNMATCHED` | **3/3 passed** (2026-12-23) — txs `41de525aa329d18aa405f99f4e77235c31e2d55d2eb0b34f53c6277fd506a3da`, `3750d40bab2de9d6ddbf3d36c9fb35ca55f2faf1f822c5d3bc9ea126e9357fe8`, `72c846be3084c0f8aac0b86b936c10a78c404281e43302537e59b4320f849dfa` | **testnet USDC (test token, acquired via testnet SDEX after Circle faucet reCAPTCHA failure)** | `proofs/usdc-proof-cases.json` |
| **Live volume run — 100 testnet USDC payments** (0.05–0.10 each; `PAID` 50 / `PARTIAL` 20 / `OVERPAID` 15 / `UNMATCHED` 15) | **100/100 passed** — spent **`7.6715741` USDC** (PAYER1 `36.3000000 → 28.6284259`); all 100 tx hashes in proof file | **testnet USDC (test token, acquired via testnet SDEX after Circle faucet reCAPTCHA failure)** | `proofs/volume-run.json` |
| **Live volume run 2 — 200 testnet USDC payments** (0.05–0.09 each; exact 80 / multi-wallet 20 / partial 40 / over 30 / wrong-memo 30) | **200/200 passed** (2026-12-23) — `PAID` 100 / `PARTIAL` 40 / `OVERPAID` 30 / `UNMATCHED` 30; **200 distinct txs**; spent **`14.1487061` USDC** (PAYER1 `28.5443243 → 14.3956182`); re-scan added 0 duplicate payments; e.g. exact tx `ca83d3d34d9891b0f7f38873fed63da50ef72a1ddbcdc8c078016302b3718db5`, wrong-memo tx `3c2c9558c93017ad25760a35235fab4834f0c92ec69fc30f2e31bc18036858ee`; all 200 tx hashes in proof file | **testnet USDC (test token, acquired via testnet SDEX after Circle faucet reCAPTCHA failure)** | `proofs/volume2.json` |
| **Simulated volume — 1000 engine cases** (exact 150 / partial 150 / over 150 / under 150 / wrong-memo 150 / duplicate 150 / multi-wallet 100) | **1000/1000 passed, 0 failures** | **simulated** (offline engine, seeded, no network) | `proofs/volume-run.json` |
| **Any-asset path-convert — 10 live cases** (buyer holds **XLM only**; live Horizon strict-receive quote; `pathPaymentStrictReceive` with memo converts XLM → exact USDC on testnet SDEX) | **10/10 passed** — `PAID` 6 / `PARTIAL` 2 / `UNMATCHED` 2; spent `1.8650976` XLM, delivered `3.95` USDC; e.g. tx `990481f0e36ac98ef3a7d0b96147736cb1413bec1675e251fb69cfe29fde188f`; all 10 tx hashes in proof file | **testnet USDC (test token via SDEX)** delivered, paid from **XLM (native, testnet)** | `proofs/path-convert.json` |
| **Agent auto-pay + private link — 10 live end-to-end cases** (private token → signed HMAC intent → demo agent verifies + pays → watcher reconciles) | **10/10 passed** — `PAID` 6 (5 USDC via XLM path, 1 XLM direct) / `PARTIAL` 2 / `UNMATCHED` 2; all 10 intent signatures verified; privacy enforced; spent `3.1637874` XLM; e.g. tx `860895ecf7778cfd974e7fe7340ba6316110632d74ffc9129e6631c0b47e3116`; all 10 tx hashes in proof file | **testnet USDC (test token via SDEX)** + **XLM (native, testnet)** | `proofs/agent-pay.json` |
| **CCTP V2 cross-chain invoices — 3 live cases** (Base Sepolia USDC `depositForBurnWithHook` domain 27 → Circle `iris-api-sandbox` attestation → Stellar testnet `CctpForwarder.mint_and_forward`) | **3/3 passed** (2026-12-23) — exact → `PAID` (burn `0x81545612ad8112247573260ce65ed526992e58233986607d42c7239cc0779ac2`, mint `a3d6b73ebbd7dc49a054beee716fd0fa733c2bcd205fda8a951c63c7d8e53ea3`, 0.99987 USDC net after 130-unit fee); partial → `PARTIAL` (burn `0xd8ec4716c598a2a30da0aef09293fab48382b9817e4721fa0a67b1f90e06093b`, mint `c00efbe6cea86d63182f87dbcf785d8f05f258cb238ce4f1e86790fadcbcc4ea`, 0.499935 of 0.7); wrong memo → `UNMATCHED` (invoice `SF-SXJU25`, sent `SF-WRNG99`; burn `0x4966963adfe4b9589cbdd31e036b5a78c81885651016b793f4fa5531cafb34bf`, mint `5997e59acad7777ce505afd30008e83fa196a41b3acae248a460b1d70c7a3f83`); duplicate burn-hash processing was a no-op in all 3 cases | **Base Sepolia testnet USDC burned → Stellar testnet USDC minted (testnet only)** | `proofs/crosschain.json` |
| **CCTP V2 cross-chain volume 2 — 20 live cases** (Base Sepolia USDC `depositForBurnWithHook` domain 27 → Circle `iris-api-sandbox` attestation → Stellar `CctpForwarder.mint_and_forward`; exact 8 / partial 4 / over 4 / wrong-memo 4) | **20/20 passed** (2026-12-23) — **`PAID` 8 / `PARTIAL` 4 / `OVERPAID` 4 / `UNMATCHED` 4**; **20 distinct Base burns + 20 distinct Stellar mints**; burned **`1,450,000` units = `1.450000` USDC** (fast fee 1.3 bps = 180 units total, net minted `1,449,820` units = `1.449820` USDC); wrong memos `SF-WRONGQ/R/S/T` stayed `UNMATCHED` (invoices `UNPAID`); duplicate re-processing no-op in all 20; e.g. exact case 0 burn `0xf595b181fd6d82facac113a773dd8c6cbe1e043373acedf02514300ea7442708` → mint `a795d3eedf865820d0caff11d307e616300990796b25b237e7517e65d59b7258`, wrong-memo case 16 burn `0x2a1982816b9b763e0ed58ac6accfd348e4e66c4e0cab8404842cca19d9a8579d` → mint `428ff32c2d5a95504e07e2d4fa8b5c4eafcc772f384e1905b21d9302c79e780f`; all 20 burn+mint hashes in proof file | **Base Sepolia testnet USDC burned → Stellar testnet USDC minted (testnet only)** | `proofs/crosschain2.json` |
| **Live XLM payment matching** through the real Horizon watcher | **7/7 passed** | **Stellar TESTNET**, asset **XLM (native)** — labelled XLM, not USDC | `proofs/proof-cases.json` |
| **Soroban on-chain attestation** read-back (`SF-KTBXNV`, single-operator constructor-auth contract) | **18/18 MATCH** — includes trusted-operator auth, duplicate attestation rejected, unauthorized operator rejected, state unchanged after rejections | **Soroban TESTNET** | `proofs/onchain-registry.json` |
| **Soroban contract unit tests** (`cargo test`, 8 tests) | **8/8 passed** — trusted-operator constructor, operator-only writes (merchant stored without signature), attacker with own signature rejected on every write, duplicate operation/tx rejected, multi-op one tx counts, legacy fallback rejected | offline Rust tests + wasm build | `contracts/settlement-registry/src/lib.rs` |
| **Seeded demo invoices** | **8 invoices** (10 payments, 2 unmatched) — seeded proof state, not live | TESTNET proof state | `seed/demo-store.json` |
| `test/hard100.test.js` — hard tests round 2 | **100/100 passed, exit 0** | offline, no network | `test/hard100.test.js` |
| `test/hard200.test.js` — hard tests round 3 | **200/200 passed, exit 0** | offline, no network | `test/hard200.test.js` |
| Hard suite stress — **hard + hard100 + hard200 = 309 tests, ×50 consecutive runs** (earlier baseline before 2026-12-23 auth/persistence edits; not rerun in this pass) | **50/50 runs passed, 309/309 each, 0 failures, exit 0** (historical) | offline, no network | `test/hard*.test.js` |
| `test/agent.test.js` — any-asset payment / agent link | **16/16 passed, exit 0** | offline, no network | `test/agent.test.js` |
| `test/agentpay.test.js` — agent auto-pay / private link | **16/16 passed, exit 0** | offline, no network | `test/agentpay.test.js` |
| `test/crosschain.test.js` — CCTP V2 cross-chain settlement | **17/17 passed, exit 0** | offline, no network | `test/crosschain.test.js` |
| `test/base-pay.test.js` — Pay from Base (Phase 4): fee gross-up, plan/calldata, token-gated buyer endpoints, burn ownership, pay.html wallet/progress/resume | **28/28 passed, exit 0** | offline, mocked EIP-1193 wallet/Base RPC/server endpoints — no live browser-wallet burn claimed | `test/base-pay.test.js` |
| `test/endpoints.test.js` — endpoint audit + regressions | **17/17 passed, exit 0** | offline, no network | `test/endpoints.test.js` |
| `test/volume2.test.js` — Volume 2 planners + simulations | **4/4 passed, exit 0** | offline, no network | `test/volume2.test.js` |
| `test/dedup-identity.test.js` — operation-id/paging-token dedup | **6/6 passed, exit 0** | offline, no network | `test/dedup-identity.test.js` |
| `test/auth-persistence.test.js` — merchant token auth + tenant isolation + atomic persistence/recovery | **25/25 passed, exit 0** | offline, no network | `test/auth-persistence.test.js` |
| `test/merchant-pg.test.js` — Phase 5: one active token per merchant tenant, ordered Postgres snapshot queue, redeploy simulation, HTTP wait/fail-closed on 503 | **9/9 passed, exit 0** | offline, fake `pg` pool + ephemeral server — no live Neon database claimed | `test/merchant-pg.test.js` |
| `test/freighter.test.js` — Freighter pay-button flow (Prepare/Submit API + pay-page UI) | **19/19 passed, exit 0** | offline, mocked wallet/Horizon | `test/freighter.test.js` |
| `test/attestation.test.js` — auto-attestation, watcher sync, retries, verify links | **23/23 passed, exit 0** | offline, mocked Soroban invoke | `test/attestation.test.js` |
| **Full suite — total** (`npm test`: 512 baseline + 9 Phase 5) | **521/521 passed, 0 failed, exit 0** | offline, no network | `npm test` |

**Honest USDC line:** the Circle testnet faucet is gated by Google reCAPTCHA
(`RECAPTCHA_ERROR` — exact response in `proofs/circle-faucet-attempt.json`),
so the 20 testnet USDC used for the live proofs were acquired on the
**testnet SDEX** (XLM/USDC orderbook, issuer `GBBD47…FLA5`) with a
`pathPaymentStrictReceive` self-swap on 2026-12-23: quote `9.4416590 XLM →
20 USDC` (direct path, no intermediaries), sendMax `9.9137420` (quote × 1.05
rounded up), actual spend **`9.4420166 XLM`** including the fee, USDC balance
**`0.0000000 → 20.0000000`** — tx
`d2f673a355e514c08cfdba0586327c14540d80ffdf37609d7e67423c11840828`. The USDC
used is a **test token on Stellar testnet only** — no mainnet, no real funds,
no value. The three live USDC cases (exact `PAID`, partial `PARTIAL`, wrong
memo `UNMATCHED`) each spent a small amount (3.7 USDC total, well under the 20
acquired) and were ingested through the real Horizon watcher and asserted
against the matching engine. The XLM proofs below remain labelled XLM.

**CCTP V2 cross-chain line:** the 3 live CCTP cases burned **Base Sepolia
testnet USDC** (Circle test token, 6 decimals) via `depositForBurnWithHook`
with destination domain **27**, `mintRecipient` and `destinationCaller` both
set to Stellar testnet `CctpForwarder`
`CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ`, and hook data
`24 zero magic + version 0 + len + merchant G strkey + trailing SF-XXXXXX
memo`. The server fetched the Circle **sandbox** attestation, parsed the raw
CCTP V2 message and hook memo, invoked `CctpForwarder.mint_and_forward` on
Stellar testnet, and reconciled by burn tx hash. Fast transfers deducted 1.3
bps (130/65/26 units) so the exact invoice was sized to the **net** minted
amount (`0.99987`); the partial credited `0.499935` of `0.7`; the wrong memo
(`SF-WRNG99` vs invoice `SF-SXJU25`) stayed `UNMATCHED`. Re-processing each
burn hash was a no-op (exactly-once). Testnet only — no mainnet, no real funds.

**CCTP V2 cross-chain volume 2 line:** 20 more live cases ran on 2026-12-23,
burning `1.450000` Base Sepolia testnet USDC (balance `18.300000 → 16.850000`;
ETH before `9997511764741087` wei, after `9983228189218328` wei, all 20 burn
receipts `status=success`) and minting `1.449820` Stellar testnet USDC after
fast fees (`180` units total). The reconciled mix was `PAID` 8, `PARTIAL` 4,
`OVERPAID` 4, `UNMATCHED` 4; the 4 wrong-memo cases sent
`SF-WRONGQ/R/S/T` and left their invoices `UNPAID`. Every burn hash was
reprocessed as a duplicate no-op. Honest recovery note: the first runner hit
its own assertion-field bug (`creditedAmount` vs `amount`) after mints for
cases 0–3 had already landed; the runner was fixed and those four on-chain
mints were recovered from Stellar (verified by exact message equality), while
cases 4–19 were processed normally — **no burn was re-sent and no mint was
re-executed**. Details in `proofs/crosschain2.json`.

## CCTP V2 cross-chain hook, judge, API

**Hook (Base Sepolia → Stellar testnet).** A buyer pays a Stellar-testnet
invoice from Base Sepolia USDC by calling
`TokenMessengerV2.depositForBurnWithHook` on Base Sepolia (domain **6**,
chain id **84532**) with destination domain **27** (Stellar), `mintRecipient`
and `destinationCaller` both set to the Stellar testnet `CctpForwarder`
`CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ`, and hook data:

```
24 zero bytes (magic) || uint32 BE version (0) || uint32 BE recipient length
|| UTF-8 Stellar G... merchant strkey || trailing UTF-8 SF-XXXXXX invoice memo
```

A G-address plus memo is a 97-byte hook. Base Sepolia contracts used by the
proof runs: `TokenMessengerV2`
`0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA`, USDC
`0x036CbD53842c5426634e7929541eC2318f3dCF7e`; Stellar testnet
`TokenMessengerMinter`
`CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP`. The server fetches
the Circle **sandbox** attestation
(`https://iris-api-sandbox.circle.com/v2/messages/6?transactionHash=0x…`),
parses the raw CCTP V2 message + `BurnMessageV2`, calls
`CctpForwarder.mint_and_forward`, credits the **net minted** amount (after the
fast fee) against the memo's invoice, and reconciles exactly once using the
Base burn tx hash as the canonical `txId` (re-processing a burn hash is a
no-op).

**Judge.** Live evidence is in `proofs/crosschain.json` (3/3 cases: exact
`PAID`, partial `PARTIAL`, wrong memo `UNMATCHED`) and
`proofs/crosschain2.json` (20/20 cases: `PAID` 8 / `PARTIAL` 4 / `OVERPAID` 4
/ `UNMATCHED` 4); every burn and Stellar mint hash is recorded in those proof
files. Offline verification: `npm test` (or
`node --test test/crosschain.test.js` — 17/17). A fresh **live** run needs
Base Sepolia ETH/USDC and a relayer secret in `.env`; no secrets are committed.

**API.** `POST /api/crosschain/process` with JSON body
`{"burnTxHash":"0x<64-hex Base transaction hash>"}`. Responses: `201` first
processing with `{ok, duplicate:false, txId, status, invoiceMemo, memo,
forwardRecipient, amount, burnAmountCanonical, feeExecutedCanonical,
netCanonical, mintTxHash, mintLedger, attestationStatus, irisAttempts}`;
`200` for a duplicate burn hash with `{ok, duplicate:true, txId, status,
invoiceMemo}`; `400` malformed body/hash or invalid hook/domain/routing;
`503` when `CROSSCHAIN_RELAYER_SECRET` is not configured; `502` for upstream
attestation/Stellar errors. Configuration: `CROSSCHAIN_IRIS_URL` (default
sandbox), `CCTP_FORWARDER_CONTRACT_ID` (default forwarder above), and
`CROSSCHAIN_RELAYER_SECRET` (server-side Stellar relayer secret; required for
live minting). The route requires a valid merchant token like the other
merchant API routes and is scoped to the token's tenant — see
[Merchant auth, tenant isolation & persistence](#merchant-auth-tenant-isolation--persistence).

**Pay from Base (Phase 4 — `pay.html` browser wallet).** A buyer with an
injected EIP-1193 EVM wallet (e.g. MetaMask) on **Base Sepolia** sees a "Pay
from Base Sepolia (USDC)" card on `pay.html` for full USDC invoices. The flow
reuses `server/crosschain.js`:

1. `POST /api/pay/:memo/base/prepare?token=<invoice private token>` (no
   merchant token; private token required) validates the invoice remainder,
   fetches Circle's sandbox **fast** fee quote
   (`/v2/burn/USDC/fees/6/27`, 1.3 bps), **grosses up** the burn amount so the
   net minted amount after the protocol fee equals the invoice's exact
   remaining amount, and returns the `approve` + `depositForBurnWithHook`
   calldata, fee fields and hook. Because Base USDC has 6 decimals, a
   remainder with a non-zero 7th decimal is rejected with `400
   UNSUPPORTED_PRECISION` instead of leaving the invoice `PARTIAL`; already
   settled invoices return `409 ALREADY_SETTLED` and XLM invoices return `400
   UNSUPPORTED_ASSET`.
2. The page connects the wallet, switches/adds Base Sepolia (`0x14a34`),
   checks Base USDC `balanceOf`/`allowance`, sends `approve` only when
   needed, waits for the Base receipt via `https://sepolia.base.org`, then
   sends the burn with the exact invoice hook. Progress is shown as four
   steps (wallet → approve → burn → attestation/Stellar mint).
3. Immediately after the burn hash is returned, the page stores it in
   `localStorage` keyed by invoice memo. It polls the burn receipt and calls
   `POST /api/pay/:memo/base/process?token=…` with `{burnTxHash}`. The server
   reuses `processCrosschainBurn` (same Iris attestation + Stellar
   `mint_and_forward`), but enforces the invoice's own memo + receiving wallet
   on the burn (including duplicates), so a private-token holder cannot claim
   another invoice's burn. Processing is idempotent by burn hash and
   concurrent retries for the same scope share one in-flight promise.
4. If the page is closed, the process endpoint fails, or the burn receipt is
   not yet confirmed, the saved burn hash remains; "Resume interrupted
   payment" appears and finishes receipt polling + processing without
   sending a second burn (or needing the wallet to be connected). A reverted
   burn clears the saved entry and never calls process.

`process` still requires the server's `CROSSCHAIN_RELAYER_SECRET` (returns
`503` when unset) and the private invoice token; missing/wrong tokens return
`403`. The Phase 4 flow is **offline tested only** (`test/base-pay.test.js`,
28/28, mocked wallet/Base RPC/Iris): **no live browser-wallet Base Sepolia
burn has been executed or claimed here** — the live CCTP proof files above
come from the script-driven runs, not this browser flow.

## Real examples — live Stellar testnet transactions

Every row is a real submitted Stellar **testnet** transaction, ingested by the
real Horizon watcher (`scanWallets`) and asserted against the matching engine.
USDC rows are labelled **testnet USDC (test token, acquired via testnet SDEX
after Circle faucet reCAPTCHA failure)**; XLM rows are labelled XLM.
Machine-readable records: `proofs/usdc-proof-cases.json`,
`proofs/usdc-sdex-acquire.json` (USDC), `proofs/proof-cases.json` (XLM).

| # | Real example (testnet) | Asset | Engine result | Tx hash(es) |
|---|---|---|---|---|
| U-S | SDEX self-swap: PAYER1 XLM → 20 USDC (`pathPaymentStrictReceive`, path `[]`) | **testnet USDC (test token, acquired via testnet SDEX after Circle faucet reCAPTCHA failure)** | acquired 20 USDC for `9.4420166` XLM | `d2f673a355e514c08cfdba0586327c14540d80ffdf37609d7e67423c11840828` |
| U1 | Exact payment, correct memo (2.0 of 2.0) | **testnet USDC (test token, acquired via testnet SDEX after Circle faucet reCAPTCHA failure)** | `PAID` (2.0 USDC received, 1 payment) | `41de525aa329d18aa405f99f4e77235c31e2d55d2eb0b34f53c6277fd506a3da` |
| U2 | Partial payment (1.2 of 3.0) | **testnet USDC (test token, acquired via testnet SDEX after Circle faucet reCAPTCHA failure)** | `PARTIAL` | `3750d40bab2de9d6ddbf3d36c9fb35ca55f2faf1f822c5d3bc9ea126e9357fe8` |
| U3 | Wrong memo (right wallet + asset) | **testnet USDC (test token, acquired via testnet SDEX after Circle faucet reCAPTCHA failure)** | `UNMATCHED`, invoice stays `UNPAID` | `72c846be3084c0f8aac0b86b936c10a78c404281e43302537e59b4320f849dfa` |
| PC-1 | **Any-asset path payment**: buyer holds XLM only; Horizon quote `0.1416441 XLM → 0.3 USDC`, `pathPaymentStrictReceive` (sendMax `0.1487277`, direct SDEX path) with the invoice memo — the watcher reconciles the USDC invoice to `PAID` | **XLM (native, testnet) → testnet USDC (test token via SDEX)** | `PAID` (0.3 USDC delivered) | `990481f0e36ac98ef3a7d0b96147736cb1413bec1675e251fb69cfe29fde188f` |
| AP-1 | **Agent auto-pay**: demo agent fetched the **signed intent** for a private invoice link (HMAC-SHA256 verified), paid `0.3 USDC` via XLM→USDC path conversion; server watcher reconciled `PAID` | **XLM (native, testnet) → testnet USDC (test token via SDEX)** | `PAID` (0.3 USDC delivered, intent verified) | `860895ecf7778cfd974e7fe7340ba6316110632d74ffc9129e6631c0b47e3116` |
| AP-2 | **Agent auto-pay, XLM invoice**: signed intent (op `payment`), agent paid `1.0 XLM` directly with the invoice memo | **XLM (native, testnet)** | `PAID` (1.0 XLM delivered, intent verified) | `066ef78698ffff5ce93dd81f208c0819dbf7c47c123baa99481857bd009ffb46` |
| 1 | Exact payment, correct memo (`SF-KTBXNV`, 5.0) | **XLM (native, testnet)** | `PAID` (5.0 received, 1 payment) | `d65ba75e58fa4fbb786bc47c33c2dbad7d6b2d6f63c9c2a6e23d3778b9d0f795` |
| 2 | Partial ×2 from different payers, then completion (7/8 → 8/8) | **XLM (native, testnet)** | `PARTIAL` 7/8 → `PAID` 8/8, 3 payments, 2 payers | `1673d9bdd3165aacd9b0287247304cb514120c9db5f74b633514a07321873cd3`, `49466b8ebd380a2d0867eede937beef0f8da291129c494fe4de9fc4cb6c447fe`, `ddd377e5eec4383e11403c840c424cd75b5531facae9577bdb6400295645e840` |
| 3 | Under-payment (9.9999999 of 10.0) | **XLM (native, testnet)** | `PARTIAL` | `8edb05ef49cd96c05e3fe802454d44e23c292b48b46ba822c4aaa543d0c71a1e` |
| 4 | Over-payment (2.0000001 of 2.0) | **XLM (native, testnet)** | `OVERPAID` | `a757cf4bc80f68672e87dc65cf40ba4f8ddeb1a7b5fc9a86939a662ce1eff209` |
| 5 | Duplicate tx re-observed from Horizon (cursor rewind + re-scan) | **XLM (native, testnet)** | counted once — state unchanged, 1 duplicate skipped | `26db38ef26c4c6be771baeddbac8838670a95a04268dd9e7597f80ea51a2237a` |
| 6 | Wrong memo (right wallet + asset) | **XLM (native, testnet)** | `UNMATCHED`, invoice stays `UNPAID` | `b14f31e306e2e68c5dfea610e7a0ed22ebb8cc18befeb84e17a6c2a7d781eebe` |
| 7 | Multi-wallet: invoice-A memo paid to wallet B, then correct memo to B | **XLM (native, testnet)** | A stays `UNPAID`, first tx `UNMATCHED`; B `PAID` | `76c5069dcb5f60c673fd3352c5cbf38bcd4d947fd263baa491df1a93d140939f`, `f6041ff8fc9c27737b13292a1dbd0bff5ee068ef8f924394fa7218c6bcb7bd58` |
| 8 | Soroban attestation of `SF-KTBXNV` on the constructor-auth contract (register invoice, record payment, commit invoice + report hashes, negative duplicate/unauthorized checks) | **XLM (native, testnet) + Soroban testnet** | read back **18/18 MATCH** (invoice hash `e1ebad15…ffb3`, report hash `c5d761a2…7851`) | `b26d12f024fc2d06e134872dbcc2002bc4dc0655a53d6f998971399bbe2ea093`, `cf6c5d82209e5c90adbff0f8ae94d11564b46dc9e03eff7ad6ed71d749f56f58`, `c1c1ce4f609c5e88bbc8e88f436bc9fe3312ac37e116e55f0c6e1d6e2c8aa579`, `15d94a557c2d71ae07306bc552c4e37d3a0be1108ee31fa442696e8ccf5ad7bd` |

## Who pays — pricing hypothesis ($19 / $49), zero users, zero revenue

| Tier | Price (hypothesis) | Status |
|---|---|---|
| Customer / Solo | **$19 / month** | **Unvalidated hypothesis** — nobody has paid |
| Business | **$49 / month** | **Unvalidated hypothesis** — nobody has paid |

**Zero users. Zero revenue.** Nobody has signed up, nobody has paid $19 or $49,
and no merchant has processed a real invoice. The `/pricing` page exists to
state the hypothesis honestly and labels it **unvalidated** on the page and in
the settlement report. $19/$49 are guesses, not validated market prices.

### Market feedback — 5 role-only replies (stated WTP, not revenue or users)

Five informal conversations about the $19/month hypothesis, kept role-only with
names redacted. These are **stated willingness-to-pay reactions**, not payments,
signups, or traction: zero users and zero revenue remain.

| Reply | Role (from context) | Stated reaction to $19/month | Requests / blockers | Evidence |
|---|---|---|---|---|
| 1 | Merchant handling small/medium invoices and exchange payouts | **Conditional yes** — "$19/month feels fair once I'm doing steady volume" | Configurable fee tolerance (e.g. ±$1 auto-close) for exchange withdrawals/missing memos; custom logo/branding on invoices | [feedback-1.jpg](evidence/settleflow-feedback/feedback-1.jpg) |
| 2 | Merchant billing in Naira terms | **No at $19 as-is** — over ₦30k/month; would test 1 invoice first | Cheaper starter tier (~$5–$7/month), pay-per-invoice, or Naira-equivalent tracking at payment time | [feedback-2.jpg](evidence/settleflow-feedback/feedback-2.jpg) |
| 3 | Ops/bookkeeping team | **No at $19 for status tags alone**; **$19 is "cheap for an ops team"** once bookkeeping features exist | Clean CSV/PDF invoice + tx-hash proof export, graceful overpayment/wrong-memo handling, Slack/email webhook on settlement; otherwise sticks with Request Finance/shared sheet | [feedback-3.jpg](evidence/settleflow-feedback/feedback-3.jpg) |
| 4 | Multi-chain agency | **Conditional yes** — "$19/month is an easy yes" if the flow is clean and clients need no unusual wallet steps | No chain/asset lock-in: clients also pay on Base or Solana, otherwise half the invoices stay in a spreadsheet | [feedback-4.jpg](evidence/settleflow-feedback/feedback-4.jpg) |
| 5 | Low-volume crypto merchant/freelancer (3–6 invoices/month) | **No at $19 as-is** — flat $19 feels steep vs a free Stellar Expert check | Free up to 5 invoices, ~$5–$9/month, or a tiny % per settled invoice | [feedback-5.jpg](evidence/settleflow-feedback/feedback-5.jpg) |

**Summary of stated WTP (n=5):** **2 conditional $19/month yes** (replies 1 and
4); **3 price-sensitive / no at $19 as-is** (replies 2, 3 and 5). Two of those
three explicitly ask for **$5–$9/month**-style lower tiers or usage-based
pricing (replies 2 and 5: ~$5–$7, $5–$9, pay-per-invoice or % per settled
invoice); reply 3 does not name a lower price but gates $19 on CSV/PDF +
tx-hash exports, memo-error recovery and webhooks. Recurring requests:
**fee tolerance, custom branding, CSV/PDF exports, webhooks, and cross-chain
(Base/Solana) support**. Stated WTP is not revenue, signups, or usage.

## How it works — matching, status, reports

A payment matches an invoice iff **all three** hold (deterministic, no AI):

1. payment recipient `to` = the invoice's receiving wallet
2. payment memo = the invoice memo code (`SF-XXXXXX`, 6-char unambiguous alphabet)
3. payment asset = the invoice asset — **USDC with the exact testnet issuer**
   (`GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`) or **native XLM**

Rules and statuses:

- **Duplicate payment operations** are counted **once** by operation id /
  paging token, no matter how often the watcher re-observes them (cursors +
  operation identity dedup, idempotent polls). **Two payment operations in one
  Stellar transaction both count**; the transaction hash remains the public
  `txId` for reporting and legacy records without operation identity fall back
  to txId dedup.
- **Partial payments from different payers accumulate** toward the invoice total.
- Invoice statuses: **`UNPAID`** / **`PARTIAL`** / **`PAID`** / **`OVERPAID`**.
- Payments that match nothing are kept as **`UNMATCHED`** for triage.
- Amounts are exact decimal strings handled as BigInt stroops (7 decimals) —
  no floats in the money path.

**Any-asset invoice payment (innovation):** a buyer who holds **only XLM** can
pay a **USDC** invoice. The buyer `/pay` page (or an agent via the JSON
invoice link) chooses **XLM or USDC**; SettleFlow quotes the live Horizon
strict-receive path (`/paths/strict-receive`, native XLM → destination USDC on
testnet SDEX) and returns exact instructions: `pathPaymentStrictReceive` with
`sendMax` = quote × 1.05 **rounded UP**, the exact destination USDC amount,
and the invoice memo. No USDC trustline is needed on the buyer side. The
Horizon watcher normalizes the delivered `path_payment_strict_receive` USDC
payment and the deterministic matcher reconciles the invoice — exact → `PAID`,
under → `PARTIAL`, wrong memo → `UNMATCHED` — exactly like a direct USDC
payment (proven live, see the path-convert proof rows).

**Agent auto-pay with signed intents + private invoice links (innovation 2):**

- **Private invoice link:** every invoice gets a random private token at
  creation. The public buyer view (`GET /api/pay/:memo`, `/pay/SF-XXXXXX`)
  shows **memo + status only**; amount, customer and wallet are hidden until
  the token is supplied (`/pay/SF-XXXXXX?token=…`, `?token=` on the API).
  The merchant receives `privateToken` + `privatePayUrl` in the
  `POST /api/invoices` response and shares the private link out-of-band.
- **Signed payment intent:** `GET /api/agent/:memo?token=…&source=XLM|USDC`
  (403 without a valid token) returns the invoice, exact payment instructions
  and a **signed intent** — the canonical intent JSON (op, source, memo,
  destination, dest asset/amount, sendMax, path, expiry) HMAC-SHA256-signed
  with `INTENT_SECRET` (git-ignored `.env`; auto-generated when missing).
- **Demo agent** (`scripts/agent-autopay.js`): fetches the intent over the
  private link, **verifies the signature and expiry**, then pays on testnet
  (direct payment or XLM→USDC path conversion); the Horizon watcher reconciles
  the invoice to `PAID`. Refuses tampered, mis-signed, expired or unknown-op
  intents. Proven end-to-end live (see the agent-pay proof row).

Reports (deterministic snapshot of reconciliation state):

- `GET /api/report.json` → JSON with summary totals, invoices, payments,
  unmatched payments, and explicit "TESTNET only / not AI" notes.
- `GET /api/report.csv` → CSV (formula-injection neutralized, CRLF, quoted).
- `GET /report.html` → printable HTML (escaped, mobile-friendly, print CSS).

## Run, API, stack

```bash
cp .env.example .env   # optional; defaults are public testnet values
npm install
npm start              # http://localhost:3000
```

No `.env` is required to start — defaults are the public testnet endpoints.
Secrets live only in `.env`, which is git-ignored and never printed or
committed. Step 2 proof wallets hold testnet-only keys, generated by
`npm run setup`.

Step 2 / Step 3 scripts:

```bash
npm run setup            # create/fund 4 testnet wallets, USDC trustlines, Circle faucet attempt
npm run proof            # run proof cases 1-7 live on Stellar testnet, record tx hashes
npm run build:contract   # cargo build --target wasm32-unknown-unknown --release + copy wasm
npm run deploy           # upload wasm + deploy settlement-registry to Soroban testnet
npm run register         # register proof invoice + payments, commit hashes, read back + verify
```

`build:contract` needs a Rust toolchain with the `wasm32-unknown-unknown`
target (`cargo`). The built wasm is committed at
`contracts/settlement-registry/settlement_registry.wasm`, so `deploy`,
`register`, and all tests run without Rust.

### API

- `POST /api/invoices` — `{customer, amount, asset: "USDC"|"XLM", dueDate, receivingWallet}`;
  response includes `invoice.attestation` + `invoice.verifyUrl`
- `GET /api/invoices`, `GET /api/invoices/:memo` — include `attestation`
  summary and `verifyUrl` (registration tx when attested, else contract link)
- `GET /api/pay/:memo[?token=…]` — buyer view: **memo + status only** without
  the private token (no `verifyUrl`/`attestation`); full (still limited) view
  with it includes `verifyUrl`
- `GET /api/agent/:memo?token=…[&source=XLM|USDC]` — **agent invoice link**:
  JSON invoice + exact payment instructions + a **signed payment intent**
  (HMAC-SHA256); 403 without a valid private token
- `GET/POST /api/wallets` — watched merchant wallets
- `POST /api/scan` — poll Horizon for all watched wallets (also polled every 60s)
- `GET /api/unmatched`, `GET /api/health`
- `POST /api/crosschain/process` — `{burnTxHash}` CCTP V2 Base Sepolia →
  Stellar testnet settlement (merchant token auth + tenant-scoped; server-side
  `CROSSCHAIN_RELAYER_SECRET` required for live minting)
- `POST /api/pay/:memo/base/prepare?token=…` — **buyer Base Sepolia flow**
  (invoice private token required, no merchant token): fee-aware CCTP V2 plan
  + `approve`/`depositForBurnWithHook` calldata so the net minted amount equals
  the invoice remainder exactly (`400` UNSUPPORTED_ASSET/UNSUPPORTED_PRECISION,
  `409` ALREADY_SETTLED, `403` missing/wrong token)
- `POST /api/pay/:memo/base/process?token=…` — buyer burn processing
  `{burnTxHash}` (invoice private token required; burn memo + recipient must
  match the invoice; idempotent by burn hash; `503` without
  `CROSSCHAIN_RELAYER_SECRET`)
- `GET /api/report.json`, `GET /api/report.csv`, `GET /report.html`

### Pages

| Route | What it is |
|---|---|
| `/` | Merchant dashboard: create invoices, watch wallets, scan, unmatched view, per-invoice "Verify on Stellar" link |
| `/pay/SF-XXXXXX[?token=…]` | Buyer payment page: **private link** (memo/status only until the token); with token: choose XLM or USDC, live path quote, memo to include, "Verify on Stellar" link, Freighter pay, and **Pay from Base Sepolia** (EVM browser wallet, fee-aware CCTP V2 plan, step progress, resumable after interruption) |
| `/pricing` | Pricing hypothesis, clearly labelled unvalidated |
| `/report.html` | Printable settlement report |

### Stack

- Node 24.11.0 on Render; `engines: >=22.12` for local development
  (**Node 24 recommended**) — zero web framework
  (`http` + `@stellar/stellar-sdk` 17.5.0 + `viem` 2.58.15 for Base Sepolia
  proof burns and fee-aware CCTP payment plans + optional `pg` for Neon
  Postgres snapshot persistence)
- Static dashboard served by the same Node server (`npm start`)
- JSON file store at `data/store.json` (runtime state, git-ignored); optional
  durable Postgres snapshot storage when secret `DATABASE_URL` is set
- Soroban Rust contract in `contracts/settlement-registry` → deployed to
  Soroban testnet in Step 3 (contract ID below)
- Horizon: `https://horizon-testnet.stellar.org`
- Soroban RPC: `https://soroban-testnet.stellar.org`
- Testnet USDC issuer: `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`

### Tests

```bash
npm test                                                                  # full suite: 521/521, offline
node --test test/matching.test.js test/hard.test.js test/hard100.test.js \
  test/step2.test.js test/step3.test.js test/step4.test.js                # existing suite: 141/141
node --test test/hard200.test.js                                          # 200 new hard tests: 200/200
node --test test/agent.test.js                                            # 16 any-asset payment tests: 16/16
node --test test/agentpay.test.js                                         # 16 agent auto-pay/private link tests: 16/16
node --test test/crosschain.test.js                                       # 17 CCTP cross-chain tests: 17/17
node --test test/endpoints.test.js                                        # 17 endpoint audit/regression tests: 17/17
node --test test/volume2.test.js                                          # 4 Volume 2 planner/simulation tests: 4/4
node --test test/dedup-identity.test.js                                   # 6 operation-identity dedup tests: 6/6
node --test test/auth-persistence.test.js                                 # 25 merchant auth/tenant/persistence tests: 25/25
node --test test/merchant-pg.test.js                                      # 9 Phase 5 token + Postgres snapshot tests: 9/9
node --test test/freighter.test.js                                        # 19 Freighter pay-button tests: 19/19
node --test test/attestation.test.js                                      # 23 auto-attestation tests: 23/23
node --test test/base-pay.test.js                                         # 28 Base Sepolia browser-wallet tests: 28/28
node --test test/hard.test.js test/hard100.test.js test/hard200.test.js   # hard suite: 309 tests
cargo test --manifest-path contracts/settlement-registry/Cargo.toml       # 8 Soroban contract tests: 8/8
```

**Latest verified results (all exit code 0):**

| Run | Tests | Pass | Fail | Exit code |
|---|---|---|---|---|
| Existing suite (original 32 + 9 + 100) | 141 | 141 | 0 | 0 |
| New hard tests (`test/hard200.test.js`) | 200 | 200 | 0 | 0 |
| Any-asset payment tests (`test/agent.test.js`) | 16 | 16 | 0 | 0 |
| Agent auto-pay / private link tests (`test/agentpay.test.js`) | 16 | 16 | 0 | 0 |
| CCTP cross-chain tests (`test/crosschain.test.js`) | 17 | 17 | 0 | 0 |
| Endpoint audit/regression tests (`test/endpoints.test.js`) | 17 | 17 | 0 | 0 |
| Volume 2 planner/simulation tests (`test/volume2.test.js`) | 4 | 4 | 0 | 0 |
| Operation-identity dedup tests (`test/dedup-identity.test.js`) | 6 | 6 | 0 | 0 |
| Merchant auth / tenant isolation / persistence (`test/auth-persistence.test.js`) | 25 | 25 | 0 | 0 |
| Phase 5 tokens + Postgres snapshot persistence (`test/merchant-pg.test.js`) | 9 | 9 | 0 | 0 |
| Freighter pay-button tests (`test/freighter.test.js`) | 19 | 19 | 0 | 0 |
| Auto-attestation tests (`test/attestation.test.js`) | 23 | 23 | 0 | 0 |
| Base Sepolia browser-wallet tests (`test/base-pay.test.js`) | 28 | 28 | 0 | 0 |
| Soroban contract tests (`cargo test`) | 8 | 8 | 0 | 0 |
| Earlier full-suite baseline (before Phase 2/3/4/5 additions) | 442 | 442 | 0 | 0 — **442/442 passed** |
| Full suite (`npm test`) | 521 | 521 | 0 | 0 |
| Hard suite (309 tests) × **50 consecutive runs** (historical baseline, not rerun after auth edits) | 309 × 50 | 309 every run | 0 | 0 (all 50, earlier commit) |

Coverage includes:

- **9 Phase 5 tests (`test/merchant-pg.test.js`):** one active token per
  merchant tenant (later entry rotates the earlier token), Postgres snapshot
  adapter schema/round-trip with a fake `pg` pool, ordered remote snapshot
  queue + flush waiting for the newest state, failed snapshot rejection and
  recovery, redeploy simulation (empty local disk hydrated from the durable
  snapshot, tenant isolation preserved), invalid snapshot rejection, and HTTP
  mutations waiting for snapshot commit or returning `503 persistence
  unavailable` without leaking database details.
- **28 Base Sepolia browser-wallet tests (`test/base-pay.test.js`):** minimal
  fee gross-up across targets and fee rates, 6-decimal formatting, invoice
  remainder/settled/XLM/precision rejection, decoded `approve` +
  `depositForBurnWithHook` calldata and hook, fast-fee quote fetch/errors,
  token-gated buyer `prepare`/`process` routes, burn memo/recipient ownership
  (including a burn already credited to another invoice), exactly-once PAID
  netting, and the `pay.html` flow with a mocked EIP-1193 wallet + Base RPC:
  network switch rejection, insufficient balance, approve skip, rejected
  wallet popups, reverted burn, process failure + Resume, reload resume with
  receipt polling, stale pending cleanup on settled invoices. No live
  browser-wallet Base Sepolia burn is claimed.
- **23 auto-attestation tests (`test/attestation.test.js`):** registration and
  payment-attestation args (amount stroops, asset enum, due date, operator),
  persisted receipts, no double-write on re-sync/concurrent calls, retry of
  failed registrations/payments, `InvoiceAlreadyExists`/`DuplicatePayment`
  recovery, disabled-service behavior, watcher integration, verify-link
  exposure/privacy on API + UI, and secret non-leakage. Soroban invoke is
  mocked; no live Phase 3 transaction is claimed.
- **19 Freighter pay-button tests (`test/freighter.test.js`):** prepare/submit
  endpoints, XLM/USDC/path payments with automatic memo, network/balance/
  trustline errors, and pay-page status updates without refresh.
- **25 merchant auth / tenant isolation / persistence tests (`test/auth-persistence.test.js`):** fail-closed 401 on dashboard/report/merchant API without a token, wrong-token rejection across Bearer / `X-Merchant-Token` / query / cookie, valid auth carriers, HttpOnly `sf_merchant` cookie from `/?token=`, tenant-scoped invoices/wallets/scan/unmatched/reports/CSV/HTML between two token tenants, public/gated buyer routes, new-vs-legacy Soroban proof artifacts, Rust auth/operation-identity source checks, atomic save rotation, `.bak` recovery after corrupt/missing main, restart reload, and corrupt-without-backup SyntaxError.
- **8 Soroban Rust tests (`cargo test`):** trusted operator stored by `__constructor`; attacker with their own signature rejected with `Unauthorized` on every write; register requires operator auth and stores the merchant as data without a merchant signature; payment/hash commits require operator auth; duplicate operation attestations rejected; duplicate legacy tx ids rejected; two distinct operations in one transaction both count and replay is rejected; legacy tx-id fallback after a modern operation in the same tx is rejected.
- **6 operation-identity dedup tests (`test/dedup-identity.test.js`):**
  operation id + paging token aliases with txId legacy fallback; Horizon
  normalization captures `operationId`; two payment operations in one tx both
  apply and a replayed page (under either alias) is ignored; legacy
  identity-less txId dedup; store coexistence of two ops per tx with same-op
  replay rejection; unmatched `op:` markers resolve to txId for legacy
  readers.
- **17 endpoint audit/regression tests (`test/endpoints.test.js`):** every
  static page and route (dashboard, pricing, assets, report, pay page and
  pay-URL validation), health, unknown API paths/wrong methods, invoice
  validation (malformed JSON, body too large 413, required fields, dates,
  assets, wallets), invoice list/detail lookup, private buyer view gating,
  agent-link regressions (unsupported and settled conversions never call
  Horizon; partial XLM quote remainder; Horizon failure 502; missing token
  403), wallets, scan summaries/errors, unmatched filtering, report
  JSON/CSV/HTML shapes + escaping + privacy, crosschain input validation
  before relayer config, and a VM-driven buyer pay-page regression proving
  the private token is forwarded to `/api/agent`.
- **4 Volume 2 planner/simulation tests (`test/volume2.test.js`):**
  deterministic 200-payment plan (0.05–0.09 USDC each; `PAID` 100 /
  `PARTIAL` 40 / `OVERPAID` 30 / `UNMATCHED` 30, total `14.1487061` USDC)
  reconciled offline to the exact mix plus duplicate re-scan no-op;
  deterministic 20-case CCTP plan (`1.450000` USDC burn, `PAID` 8 /
  `PARTIAL` 4 / `OVERPAID` 4 / `UNMATCHED` 4), fast-fee bounds, unique wrong
  memos and simulated net-minted reconciliation.
- **17 CCTP cross-chain tests (`test/crosschain.test.js`):** CctpForwarder
  hook codec (24 zero magic, version 0, length, G strkey, trailing memo,
  corruption rejection), raw CCTP V2 message + BurnMessageV2 parser (header
  148 bytes, hookData at 376, fee/net amounts, null-hook handling), routing
  checks (TokenMessengerMinter recipient + CctpForwarder caller/mintRecipient),
  sandbox Iris polling, Stellar `mint_and_forward` orchestration args, and
  exactly-once reconciliation for exact `PAID`, partial `PARTIAL` and wrong
  memo `UNMATCHED` using the Base burn tx hash as `txId`.
- **16 agent auto-pay / private link tests (`test/agentpay.test.js`):** intent
  canonical JSON + HMAC signing/verification (tamper, wrong-secret, malformed
  signatures, 600s expiry), token gating on `/api/pay` + `/api/agent`
  (403/minimal views, full view with token, legacy invoices), report privacy
  (no token leak), buyer pay-page private notice, and the demo agent script
  (verified fetch, tampered/expired/HTTP-error refusals, unknown-op refusal).
- **16 any-asset payment tests (`test/agent.test.js`):** quote math
  (×1.05 rounded UP at stroop precision), instruction builder (direct /
  path / settled / unsupported-source errors), Horizon strict-receive quote
  URL + cheapest-path selection (mocked fetch), the agent invoice link
  `GET /api/agent/:memo` end-to-end on a live local server (404/400/409/502
  paths, case-insensitive source, remainder quoting for partial invoices),
  and the buyer pay-page chooser UI.
- **200 new hard tests (`test/hard200.test.js`):** money/stroops edges,
  matching engine (partials, over/under, wrong memo/asset/wallet, duplicate
  txIds, case-sensitivity, collisions, 2000-payment stress), invoice validation
  (unicode, scientific notation, century leap years, strict dates), store
  persistence, demo seed, Horizon/watcher failures (network errors, 429, bad
  JSON, truncated bodies) + pagination/cursor rewind/50-record pages,
  reports/CSV parsing/formula neutralization, attestation hash properties,
  config/.env parsing, Stellar tx builders (28-byte memo limits), wallet
  provisioning, Soroban helpers, committed artifacts, HTTP API bad input,
  security (file-exposure 404s, XSS escaping end-to-end, prototype pollution,
  redaction sweeps, chunked UTF-8 bodies) and load (300 sequential + 150/100
  concurrent + 2000-payment engine stress).
- **100 hard tests (`test/hard100.test.js`):** money, matching, invoice
  validation, store, seed, Horizon normalization/idempotency, reports/CSV/HTML
  escaping, config, attestation hashes, Stellar/Soroban helpers, committed
  wasm/contract/proof artifacts, package/Render/public/mobile/docs, API edges.
- **9 hard tests (`test/hard.test.js`)** + **original 32 tests**
  (`matching`, `step2`, `step3`, `step4`): asset rules, determinism, randomized
  matching rounds, Horizon fixtures, store persistence, Step 2/3 helpers,
  contract wasm spec/integrity, seed/Render checks, honest labels.

## Step 2 detail — live testnet proofs (2026-12-19, asset XLM)

Wallets (public keys only; secrets live only in git-ignored `.env` and are
never printed or committed):

| Role | Public key | Friendbot funding tx | USDC trustline tx |
|---|---|---|---|
| MERCHANT1 | `GBTEHTVE3AVMIGEMFL5QAKGFBURXTIJTG6XLHWMKO3CJ7FX3WXGIPR2E` | `ee9eede49cd01d65b8d4613893dcdaf1cc98dcc8f50c4dc1e039c615fe92436b` | `a7ecdde1ae77e1de3dae6b82b2428e1b0df145651af49ea6bb74f69d3f45f65a` |
| MERCHANT2 | `GB2PEOPZIZZTFATI3ZVRGFN43ENHHTQ7ABJFEIR2EHMYKWOYR4FZBCDR` | `a92044fd502096273e7ea5dde1696a7864938591d870dd50544dee629b0bb343` | `db29e7caf5029157adbbee559597c265e0506c982902a1d15f55d8f933d7bdef` |
| PAYER1 | `GCUSYQ7SF2IL7E63EBUK2RAG4G2O4IVMK5WLPOJTPD4ABPVCCSCQ766V` | `7a3a939e986afe04aa5fadb5a479879306887b10292883140fef9c714e76ffa0` | `ab421b0af939b0c62ee63d29ae51e42eb65411cb48ca45ba0aa3a70e78893a37` |
| PAYER2 | `GAJ3QIHBR23SYETPNAKZYU5J7DOT6J5FTRMUNEFFBI4NT5NDBF7QPIKW` | `0bd8473b85e8794a4ecb1344193c89b7fbe57dc731e2ac7561c881a2badf5397` | `1ba20947106b2e4fb559590fc0359ff148d35ba0c7d174a9412627fcaeb9b8b2` |

All four wallets were funded via Friendbot and given USDC trustlines to the
testnet issuer `GBBD47…FLA5`.

**Proof cases — all run LIVE on Stellar testnet, 7/7 passed, asset XLM.**
Each payment was a real submitted transaction, ingested through the real
Horizon watcher (scan), and asserted against the matching engine:

| # | Case | Result | Tx hash |
|---|---|---|---|
| 1 | Exact payment with correct memo | `PAID` (5.0 received) | `d65ba75e58fa4fbb786bc47c33c2dbad7d6b2d6f63c9c2a6e23d3778b9d0f795` |
| 2 | Partial ×2 from different payers, then completion | `PARTIAL` (7/8) → `PAID` (8/8), 3 payments, 2 payers | `1673d9bdd3165aacd9b0287247304cb514120c9db5f74b633514a07321873cd3`, `49466b8ebd380a2d0867eede937beef0f8da291129c494fe4de9fc4cb6c447fe`, `ddd377e5eec4383e11403c840c424cd75b5531facae9577bdb6400295645e840` |
| 3 | Under-payment | `PARTIAL` (9.9999999 of 10.0) | `8edb05ef49cd96c05e3fe802454d44e23c292b48b46ba822c4aaa543d0c71a1e` |
| 4 | Over-payment | `OVERPAID` (2.0000001 of 2.0) | `a757cf4bc80f68672e87dc65cf40ba4f8ddeb1a7b5fc9a86939a662ce1eff209` |
| 5 | Duplicate tx re-observed from Horizon (cursor rewind + re-scan) | counted once — state unchanged, 1 duplicate skipped | `26db38ef26c4c6be771baeddbac8838670a95a04268dd9e7597f80ea51a2237a` |
| 6 | Wrong memo (right wallet + asset) | `UNMATCHED`, invoice `UNPAID` | `b14f31e306e2e68c5dfea610e7a0ed22ebb8cc18befeb84e17a6c2a7d781eebe` |
| 7 | Multi-wallet: invoice-A memo paid to wallet B; then correct memo to B | A stays `UNPAID`, first tx `UNMATCHED`; B `PAID` | `76c5069dcb5f60c673fd3352c5cbf38bcd4d947fd263baa491df1a93d140939f`, `f6041ff8fc9c27737b13292a1dbd0bff5ee068ef8f924394fa7218c6bcb7bd58` |

Run them yourself: `npm run setup` then `npm run proof` (needs `.env`, which
holds only testnet keys). Machine-readable records: `proofs/wallet-setup.json`
and `proofs/proof-cases.json`.

**Honest labelling (USDC) — live USDC proofs were NOT run.** Two Circle
faucet attempts are on record:

- **2026-12-19** (`proofs/wallet-setup.json`): two candidate endpoints returned
  404 and the faucet site exposed no discoverable Stellar API — **no USDC**.
- **2026-12-23** (`proofs/circle-faucet-attempt.json`): the real Circle faucet
  GraphQL API was discovered (`https://faucet.circle.com/api/graphql`,
  mutation `RequestToken` with `blockchain=XLM`, `token=USDC` for Stellar
  Testnet — Stellar Testnet is a supported chain and USDC is listed,
  maintenance mode off), but the request was rejected server-side by Google
  reCAPTCHA: `{"message":"ReCAPTCHA verification failed","extensions":{"code":"RECAPTCHA_ERROR"}}`.
  PAYER1 was verified live on Horizon: funded (`9970.9999301 XLM`) with a USDC
  trustline to the exact issuer `GBBD47…FLA5` and **USDC balance
  `0.0000000`**.

**No testnet USDC was obtained from the faucet, so no faucet-sourced USDC
payment was possible on 2026-12-19** — the live payment proofs above are
**XLM** and are labelled XLM — never relabelled as USDC.

**Follow-up, 2026-12-23 — live USDC proofs via testnet SDEX (separate from
the XLM run above).** Because the faucet stayed reCAPTCHA-gated, 20 testnet
USDC were acquired with a `pathPaymentStrictReceive` self-swap on the testnet
SDEX XLM/USDC orderbook (quote `9.4416590 XLM → 20 USDC`, direct path,
sendMax `9.9137420`, spent `9.4420166` XLM, tx
`d2f673a355e514c08cfdba0586327c14540d80ffdf37609d7e67423c11840828`), then
three small live USDC cases ran through the same Horizon watcher + matching
engine (3.7 USDC total):

| # | Case (testnet USDC, test token) | Result | Tx hash |
|---|---|---|---|
| U1 | Exact USDC payment, correct memo (2.0 of 2.0) | `PAID` (2.0 USDC received, 1 payment) | `41de525aa329d18aa405f99f4e77235c31e2d55d2eb0b34f53c6277fd506a3da` |
| U2 | Partial USDC payment (1.2 of 3.0) | `PARTIAL` | `3750d40bab2de9d6ddbf3d36c9fb35ca55f2faf1f822c5d3bc9ea126e9357fe8` |
| U3 | Wrong memo (right wallet + USDC) | `UNMATCHED`, invoice `UNPAID` | `72c846be3084c0f8aac0b86b936c10a78c404281e43302537e59b4320f849dfa` |

Machine-readable: `proofs/usdc-sdex-quote.json`,
`proofs/usdc-sdex-acquire.json`, `proofs/usdc-proof-cases.json`. The USDC is
a test token on Stellar testnet only — no mainnet, no real funds, no value.

**Volume run (2026-12-23):** 1000 **simulated** engine cases (exact / partial /
over / under / wrong-memo / duplicate / multi-wallet) passed 1000/1000 offline,
and 100 **live** testnet USDC payments (0.05–0.10 each, spent `7.6715741` USDC
total; outcomes `PAID` 50 / `PARTIAL` 20 / `OVERPAID` 15 / `UNMATCHED` 15)
passed 100/100 through the Horizon watcher. All 100 live tx hashes and outcome
counts are in `proofs/volume-run.json`.

## Step 3 detail — Soroban `settlement-registry` on testnet (single-operator constructor-auth contract, 2026-12-23)

Contract rebuilt to wasm from `contracts/settlement-registry` (`soroban-sdk 22.0.0`,
Rust 1.100.1, target `wasm32-unknown-unknown --release`) with a trusted operator
stored at deploy time via `__constructor`, `require_operator` on all writes
(returning `Unauthorized = 6` for any other address) followed by
`operator.require_auth()`, merchant addresses stored as data with no merchant
signature required, operation-level payment identity, duplicate-attestation
rejection and 8 Rust unit tests. Deployed to Soroban TESTNET via Soroban RPC
with `@stellar/stellar-sdk` 17.5.0. Deployer/invoker: MERCHANT1
(`GBTEHTVE…IPR2E`); the secret stays in `.env` only.

| Item | Value |
|---|---|
| **Contract ID (canonical, single-operator constructor-auth contract)** | `CCYBJFS33DTS76PDO6EXMBNETO34W6H4P2CRNXXRIDE5SNCD73P53A2B` |
| Wasm sha256 | `d2aad2c68a9da2f86b62326df29b4dffd4cc14bb23ad7585318349828791b3ac` (28,491 bytes) |
| Wasm upload tx | `4b9d2100a43e13d88966878f1f172af4a3f7d6950756640f75d299331aba1928` (SUCCESS) |
| Deploy tx | `2edf4c02ddacd3ffbdb3abac95dc6558478153ed43b1cfd55e80dbed6e062f9a` (SUCCESS, ledger 6402998) |
| Proof files | `proofs/soroban-deploy.json`, `proofs/onchain-registry.json` |

On-chain attestation of the Step 2 proof invoice **`SF-KTBXNV`** ("Exact Co",
5.0 XLM, received 5.0 XLM, status `PAID`, payment tx
`d65ba75e58fa4fbb786bc47c33c2dbad7d6b2d6f63c9c2a6e23d3778b9d0f795`):

| Step | Contract call | Tx hash (all SUCCESS) |
|---|---|---|
| Register invoice | `register_invoice(operator, merchant, SF-KTBXNV, "Exact Co", 50000000 stroops, NativeXlm, due_date)` | `0840f7274c97335ba40000caf22866cd2624128730ec1e2703814e104d751af7` |
| Record payment | `record_payment(operator, SF-KTBXNV, {tx_id, operation_id, from, 50000000, NativeXlm})` | `852765702e1b0726cfbc05f1cb29045c10df023f04251ce2f78fe401ed27426a` |
| Commit invoice hash | `record_invoice_hash(operator, SF-KTBXNV, e1ebad15…ffb3)` | `126a69b40b2a3cd780c0ce9413f29ef281bde50b981411c971db658c21d230a9` |
| Commit report hash | `record_report_hash(operator, SF-KTBXNV, c5d761a2…7851)` | `72e63771c664463a39628f8015a0b9ea63a005f2955c4f7baa779f5c71fb65f6` |

Hash commitments (sha256 of canonical, key-sorted JSON — see
`scripts/lib/attest.js`):

- Invoice hash `e1ebad151776ab563105acfe38cffa1047d1a1021d61da951e1347e78820ffb3`
  = sha256 of `{memo_code, customer, amount_stroops, asset, due_date, payments[]}`
- Settlement report hash `c5d761a276daedf6df363d2678007f77a74e20e3dad49d823062abed54f87851`
  = sha256 of `{memo_code, status, amount_stroops, received_stroops, payment_count}`

**Read back and verified (simulation, 18/18 MATCH):** `get_invoice` returned
memo, customer, merchant, amount, received, payment count, payment tx id and
payment operation id matching the off-chain engine; `invoice_status` returned
`Paid` = off-chain `PAID`; `get_invoice_hash` and `get_report_hash` returned
exactly the hashes above and both were recomputed off-chain. Live negative
checks on the same contract: a duplicate `record_payment` with the same
`operation_id` was rejected (`DuplicatePayment`), a random unauthorized
operator's `record_payment` was rejected by `require_operator` (`Unauthorized`),
and the read-back state (received stroops + payment count) was unchanged after
both rejections. Machine-readable: `proofs/soroban-deploy.json` and
`proofs/onchain-registry.json`.

Contract functions: `__constructor(operator)` (stores the trusted operator in
instance storage), `register_invoice` (trusted operator auth; merchant address
stored as metadata), `record_payment` (trusted operator auth via
`require_operator`; duplicate operation id rejected; legacy payments without
operation id fall back to tx id and reject duplicate tx ids; two distinct
operations in one transaction both count), `invoice_status`, `get_invoice`,
`record_invoice_hash` (trusted operator auth), `get_invoice_hash`,
`record_report_hash` (trusted operator auth), `get_report_hash`. The contract
is a registry/attestation log: it does not custody funds or move value.

**Trust model:** the deployer address stored by `__constructor` is the single
trusted operator and the only authorized writer. Every write function calls
`require_operator`, which rejects any other caller with `Unauthorized` before
requiring the stored operator's signature. The `merchant` field is stored data
only; no merchant signature is required, so the contract does not
cryptographically prove merchant ownership of that address. All security rests
on protecting the operator secret (kept in `.env` only); read functions are
public.

Rust unit tests (`cargo test`, 8/8 passing) cover: status flow, register
requiring operator auth and storing merchant without a signature,
payment/hash commit auth, an attacker signing with their own address rejected
as `Unauthorized` on every write, duplicate operation attestation rejected,
duplicate legacy tx id rejected, two operations in one transaction both counted
with replay rejected, and legacy fallback after a modern operation in the same
transaction rejected.

### Legacy contract proofs (kept, clearly labelled)

- **`CDZ3QBNDYO62IMO2H5KRNVRBUCKRE5RQUN4NWPUAL3AVI2L7QFDQQUEE` — LEGACY
  (no-auth contract, superseded).** Old wasm sha256
  `8353c2ba7fc077fc9af989bbefc0e7bcbbd2fdc1eaa9411a4ebc8f00bd6ea1df`,
  upload tx `e17ef652c8276892203808145470b6599858aad835a38b858e7f31746211d9c2`,
  deploy tx `e5bfa12972445fece4acac08ab96bcc6cfdaeb5fbd0b89e92c089b2de645e25c`
  (ledger 6339718). Legacy on-chain tx hashes:
  `264c1ef2c8dd67cdf9b3b84f6a44837ef858c2d59cfb5b2f36cbac3128e2dc66`,
  `c2fbbae0c3513f8aef1da3730cac963caadd52f3baf8f6cd618a57faaaa6807e`,
  `810ca33a4fd81deaccd72fea3c6b9b0363e763fab97532beef79791e5b3b7a42`,
  `9ca17a4e81566ea120cc07cf4f89b2b88d76d7ee6439a802d4916972fdda3f1b`.
  Preserved with `legacy: true` labels in
  `proofs/soroban-deploy-legacy-cdz3.json` and
  `proofs/onchain-registry-legacy-cdz3.json`.
- **`CAONRI7T4OWNLTRFBG6YMIVI2MGR3SWC7YUIGZGYQIYRXOQFAYULJZBE` — LEGACY
  earlier auth-contract instance.** Wasm sha256
  `703f2f44fb63b7e3e7ec125f5a2ec4e319e96deef5be89ebefb8fadb6bf49c4c`,
  upload tx `af257e342759809a5dc23b5c828ee954d0839d3888af75819bb812e36204c8cb`,
  deploy tx `328b7040289df1ef8fbc3a7ba8eda0cc4a6f498326185040867e5ea89e013af4`
  (ledger 6395242). Superseded by the constructor-auth contract
  `CAPQW…TQH7` (now also legacy); preserved with `legacy: true` labels in
  `proofs/soroban-deploy-legacy-caon.json` and
  `proofs/onchain-registry-legacy-caon.json`.
- **`CAPQW7G5QAXRBEKMZHEYDCCICWHOYI6IWZDXKUCZI3SDZ7CBGXSDTQH7` — LEGACY
  constructor-auth instance requiring merchant co-signatures.** Wasm sha256
  `d82238a8fe27e63e7e0eff0e804ede956b1943bc8442efaf164455339efb8a42`,
  upload tx `08e24e6ded98b4802cf1c601e1ff869a6e796134bd4cad689f58b69addbc1915`,
  deploy tx `0efb9bbb321c19a59b4dba8980907fbe4a86133e5edb4449e90c9d176e4abd99`
  (ledger 6402831). Superseded by the single-operator constructor-auth contract
  `CCYB…P53A2B`; preserved with `legacy: true` labels in
  `proofs/soroban-deploy-legacy-capq.json` and
  `proofs/onchain-registry-legacy-capq.json`.
- **`CADTGIJHXBBVKR2ZES4223L7ZPMZXBRM2ORF2MMZQXA5LR5ETHGLLZXR` — LEGACY
  intermediate auth-contract instance.** First deploy of the earlier auth
  wasm (upload tx `af257e34…4c8cb`, deploy tx
  `941f192ed429e5d1f2448daffe61ca5ab089caf371f4c541e83e157e1f7ef9f9`, ledger
  6395169); its proof run aborted after a transient network failure and it was
  superseded by `CAON…JZBE`. Preserved in
  `proofs/soroban-deploy-legacy-cadt.json`.
- Earlier pre-SDK-fix instance `CBHULFSVO4YIVKTBTD3UR4COHH4A36L57WKP7MNT4GEUI4WLZZR4E65K`
  (same old no-auth wasm, deploy tx
  `c87fea5ed5642253c1ff5640e9767b1c9e85496b82e32fc5338f6696f22b3099`) remains
  historical/legacy only.

Testnet only, zero users, zero revenue.

## Automatic on-chain attestation (Phase 3)

When `SETTLEMENT_CONTRACT_ID` is the canonical contract and the secret
`SOROBAN_OPERATOR_SECRET` is set (environment or git-ignored `.env`; never
logged, returned, or committed), the server attests automatically:

- **New invoices:** `POST /api/invoices` calls `register_invoice` with the
  operator public key, merchant = receiving wallet, memo, customer, amount in
  stroops, asset enum and due date. Invoice creation still succeeds if the
  contract call fails; the failure is persisted and retried.
- **Matched payments:** after the Horizon watcher (manual scan, Freighter
  submit scan, or the 60s background poll) matches payments, it calls
  `record_payment` for each matched payment operation using operation identity
  (`operationId`, then `pagingToken`, then legacy `txId`).
- **Never double-write:** receipts are persisted in `data/store.json` under
  `attestations`. Already `REGISTERED` / `ATTESTED` entries are skipped, work
  is serialized through a per-process mutex, and contract duplicate errors
  (`InvoiceAlreadyExists` / `Error(Contract, #1)` and `DuplicatePayment` /
  `Error(Contract, #3)`) are treated as success so lost responses or crashes
  after on-chain confirmation do not double-write.
- **Retries:** failed registrations/payments are persisted as `FAILED` with a
  truncated error and retried by `processPending()` on startup, on manual
  `POST /api/scan`, and on every background watcher cycle.
- **Verify links:** dashboard rows and the buyer page (full private-token view
  only) show **Verify on Stellar** pointing to Stellar Expert testnet — the
  registration transaction when available, otherwise the contract page. The
  minimal private buyer view without the token hides the link.
- **Disabled by default:** blank/unset `SOROBAN_OPERATOR_SECRET` disables
  automatic writes; verify links still resolve to the public contract. The
  hosted Render demo configures no operator key, so it remains read-only.
- **Honest scope:** Phase 3 was tested offline with a mocked Soroban client;
  no live automatic-attestation transaction is claimed. `npm run register`
  remains the manual proof script.

## Merchant auth, tenant isolation & persistence

- **Simple merchant token auth (fail closed).** `MERCHANT_TOKENS` is a
  comma-separated list of `token=tenantId` pairs. **One active private token
  per merchant tenant**: if the same tenant appears twice, the later token
  replaces the earlier one (same for a repeated token), so rotation is done by
  editing the secret env value and restarting/redeploying. Real tokens belong
  in `.env` locally or the host's secret environment variables — never in git.
  When unset/empty, the dashboard, `/report.html` and every merchant API route
  return 401; only `/api/health`, static buyer assets, `/pricing`, `/pay/:memo`
  and the private-token-gated buyer routes `GET /api/pay/:memo` and
  `GET /api/agent/:memo` stay public. Accepted carriers:
  `Authorization: Bearer <token>`, `X-Merchant-Token: <token>`, `?token=<token>`
  (API or `/?token=`), or the HttpOnly `sf_merchant` cookie that `/` sets
  after validating `?token=`. Tokens are compared in constant time and never
  logged or echoed. This is static bearer-token auth, not a full account
  system: no user accounts, sessions, RBAC, rotation UI or password reset.
- **Tenant isolation.** Invoices carry `tenantId`; tokens map to a tenant.
  Invoice list/create/get, watched wallets, scan targets, unmatched payments,
  report JSON/CSV/HTML and cross-chain processing are scoped to the
  authenticated tenant. Legacy/seeded data without `tenantId` (and unowned
  legacy wallets/payments) map to the `default` tenant. Create requests cannot
  override their token's tenant via the request body.
- **Durable Postgres snapshots (Phase 5 — Neon Free selected, $0/month).**
  Because Render's free web service has an ephemeral disk, Phase 5 adds an
  optional durable snapshot store (`server/pg-store.js`, `pg` dependency)
  activated only when the secret **`DATABASE_URL`** env var is set. Neon's
  Free plan (checked 2026-12-23) is permanent, no credit card: **1 GB Postgres
  storage per project, 20 GB account total, 100 CU-hours per project/month,
  scales to zero after 5 minutes idle**. The adapter creates one table
  `settleflow_store` and keeps the whole store as a single JSONB row
  (`id='default'`); the connection string is never logged or committed, and
  `render.yaml` does not contain it.
  - **Boot:** when `DATABASE_URL` is set the server loads the snapshot before
    listening, hydrates the in-memory `Store`, attaches the remote adapter and
    only then applies `DEMO_SEED=1` (seed runs only when the durable store is
    empty). On failure to initialize, production exits instead of silently
    starting ephemeral.
  - **Writes:** every `store.save()` still writes the local atomic JSON file
    (with `.bak` recovery) and enqueues an ordered Postgres snapshot write.
    API responses await `store.flush()` before finishing; if the latest
    snapshot commit fails, the response is `503 {error:"persistence
    unavailable"}` without exposing database details. A later successful save
    recovers. No `DATABASE_URL` means the original local JSON-only behavior.
  - **Tests:** `test/merchant-pg.test.js` (9/9, offline) simulates a redeploy
    with an empty local disk hydrated from a fake-pool snapshot and verifies
    HTTP responses wait for commit/fail closed. **No live Neon database has
    been created or connected in this repo yet**, so real Neon connectivity
    and the hosted demo's durability stay pending until `DATABASE_URL` is added
    in Render's secret env.
- **Atomic JSON + restart recovery (local fallback).** `server/store.js` writes a unique temp
  file, fsyncs, renames over the main file and fsyncs the directory (where
  supported), keeping the previous valid main as `store.json.bak`. On load, a
  corrupt or missing main file is recovered from a valid `.bak` and rewritten
  atomically; a corrupt main with no valid backup still throws `SyntaxError`.
  `test/auth-persistence.test.js` covers atomic save (no temp leftovers),
  restart reload, corrupt/missing recovery, and corrupt-without-backup failure.
- **Hosted demo token:** `render.yaml` sets the public, non-secret
  `MERCHANT_TOKENS=demo-merchant-token=default` so judges can open
  `/?token=demo-merchant-token`. Do not reuse it for real data; set real
  tokens in Render's secret environment variables.

## Honest limits

- **Testnet only.** Stellar testnet, Soroban testnet. No mainnet, no real
  funds. Never point this at real money without a full review.
- **Zero users, zero revenue.** Nobody has signed up or paid anything.
- **Pricing is an unvalidated hypothesis; market feedback is stated WTP only.**
  $19/$49 on `/pricing` are guesses, labelled as such on the page and in the
  report. Customer (Solo) $19/month, Business $49/month — unvalidated. The 5
  role-only replies in the **Market feedback** section above are informal
  stated reactions (2 conditional yes at $19; 3 no at $19 as-is,
  with 2 naming $5–$9-style lower/usage-based pricing and 1 gating $19 on
  bookkeeping exports/webhooks). No one has paid, signed up, or become a user;
  stated WTP is not revenue.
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
- **Simple token auth, not a full account system.** Merchant dashboard, reports and merchant API routes now require a configured `MERCHANT_TOKENS` token and fail closed when none is set; one active token per merchant tenant, with tenant isolation scoping invoices, wallets, scans, unmatched payments, reports and cross-chain processing per token tenant. Token rotation means replacing the token in the secret env and restarting/redeploying (no rotation UI). This is still a scaffold: static shared bearer tokens with no user accounts, sessions, RBAC or password reset, and the hosted demo uses a public demo token (`demo-merchant-token`) for judge access. Buyer routes keep their separate private-link token; `CROSSCHAIN_RELAYER_SECRET` still gates live CCTP minting.
- **Durable storage is optional and offline-tested only here.** Phase 5 adds Neon Free Postgres snapshot persistence (`pg`, secret `DATABASE_URL`) because Render's free web service disk is ephemeral. The free plan is $0/month with 1 GB Postgres storage per project, 20 GB account total and 100 CU-hours/project/month (neon.com/pricing, checked 2026-12-23; provider terms can change). No live Neon database was created or connected in this pass; tests use a fake `pg` pool. Without `DATABASE_URL` the server keeps the local JSON store and the hosted Render demo stays ephemeral. The snapshot model is single-row last-write-wins intended for this single Render instance, not a multi-instance relational schema or backup/HA solution.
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

## Screenshots

Screenshots from the running server (headless Chrome against
`http://localhost:3000`, the same app deployed at the live URL):

| Dashboard (8 seeded testnet proof invoices) | Buyer payment page (`/pay/SF-KTBXNV?token=demo-sf-ktbxnv`) |
|---|---|
| ![Dashboard](docs/screenshots/01-dashboard.png) | ![Buyer payment page](docs/screenshots/02-buyer-payment-page.png) |

| Pricing — hypothesis, labelled unvalidated | Printable settlement report (`/report.html`) |
|---|---|
| ![Pricing](docs/screenshots/03-pricing-hypothesis.png) | ![Settlement report](docs/screenshots/04-settlement-report.png) |

## Layout

```
server/           config, money (stroops/BigInt), store (atomic JSON + .bak recovery,
                  tenant scoping, attestation receipts, ordered remote snapshot
                  queue), pg-store.js (optional Neon/Postgres JSONB snapshot),
                  auth.js (MERCHANT_TOKENS bearer auth, one active token per
                  merchant tenant), engine,
                  payment-identity (operation id / paging token dedup), horizon
                  watcher, attestation.js (auto Soroban registration/payment attestation +
                  verify URLs), reports, crosschain.js (CCTP V2 attestation + hook +
                  mint_and_forward), base-pay.js (buyer Base Sepolia fee-aware
                  plan + CCTP processing), agent.js (any-asset payment instructions +
                  path quotes), intent.js (signed payment intents, HMAC), seed.js,
                  http server
public/           dashboard, buyer payment page, pricing, styles
scripts/          Step 2: setup-wallets.js, run-proofs.js (live testnet proofs)
                  Step 3: deploy-contract.js, register-onchain.js, copy-wasm.js, lib/
                  agent-autopay.js (demo agent: fetch + verify signed intents, pay testnet)
                  run-volume2.js (200 live Stellar testnet USDC payments, mixed statuses)
                  run-crosschain-proofs.js + run-crosschain-volume2.js + lib/cctp-evm.js
                  (CCTP Base Sepolia -> Stellar testnet)
contracts/settlement-registry/   Soroban Rust contract (deployed to testnet), Cargo.lock,
                                 settlement_registry.wasm (exact deployed artifact)
seed/demo-store.json             public proof state loaded on hosted boot (DEMO_SEED=1), 8 invoices
docs/screenshots/                dashboard, buyer page, pricing, report (PNG)
render.yaml                      Render Blueprint (free plan, no card)
test/             node:test suite (offline; 521 tests: 32 original + 9 + 100 + 200 new hard
                  + 16 any-asset + 16 agent auto-pay/private link + 17 CCTP cross-chain
                  + 17 endpoint audit/regression + 4 Volume 2 planner/simulation
                  + 6 operation-identity dedup + 25 merchant auth/tenant/persistence
                  + 9 Phase 5 token/Postgres snapshot + 19 Freighter pay-button
                  + 23 auto-attestation + 28 Base pay)
proofs/           wallet-setup.json, proof-cases.json, circle-faucet-attempt.json,
                  usdc-sdex-quote.json, usdc-sdex-acquire.json, usdc-proof-cases.json,
                  volume-run.json, volume2.json, path-convert.json, agent-pay.json,
                  crosschain.json, crosschain2.json,
                  soroban-deploy.json, onchain-registry.json,
                  soroban-deploy-legacy-capq.json, onchain-registry-legacy-capq.json,
                  soroban-deploy-legacy-caon.json, onchain-registry-legacy-caon.json,
                  soroban-deploy-legacy-cdz3.json, onchain-registry-legacy-cdz3.json,
                  soroban-deploy-legacy-cadt.json (public keys + tx hashes only)
LICENSE           MIT (Copyright Adeniyi Adebayo)
data/store.json   runtime state (git-ignored)
```

## Hosting on Render (free plan, no credit card)

**Live service:** https://settleflow-stellar.onrender.com

The repo ships a Render Blueprint (`render.yaml`). Two ways to deploy:

**A. Blueprint (in the Render dashboard):**
1. Create a free Render account (GitHub sign-in; no card required).
2. Dashboard → **New → Blueprint** → pick this repo → **Apply**.
3. Render reads `render.yaml` and creates the free web service
   `settleflow-stellar`:
   - runtime `node`, plan `free`, region `oregon`, branch `master`
   - build `npm ci --omit=dev`, start `npm start`, health check `/api/health`
   - env: `NODE_VERSION=24.11.0`, `DEMO_SEED=1`, `NODE_ENV=production`,
     testnet Horizon/Soroban URLs, testnet USDC issuer,
     `SETTLEMENT_CONTRACT_ID=CCYBJFS33DTS76PDO6EXMBNETO34W6H4P2CRNXXRIDE5SNCD73P53A2B`,
     `MERCHANT_TOKENS=demo-merchant-token=default` (public demo bearer token)
4. Auto-deploy is enabled on `master`; the live URL is
   `https://settleflow-stellar.onrender.com`.

**B. Manual web service:** create a Web Service pointing at this repo with
the same values as `render.yaml`.

Free-tier honest notes:

- **Spins down when idle** (~15 min); the next request pays a cold start.
- **Ephemeral disk:** `data/store.json` resets on deploy/restart. With
  `DEMO_SEED=1` the server reloads the bundled public proof state
  (`seed/demo-store.json`: the 8 Step 2 testnet proof invoices) on boot.
  Invoices you create on the hosted demo may disappear after a restart.
- **Durable data (Phase 5, optional, $0):** create a free Neon project
  (neon.com, no card; Free plan: 1 GB/project, 20 GB account, 100 CU-hours per
  project/month, scales to zero), copy its Postgres connection string, and add
  it to the Render service as a **secret** env var `DATABASE_URL` (Render
  Dashboard → Environment → Add Environment Variable; do not put it in
  `render.yaml` or git). On the next boot the server restores the snapshot
  before listening and commits every mutation before responding; created
  invoices then survive Render restarts and redeploys. Leave `DATABASE_URL`
  unset to keep the local JSON store.
- **No signing keys in this blueprint:** the hosted demo never signs payments
  and gets no operator key (`SOROBAN_OPERATOR_SECRET`), so automatic on-chain
  attestation stays disabled and dashboard/buyer "Verify on Stellar" links
  point at the public contract. Only public testnet config values are in
  `render.yaml`. The `MERCHANT_TOKENS` value is a public demo bearer token;
  replace it with real tokens in Render's secret env for any non-demo use, and
  put any operator key in Render secret env too (never in git).

## Next milestones (not done here)

1. Stream (SSE) instead of 60s polling.
2. Mainnet readiness review (real USDC issuer, fees, key management) — not started.
3. Phase 4 is implemented as an offline-tested browser-wallet flow (no live browser-wallet Base proof claimed yet). Phase 5 is implemented: one active private token per merchant tenant with tenant isolation tested, plus optional Neon Free Postgres snapshot persistence (offline-tested; add secret `DATABASE_URL` to activate). Phase 6 (quality: GitHub Actions, route modules, README cleanup) — not started.

## Licence

MIT — see [LICENSE](LICENSE). Copyright (c) 2026 **Adeniyi Adebayo**.
