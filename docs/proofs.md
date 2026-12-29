# Proofs and live testnet evidence

Detailed proof tables, live testnet runs, CCTP V2 hook/API details, Soroban contract attestation details, and screenshots. Summary and key hashes are in the [README](../README.md).

## LIVE Stellar testnet / Base Sepolia — fresh batch 2026-12-24

**Label: LIVE Stellar testnet / Base Sepolia** (network transactions, separate
from the offline/simulated tests below). Batch ID `live-testnet-2026-12-24`,
machine-readable evidence in
[`proofs/live-testnet-batch-2026-12-24.json`](../proofs/live-testnet-batch-2026-12-24.json).
All times are WAT (UTC+1) on 2026-12-24 and normalized to Stellar/Base network
time; the local process clock was 432.5 seconds ahead (see reconstruction note
below). Result: **11/11 cases PASS** (A–K), all spend caps respected, Soroban
read-back **30/30 MATCH**.

| Date/time WAT | Case | Invoice memo | Asset | Amount | Expected status | Actual status | Tx hash / link | Pass/fail |
|---|---|---|---|---|---|---|---|---|
| 2026-12-24 10:02:14 WAT | **A** — Stellar XLM exact payment | `SF-VKMXFB` | XLM (native testnet) | 0.5 XLM | `PAID` | `PAID` | [`50e265c4fd6d86b961a887224c6b85e2ff056b7032deb5270f7b5a98a40832e6`](https://stellar.expert/explorer/testnet/tx/50e265c4fd6d86b961a887224c6b85e2ff056b7032deb5270f7b5a98a40832e6) | **PASS** |
| 2026-12-24 10:02:19 WAT (partial) / 10:02:24 WAT (paid) | **B** — Stellar XLM partial then second payment from another payer | `SF-WFNPH3` | XLM (native testnet) | 0.75 XLM (0.25 + 0.5) | `PARTIAL -> PAID` | `PARTIAL -> PAID` | partial [`a3a4fb13d4e7ff8eff42ef923490f0dfe5bde470deda46aebb26ac5b15326e2d`](https://stellar.expert/explorer/testnet/tx/a3a4fb13d4e7ff8eff42ef923490f0dfe5bde470deda46aebb26ac5b15326e2d); second [`00b4b841f5dd2973b166bcba6960de1b13cd11cece35b641122096deb4ce8c17`](https://stellar.expert/explorer/testnet/tx/00b4b841f5dd2973b166bcba6960de1b13cd11cece35b641122096deb4ce8c17) | **PASS** |
| 2026-12-24 10:02:29 WAT | **C** — Stellar XLM overpayment | `SF-NCADWH` | XLM (native testnet) | 0.3 XLM invoiced; 0.4 received | `OVERPAID` | `OVERPAID` | [`390d7cd1b525bdd7bdad3e1391c8d42b7543eb68fca005697d821c7d4febd24d`](https://stellar.expert/explorer/testnet/tx/390d7cd1b525bdd7bdad3e1391c8d42b7543eb68fca005697d821c7d4febd24d) | **PASS** |
| 2026-12-24 10:02:34 WAT (payment) / 10:02:36 WAT (resolution) | **D** — Stellar XLM wrong-memo payment, deterministic suggestion, merchant resolution | `SF-VDDXCF` (paid with `SF-WRNG24`) | XLM (native testnet) | 0.4 XLM | `UNMATCHED -> PAID (resolved manually)` | `UNMATCHED -> PAID (resolved manually)` | [`415219e8af26dc07271ff8811fdc8a542178c786aa8c6d033b0736ca9743aadf`](https://stellar.expert/explorer/testnet/tx/415219e8af26dc07271ff8811fdc8a542178c786aa8c6d033b0736ca9743aadf) | **PASS** |
| 2026-12-24 10:02:49–10:02:52 WAT (bounded window; no transaction) | **E** — replay/rescan of the same Stellar payments, no double counting | — | XLM + USDC test token (Stellar payments A–D, F–H) | 0 new value (replay) | `NO_DOUBLE_COUNTING` | `NO_DOUBLE_COUNTING` | No new tx; replayed the 8 txs from A/B/C/D/F/G/H (list below and in proof JSON) | **PASS** |
| 2026-12-24 10:02:39 WAT | **F** — Stellar USDC test-token exact payment | `SF-5669YQ` | USDC test token (issuer `GBBD47…FLA5`) | 0.2 USDC | `PAID` | `PAID` | [`1e612a56d3f21dced78ad8707576ec9561c6f27e1e160d3da3b52e2ffb913cae`](https://stellar.expert/explorer/testnet/tx/1e612a56d3f21dced78ad8707576ec9561c6f27e1e160d3da3b52e2ffb913cae) | **PASS** |
| 2026-12-24 10:02:44 WAT | **G** — Stellar USDC test-token partial payment | `SF-G6XYBV` | USDC test token (issuer `GBBD47…FLA5`) | 0.3 USDC invoiced; 0.1 received | `PARTIAL` | `PARTIAL` | [`601aec146bc2fdc9cce1887de77cf1b9be97d30ba854231838910e79194dd0a1`](https://stellar.expert/explorer/testnet/tx/601aec146bc2fdc9cce1887de77cf1b9be97d30ba854231838910e79194dd0a1) | **PASS** |
| 2026-12-24 10:02:49 WAT | **H** — any-asset: USDC invoice paid with XLM via `pathPaymentStrictReceive` | `SF-8VZ5Z8` | USDC test token (paid with XLM) | 0.15 USDC; sent 0.0604538 XLM incl. fee (`sendMax` 0.0634660) | `PAID` | `PAID` | [`e0f5e8cf5a40f12cfec02c6d997909388c957ae9ec44e766844ddb02bb56ae6e`](https://stellar.expert/explorer/testnet/tx/e0f5e8cf5a40f12cfec02c6d997909388c957ae9ec44e766844ddb02bb56ae6e) | **PASS** |
| 2026-12-24 10:02:53 WAT (Base burn) / 10:03:11 WAT (Stellar mint) / 10:03:12 WAT (completion) | **I** — Base Sepolia CCTP V2 exact payment with invoice memo | `SF-JCBFUH` | Base Sepolia USDC -> Stellar testnet USDC test token | 0.99987 USDC net (burn 1.0; fast fee 130 units) | `PAID` | `PAID` | Base burn [`0x532607d83223aa1ccec6bec0a6e80fcfac5ba518f2778e574465299999747238`](https://sepolia.basescan.org/tx/0x532607d83223aa1ccec6bec0a6e80fcfac5ba518f2778e574465299999747238); Stellar mint [`b36d248f8fccc135089b8d77fd219553629af02215412194e3a9728873165d59`](https://stellar.expert/explorer/testnet/tx/b36d248f8fccc135089b8d77fd219553629af02215412194e3a9728873165d59) | **PASS** |
| 2026-12-24 10:03:14 WAT (Base burn) / 10:03:25 WAT (Stellar mint + manual resolution) | **J** — Base Sepolia CCTP V2 wrong-memo payment, then merchant resolution | `SF-D3MB5N` (paid with `SF-WRGJ24`) | Base Sepolia USDC -> Stellar testnet USDC test token | 0.199974 USDC net (burn 0.2; fast fee 26 units) | `UNMATCHED -> PAID (resolved manually)` | `UNMATCHED -> PAID (resolved manually)` | Base burn [`0x71fe4eeaf59dec752498d715bd75d0017d57101323a157fcef1d14294af7196f`](https://sepolia.basescan.org/tx/0x71fe4eeaf59dec752498d715bd75d0017d57101323a157fcef1d14294af7196f); Stellar mint [`5c9e89dc953183c7a9d878824fa52d12713f466808e976c0636e941272d012f7`](https://stellar.expert/explorer/testnet/tx/5c9e89dc953183c7a9d878824fa52d12713f466808e976c0636e941272d012f7) | **PASS** |
| 2026-12-24 10:03:29–10:04:09 WAT | **K** — canonical Soroban attestation + read-back for resolved invoices D and J | `SF-VDDXCF`, `SF-D3MB5N` | `D:NativeXlm`, `J:Usdc` | D: 0.4 XLM; J: 0.199974 USDC | `CONFIRMED + READ-BACK MATCH` | `CONFIRMED + READ-BACK MATCH` | D: register [`4e2c257a4fcfda03936574efbfa9d517e4679c19d60a07655ed24197f55e5ec2`](https://stellar.expert/explorer/testnet/tx/4e2c257a4fcfda03936574efbfa9d517e4679c19d60a07655ed24197f55e5ec2), record_payment [`2edf895e9b55c9e805b087e8afbd972ee98dfe2ae7b329a0037b5a75ff281a6a`](https://stellar.expert/explorer/testnet/tx/2edf895e9b55c9e805b087e8afbd972ee98dfe2ae7b329a0037b5a75ff281a6a), invoice hash [`cdc74a81eed219be4427a45323da0e3b040c73e96389e2883f90519af647b554`](https://stellar.expert/explorer/testnet/tx/cdc74a81eed219be4427a45323da0e3b040c73e96389e2883f90519af647b554), report hash [`7c11f95c1cb1a7565dea3ee90eaad5c64d419cb9500821e8433a7f4163644d3e`](https://stellar.expert/explorer/testnet/tx/7c11f95c1cb1a7565dea3ee90eaad5c64d419cb9500821e8433a7f4163644d3e); J: register [`507cb35544b5653602a8de5644a1cdd331d5276833cfb7c2c9b06d15766cd1d3`](https://stellar.expert/explorer/testnet/tx/507cb35544b5653602a8de5644a1cdd331d5276833cfb7c2c9b06d15766cd1d3), record_payment [`6e980848716db48eedf50512ccadb91b6f9573eb704a78905ee8b8cf7acb529b`](https://stellar.expert/explorer/testnet/tx/6e980848716db48eedf50512ccadb91b6f9573eb704a78905ee8b8cf7acb529b), invoice hash [`09870b5376b30abf821b1d09097ad875e274197ba5758492988125448bc63223`](https://stellar.expert/explorer/testnet/tx/09870b5376b30abf821b1d09097ad875e274197ba5758492988125448bc63223), report hash [`0072314cbf1cd534e9e5cd77825b69c2897e1b04e0e7e18abec498707d668534`](https://stellar.expert/explorer/testnet/tx/0072314cbf1cd534e9e5cd77825b69c2897e1b04e0e7e18abec498707d668534) | **PASS** (30/30 read-back) |

**E replay detail:** baseline cursor `27464610755993601`; read-only rescan
summary `checked: 8, applied: 0, unmatched: 0, duplicates: 8, errors: []` for
the 8 hashes `50e265c4fd6d86b961a887224c6b85e2ff056b7032deb5270f7b5a98a40832e6`,
`a3a4fb13d4e7ff8eff42ef923490f0dfe5bde470deda46aebb26ac5b15326e2d`,
`00b4b841f5dd2973b166bcba6960de1b13cd11cece35b641122096deb4ce8c17`,
`390d7cd1b525bdd7bdad3e1391c8d42b7543eb68fca005697d821c7d4febd24d`,
`415219e8af26dc07271ff8811fdc8a542178c786aa8c6d033b0736ca9743aadf`,
`1e612a56d3f21dced78ad8707576ec9561c6f27e1e160d3da3b52e2ffb913cae`,
`601aec146bc2fdc9cce1887de77cf1b9be97d30ba854231838910e79194dd0a1`,
`e0f5e8cf5a40f12cfec02c6d997909388c957ae9ec44e766844ddb02bb56ae6e`.

**Case D/J resolution details:** D confirmed resolution
`dbec9a78-77f7-49e5-9a76-72e80c89c8c4` with deterministic score **55**, 1
suggestion, not ambiguous, original memo `SF-WRNG24` preserved, report/CSV
labelled `resolved manually`; honest report/CSV checks all passed. J confirmed
resolution `79a441a6-0868-48d5-917c-6ad9588bc7b3` with score **55**, 2
suggestions, not ambiguous, original memo `SF-WRGJ24` preserved, duplicate
re-process after resolution remained a no-op, report/CSV checks all passed.
Resolution attestation was `NOT_QUEUED` at D resolution time and later queued
and confirmed in case K (`09:03:26.799Z`→`09:03:37.753Z` UTC for D;
`09:03:49.744Z`→`09:04:01.895Z` UTC for J).

**Case K Soroban read-back:** canonical testnet contract
`CBKYCYPWWD73MBXB5ZD3UEUKTDV45JSB6SA5UTJUMPW546YWXL6E2HLT`, **30/30 MATCH**
(15 checks each for D and J: memo, customer hash/salt, merchant, amounts,
asset, payment identity/count, status, registration tx, invoice hash, report
hash). On-chain invoice hashes: D
`a4bc6533bf995d207e4de1556fee95889985283b21d38aa5ca08e6bba5b5053d`, J
`a36bf2ecb83ece0766c1703217a476be77970eeea0832648b18cbd067e6d9eef`;
report hashes: D
`ebaa5cd7c3f9163f48d509fa5f0e0ae42262aa9e231bee5ea635abbf1191060c`, J
`54ec2a17d54e23bd6accb9e587cfbdf68c4d235ad852a6e9a4423353f8175ffd`.

**Totals actually spent (all within batch caps):**

- **XLM from payers:** `2.1105238` XLM (`21,105,238` stroops) — cap `50 testnet XLM`, **OK**.
- **Test-token USDC invoiced:** `1.849844` USDC (`18,498,440` stroops) — cap `20 test-token USDC`, **OK**.
- **Payer 1 test-token USDC spent:** `0.3` USDC.
- **Base Sepolia USDC burned:** `1.2` USDC (`1,200,000` units) — cap `5 Base Sepolia USDC`, **OK**.
- **Base Sepolia ETH spent:** `0.000001420117810977` ETH (`1,420,117,810,977` wei).
- **Isolated store after batch:** 9 invoices, 10 payments, 2 resolutions (separate isolated temp store; default/hosted store untouched).

**Original proof-write crash and read-only reconstruction (honest note):**
The live batch completed all cases A–K, but the original proof write crashed
after execution because (1) case H compared the raw Horizon payment amount
`"0.1500000"` strictly against `"0.15"`, and (2) JSON serialization of viem
receipt `blockNumber` (a `BigInt`) failed in cases I/J. The runner was fixed to
compare normalized amounts (`fromStroops(toStroops(amount)) === "0.15"`) and to
serialize `blockNumber`/JSON safely. **No new live transactions were sent to
produce this proof file.** Instead, the proof was reconstructed read-only from
the intact isolated temp store left by the live run (10 invoices, 10 payments,
2 resolutions, 2 attestations, 2 cross-chain records) plus read-only Horizon,
Base Sepolia receipt/block/`eth_call`, and Soroban simulation/read queries.
Per-scan transient counters were not persisted, so A/H scan summaries and the E
replay total were reconstructed from the final state and a read-only
`scanWallets` replay; E's exact process clock time was not persisted and is
reported only as the bounded window between case H payment and case I burn. All
timestamps were normalized from the 432.5-second-ahead process clock to
Stellar/Base network UTC (WAT = UTC+1). Evidence integrity is preserved: every
hash and status in the table above is from the live run or a read-only
reconstruction against chain state; no offline test is labelled live.

## Trial 1 — 2026-12-24 phone trial (role-only)

**Label:** Trial 1 of **4 completed trials** on testnet (2 phone trials, 1
laptop Varial extension trial and 1 cross-chain Base Sepolia + Stellar testnet
trial), carried out by a role-only **Web3
developer/tester** (tester name not published). This is not a paying customer,
signup, or revenue. **Zero paying users and zero revenue remain.**

| Case | Invoice memo | Path / asset | Observed result | Notes |
|---|---|---|---|---|
| 1 | `SF-T5ZUW2` | USDC invoice, Base Sepolia → Stellar testnet CCTP | **`PAID`** | Burn succeeded; first mint failed because the hosted relayer secret was missing on Render, then failed with Stellar Contract #13 because the receiving wallet lacked the exact USDC trustline; after the correct trustline was added, resume completed and the invoice became `PAID`. |
| 2 | `SF-ND4WMJ` | XLM invoice, paid from Android wallet | **`PARTIAL -> PAID`** | Android send flow showed `Memo: None` with no clear memo field; payment arrived without memo, was caught in Unmatched, and was resolved manually. |
| 3 | `SF-WRCDPB` | XLM invoice, paid from Android wallet | **`OVERPAID`** | Amount exceeded the invoice; caught and shown as overpaid. |

Settlement report and CSV were checked for the trial invoices. **Stated
willingness-to-pay:** conditional **$9–19/month** (not a payment or validated
price). **Zero paying users, zero revenue.**

**Frictions found and fixes made:**

1. Phone Chrome showed "Pay with Varial" as installed but unavailable because
   the Android Varial app is not a browser extension. The pay page now detects
   mobile / missing extension and shows a manual-payment panel with copyable
   receiving wallet, exact amount, asset and memo, explaining that the laptop
   Varial extension auto-adds the memo, phone users can pay manually only if
   their wallet has a memo field or pay from Base inside MetaMask mobile
   browser, and missing/wrong memos go to Unmatched for merchant resolution.
   The desktop Varial flow is unchanged.
2. The Android Varial send flow showed `Memo: None`; mobile instructions now
   explicitly warn not to send without a memo if the wallet has no clear memo
   field, and that missing/wrong-memo payments land in Unmatched.
3. The hosted relayer secret was missing on Render. `CROSSCHAIN_RELAYER_SECRET`
   is now documented as required for hosted Base CCTP resume/mint (value only
   in Render's secret environment or local `.env`, never committed), and the
   missing-secret UI/API says the hosted relayer is not configured, the burn is
   saved, do not pay again, contact the operator and resume later.
4. The receiving wallet lacked the correct USDC trustline issuer
   `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5` and minting failed
   with raw Contract #13. USDC invoices now preflight the trustline on Horizon
   testnet **before** Base approve/burn, block the burn with the exact asset
   code + issuer to add, show trustline status/warning on the pay page and
   dashboard row, and re-check on resume with the same clear message.

## Trial 2 — 2026-12-24 phone trial (role-only)

**Label:** Trial 2 of **4 completed trials** on testnet (2 phone trials, 1
laptop Varial extension trial and 1 cross-chain Base Sepolia + Stellar testnet
trial), carried out by a role-only
**Studio ops/agency manager** (tester name not published). This is not a paying
customer, signup, or revenue. **Zero paying users and zero revenue remain.**

| Step / case | Invoice / memo | Observed result | Evidence / notes |
|---|---|---|---|
| 1 | `SF-KTBXNV` | **Verified on Stellar** | Tester verified the seeded confirmed invoice on Stellar. |
| 2 | `SF-NOPE99` → `SF-NOPE98` | **Resolved to `PAID`** | Wrong-memo payment reviewed in Unmatched and resolved to unpaid invoice `SF-NOPE98`; resolution confirmation set the invoice to `PAID`. |
| 3 | `SF-ZXS887` | **`PARTIAL -> PAID`** | Created 2 XLM invoice; missing-memo payments were caught in Unmatched and resolved manually until `PAID`. Tx hashes: [`2a3dcfea76156caf50edf67f19661c6e93d7960ddd71475769b801d2040b19aa`](https://stellar.expert/explorer/testnet/tx/2a3dcfea76156caf50edf67f19661c6e93d7960ddd71475769b801d2040b19aa) and [`e012439c5739e01e947778f601e59381201a75d39bdd5bbc4d6c141b68855a4a`](https://stellar.expert/explorer/testnet/tx/e012439c5739e01e947778f601e59381201a75d39bdd5bbc4d6c141b68855a4a). |
| 4 | `SF-46UR82` | **`OVERPAID`** | Created 2 XLM invoice; received 5 XLM and the invoice showed `OVERPAID`. Tx hash: [`aa1859a6cde7ee39ab27b32844c1ef6ce794c80bd5913feebeeec1f8bb9fcc45`](https://stellar.expert/explorer/testnet/tx/aa1859a6cde7ee39ab27b32844c1ef6ce794c80bd5913feebeeec1f8bb9fcc45). |

Settlement report and CSV were checked for the trial invoices. **Stated
willingness-to-pay:** conditional **$19/month** if mobile wallet connect/SEP-7
is smooth (not a payment or validated price). **Zero paying users, zero
revenue.**

**Feedback:**

- Mobile Varial connect was expected to work like MetaMask on Base.
- The SEP-7 button/QR was present, but Varial opened black/stuck.
- The Varial Android memo field was unclear.
- The tester liked unmatched resolution, clear `PARTIAL`/`PAID`/`OVERPAID`
  statuses, copyable manual fields, and the report/bookkeeping workflow.

**Current phone flow:** manual copy-and-paste is the main phone method (receiving
wallet, remaining balance, amount to send from the editable amount input, asset,
issuer for non-XLM assets and memo, each copyable). **Pay from Base MetaMask** is
second for USDC cross-chain. Desktop Chrome keeps Varial extension connect/sign
prominent. SEP-7 is not offered on the buyer page: it was tried and removed after
phone tests failed to open a wallet smoothly — in Trial 2 the SEP-7 link opened
Varial Android black/stuck, and in the 2026-12-25 phone test on invoice
`SF-Q7JM67` the QR scan decoded `web+stellar:pay` text correctly but the phone
treated it as text/Google search instead of opening a prefilled wallet, and
tapping Open in the Stellar wallet app did nothing; there is no completed SEP-7
payment proof.

**Buyer page update — built, offline-tested (2026-12-25):** editable buyer
amount before signing, defaulting to remaining balance, with projected `PARTIAL`/`PAID`/`OVERPAID` status and remaining after payment; destination,
asset, issuer and memo stay locked from the invoice. The edited amount applies to
manual fields, Varial extension prepare/submit, and Base MetaMask prepare (Base
rejects a non-zero 7th decimal because Base USDC has 6 decimals). Base
burn/relayer/CCTP logic is unchanged; no live signing or payments were performed
for this update.

**Next upgrade — documented, not built:** Stellar WalletConnect mobile
connect/sign. Reown dashboard maintenance blocked project ID creation on 24 Dec
2026, so this upgrade is **not claimed as built**. The manual copy panel and Base
Sepolia flow remain in place; SEP-7 was removed from the buyer flow on 2026-12-25
after phone tests failed to open a wallet smoothly (no completed SEP-7 payment
proof).

## Trial 3 — 2026-12-25 WAT laptop trial (role-only)

**Label:** Trial 3 of **4 completed trials** on testnet (2 phone trials, 1
laptop Varial extension trial and 1 cross-chain Base Sepolia + Stellar testnet
trial), carried out on a laptop with the **Varial
extension** by a role-only **Ops / Finance Lead (crypto startup)** (tester name
and photo not published; public quote permission **role only**). This is not a
paying customer, signup, or revenue. **Zero paying users and zero revenue
remain.**

| Field | Trial 3 record |
|---|---|
| Date | **2026-12-25 WAT** (UTC+1). Testnet ledger timestamps span `2026-12-24T22:54:59Z`–`2026-12-24T23:36:34Z`, i.e. 2026-12-24 23:54:59 WAT to 2026-12-25 00:36:34 WAT. |
| Commit | `c5d8fda` (tested build: editable buyer amount, Base-before-SEP-7 phone order, dashboard attestation wording; SEP-7 was later removed from the buyer flow on 2026-12-25). |
| Live testnet label | **LIVE Stellar testnet** (testnet only; no mainnet, no real funds). Laptop **Varial extension** trial. No Soroban attestation was submitted for these invoices; hosted demo auto-attestation is disabled for safety. |
| Tester role | **Ops / Finance Lead (crypto startup)** — role-only. Tester name and photo are private and not published. |
| Public quote permission | **Yes — role only**, no name or photo. |
| Receiving wallet | `GCZCUSAE2MO6WOEEGG5UMPA5ZZ4K6SZO2SW24HATXTYZ4YCFE63VX7GK` |
| Counts / WTP | **4 completed trials, 0 paying users, 0 revenue.** Conditional WTP **$19/month** (stated willingness-to-pay, not revenue). |
| Evidence file | [`proofs/trial-3.json`](../proofs/trial-3.json) |

**Invoices, statuses and verified full transaction hashes:**

| Invoice memo | Customer label | Invoice | Received | Observed status | Verified full tx hash(es) | Horizon check |
|---|---|---|---|---|---|---|
| `SF-U8UMVR` | loving crop | 2.0 XLM | 2.0 XLM | **`PAID`** (1 payment; pay page tx prefix `a97094942283...`) | [`a97094942283486ac3ef9c287288453546fcc22856602cd16ab40a246d07a0aa`](https://stellar.expert/explorer/testnet/tx/a97094942283486ac3ef9c287288453546fcc22856602cd16ab40a246d07a0aa) | HTTP 200, `successful: true`, memo `SF-U8UMVR`, ledger 6425848, `2026-12-24T22:54:59Z` |
| `SF-ZXTSMB` | loving crop a | 2.0 XLM | 1.0 XLM + 1.0 XLM = 2.0 XLM | **`PARTIAL -> PAID`** (2 payments; partial tx prefix `a7ac4e3a7a62...`) | partial 1.0 XLM [`a7ac4e3a7a629f5f592a6d7404545d5978abd19df41bd682438f94d378032e7c`](https://stellar.expert/explorer/testnet/tx/a7ac4e3a7a629f5f592a6d7404545d5978abd19df41bd682438f94d378032e7c); remaining 1.0 XLM [`66d7735ef3f3e8af5cebac1d72336ecd5713c2589bbbb29bbd69e8e1d1cf79af`](https://stellar.expert/explorer/testnet/tx/66d7735ef3f3e8af5cebac1d72336ecd5713c2589bbbb29bbd69e8e1d1cf79af) | both HTTP 200, `successful: true`, memo `SF-ZXTSMB`, ledgers 6426314 and 6426320, `2026-12-24T23:33:49Z` and `2026-12-24T23:34:19Z` |
| `SF-MEZJEJ` | loving crop b | 2.0 XLM | 5.0 XLM | **`OVERPAID`** (1 payment) | [`598729d572f69217915446a6a42424d5f284f9547aff2000e20ddae846832913`](https://stellar.expert/explorer/testnet/tx/598729d572f69217915446a6a42424d5f284f9547aff2000e20ddae846832913) | HTTP 200, `successful: true`, memo `SF-MEZJEJ`, ledger 6426347, `2026-12-24T23:36:34Z` |

Full hashes above were taken from the live `/api/invoices` response and
`/api/report.csv`, then verified directly against Horizon; no full hash was
invented from a displayed prefix. The prefixes shown for pay-page display are
labelled as prefixes only.

**Report and CSV checked:** live `GET /api/report.json` returned **13 invoices**:
**5 `PAID`**, **2 `PARTIAL`**, **2 `OVERPAID`**, **4 `UNPAID`**, and **2
unmatched payments**. The downloaded `GET /api/report.csv` had **14 lines**
(header + 13 invoice rows) and included the exact full hashes, received amounts,
statuses and receiving wallet for the three Trial 3 invoices. Report/CSV were
clean for bookkeeping feedback (below).

**Feedback (role-only):**

- Desktop **Varial extension** flow was smooth.
- Full payment, partial → remaining payment, and overpaid payment (by editing
  the amount before signing) all worked; dashboard showed **`PAID`**,
  **`PARTIAL` → `PAID`**, and **`OVERPAID`** accurately.
- Memo was added automatically; projected status was clear.
- Report and CSV download were clean for bookkeeping.
- Confusing issues found and fixed: the amount was initially locked to the
  remaining balance, which blocked partial/overpaid payments through the
  extension → fixed with editable buyer amount before signing; **"Not confirmed
  on-chain"** wording was confusing after payment succeeded → fixed dashboard
  wording (`Payment on Horizon · Soroban attestation not submitted` for
  unattested Horizon-paid rows).
- Conditional WTP **$19/month** because the desktop extension, automatic memo
  and CSV/settlement exports cut manual bookkeeping (**stated
  willingness-to-pay, not revenue**). **Zero paying users and zero revenue
  remain.**

**Reproduction / check method** (read-only; no live signing, payment,
attestation submission or secret changes were made for this docs update):

```bash
curl -s "https://settleflow-stellar.onrender.com/api/invoices?token=demo-merchant-token"
curl -s "https://settleflow-stellar.onrender.com/api/report.json?token=demo-merchant-token"
curl -s "https://settleflow-stellar.onrender.com/api/report.csv?token=demo-merchant-token"
curl -s "https://horizon-testnet.stellar.org/transactions/<full-tx-hash>"
```

Check `SF-U8UMVR`, `SF-ZXTSMB` and `SF-MEZJEJ` in the invoices response and CSV,
confirm the report summary totals, and verify each full hash at the Horizon
`/transactions/<hash>` endpoint (HTTP 200, `successful: true`, matching memo
`SF-...`, ledger/time above). The hosted `demo-merchant-token` is the documented
public demo token.

## Trial 4 — 2026-12-25 WAT cross-chain trial (role-only)

**Label:** Trial 4 of **4 completed trials** on testnet (2 phone trials, 1
laptop Varial extension trial and 1 cross-chain Base Sepolia + Stellar testnet
trial), carried out as a **cross-chain Base Sepolia + Stellar testnet** trial by
a role-only **Freelance developer / remote contractor** (tester name, photo and
customer label not published; public quote permission **role only**). This is
not a paying customer, signup, or revenue. **Zero paying users and zero revenue
remain.**

| Field | Trial 4 record |
|---|---|
| Date | **2026-12-25 WAT** (UTC+1). Testnet timestamps span `2026-12-25T00:18:09Z`–`2026-12-25T00:35:54Z`, i.e. 2026-12-25 01:18:09–01:35:54 WAT; invoices were created `00:15:02Z`–`00:30:11Z`. |
| Commit | `52374d9` (tested build: SEP-7 removed from the buyer flow; Trial 4 cross-chain Base CCTP + Stellar payments). |
| Live testnet label | **LIVE Base Sepolia CCTP + Stellar testnet** (testnet only; no mainnet, no real funds). No Soroban attestation was submitted for these invoices; hosted demo auto-attestation is disabled for safety. |
| Tester role | **Freelance developer / remote contractor** — role-only. Tester name and photo are private and not published. Customer labels are private and omitted. |
| Public quote permission | **Yes — role only**, no name, photo or customer label. |
| Receiving wallet | `GBM6XPTZ7GJFZY4A32EAFDGSLWA4NST4BQWLZ7HGUTJZZUHAAQV5763F` |
| USDC issuer | `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5` |
| Counts / WTP | **4 completed trials, 0 paying users, 0 revenue.** Conditional WTP **$5–9/month starter or pay-per-invoice**; **$19/month steep for a solo freelancer** (stated willingness-to-pay, not revenue). |
| Evidence file | [`proofs/trial-4.json`](../proofs/trial-4.json) |

**Invoices, statuses and verified full transaction hashes** (customer labels
intentionally omitted):

| Invoice memo | Invoice | Received | Observed status / source | Verified Base burn hash(es) | Verified Stellar tx hash(es) | Horizon / CCTP check |
|---|---|---|---|---|---|---|
| `SF-RT5QFH` | 5.0 USDC | 5.0 USDC | **`PAID`** (1 payment, full Base CCTP) | [`0xf59e7e79f5de789f9bb2fc62c3a49ef925d5cc1561566d33d9d34e52eee3e8af`](https://sepolia.basescan.org/tx/0xf59e7e79f5de789f9bb2fc62c3a49ef925d5cc1561566d33d9d34e52eee3e8af) — burn 5.00065 USDC, fee 0.00065 USDC | Stellar mint [`a9b6116bbe5aef806b3e92b85808e56e6b201c81d40dff5506974a8087a42148`](https://stellar.expert/explorer/testnet/tx/a9b6116bbe5aef806b3e92b85808e56e6b201c81d40dff5506974a8087a42148) | Base receipt status `0x1`, block 76180102, `2026-12-25T00:18:09Z`; Iris `complete`, `destinationMintTxHash` matches; Horizon HTTP 200, `successful: true`, ledger 6426848, `2026-12-25T00:18:19Z`, `memo_type: none`, CCTP hook memo `SF-RT5QFH`, 5.0 USDC credited to receiving wallet |
| `SF-MB2GVV` | 3.0 USDC | 2.0 USDC Base + 1.0 USDC Stellar = 3.0 USDC | **`PARTIAL -> PAID`** (2 payments, mixed Base CCTP + Stellar) | [`0x34838f862c48bd315c705f82ef63e5caa602d75340d359c293c0c7b7c8ff4578`](https://sepolia.basescan.org/tx/0x34838f862c48bd315c705f82ef63e5caa602d75340d359c293c0c7b7c8ff4578) — burn 2.00026 USDC, fee 0.00026 USDC | Base mint [`70933db2affb42b81320276e7906e79b99301b265e38f70ef25426dcc6e3e447`](https://stellar.expert/explorer/testnet/tx/70933db2affb42b81320276e7906e79b99301b265e38f70ef25426dcc6e3e447); Stellar completion [`8b8e4cf212e0b24e74dc4abd723bc282824c0124c0382867ab92a3fe5293bf5b`](https://stellar.expert/explorer/testnet/tx/8b8e4cf212e0b24e74dc4abd723bc282824c0124c0382867ab92a3fe5293bf5b) | Base mint: Iris `complete`, Horizon HTTP 200, `successful: true`, ledger 6426886, `2026-12-25T00:21:29Z`, CCTP hook memo `SF-MB2GVV`, 2.0 USDC credited; Stellar completion: Horizon HTTP 200, `successful: true`, memo text `SF-MB2GVV`, ledger 6426966, `2026-12-25T00:28:09Z`, 1.0000000 USDC to receiving wallet |
| `SF-Q7JM67` | 10.0 USDC | 10.0 USDC | **`PAID`** (1 payment, full Base CCTP) | [`0x39c638bd6f8ca226e3fb27d1d67f0cfd1ae8b62102eabbe356ef24b651302b4a`](https://sepolia.basescan.org/tx/0x39c638bd6f8ca226e3fb27d1d67f0cfd1ae8b62102eabbe356ef24b651302b4a) — burn 10.0013 USDC, fee 0.0013 USDC | Stellar mint [`330fe746753bbab0ce1898ff377381d0547bbe202596f8c5dc807568e07df04d`](https://stellar.expert/explorer/testnet/tx/330fe746753bbab0ce1898ff377381d0547bbe202596f8c5dc807568e07df04d) | Base receipt status `0x1`, block 76185360, `2026-12-25T00:35:40Z`; Iris `complete`, `destinationMintTxHash` matches; Horizon HTTP 200, `successful: true`, ledger 6427059, `2026-12-25T00:35:54Z`, `memo_type: none`, CCTP hook memo `SF-Q7JM67`, 10.0 USDC credited to receiving wallet |

`SF-RT5QFH` was the first of the three invoices and first incoming payment on the
shared receiving wallet (`createdAt` `2026-12-25T00:15:02.933Z`, mint
`00:18:19Z`), followed by `SF-MB2GVV` (created `00:19:48Z`) and `SF-Q7JM67`
(created `00:30:11Z`). Total received across the three invoices: **18.0 USDC
testnet**.

Full hashes were checked against the live `/api/invoices` response,
`/api/report.csv`, Base Sepolia receipts/RPC and Circle Iris attestations, then
verified directly on Horizon for the Stellar transactions; no full hash was
invented from a displayed prefix. For CCTP mints, the invoice memo is carried in
the CCTP hook and forwarder event; the Stellar mint transactions themselves have
`memo_type: none` and should not be described as carrying a Stellar text memo.

**Report and CSV checked:** live `GET /api/report.json` returned **13 invoices**:
**6 `PAID`**, **2 `PARTIAL`**, **1 `OVERPAID`**, **4 `UNPAID`**, and **2
unmatched payments**. The downloaded `GET /api/report.csv` had **14 lines**
(header + 13 invoice rows) with the exact full hashes, received amounts,
statuses and receiving wallet for the three Trial 4 invoices. Report/CSV were
straightforward for feedback (below).

**Feedback (role-only):**

- Cross-chain Base Sepolia → Stellar testnet worked; dashboard showed **`PAID`**
  on all three invoices, and the mixed 3.0 USDC invoice showed **`PARTIAL ->
  PAID`**.
- Memo was carried automatically from Base; reconciliation was clean for both
  Base-only and Base + Stellar payments.
- Report and CSV were straightforward.
- Confusing: waiting for the CCTP Stellar mint felt uncertain; tester wants live
  progress such as **“Bridging / Waiting for Stellar mint...”**.
- The USDC trustline must be set before transfer; non-technical users may trip
  if it is not flagged upfront.
- Conditional WTP **$5–9/month starter or pay-per-invoice**; **$19/month steep
  for a solo freelancer** (**stated willingness-to-pay, not revenue**). **Zero
  paying users and zero revenue remain.** Tester name and customer label are not
  published.

**Requested improvements (implemented after Trial 4; offline-tested, no new live
payment):**

- **Live Base→Stellar CCTP progress:** while `/base/process` is running, the
  buyer page polls read-only `GET /api/pay/:memo/base/status?token=…&burnTxHash=…`
  and shows six steps: **Connect MetaMask → Approve USDC → Burn on Base →
  Bridging / Waiting for Stellar mint... → Minted on Stellar → Invoice updated
  PARTIAL/PAID/OVERPAID**. Completed/current/waiting/error-resume states are
  shown; minted/invoice steps only complete after backend/Horizon confirmation.
  The status route is owner-checked and private-token gated, exposes no merchant
  data, and does not change burn/relayer/mint logic.
- **Upfront USDC trustline warning:** every non-private USDC buyer view shows a
  callout inside the Base card above the pay button, checks the receiving
  wallet's exact testnet USDC trustline and warns **“Do not send yet”** when it
  is missing, with pending, error and confirmed states. The warning shows the
  issuer with a Copy button and tells the buyer to add the USDC trustline first,
  then retry. Existing server-side `NO_TRUSTLINE` guards for prepare/process
  remain.

**Reproduction / check method** (read-only; no live signing, payment,
attestation submission or secret changes were made for this docs update):

```bash
curl -s "https://settleflow-stellar.onrender.com/api/invoices?token=demo-merchant-token"
curl -s "https://settleflow-stellar.onrender.com/api/report.json?token=demo-merchant-token"
curl -s "https://settleflow-stellar.onrender.com/api/report.csv?token=demo-merchant-token"
curl -s "https://horizon-testnet.stellar.org/transactions/<full-stellar-tx-hash>"
curl -s -X POST "https://sepolia.base.org" -H 'Content-Type: application/json' \
  --data '{"jsonrpc":"2.0","id":1,"method":"eth_getTransactionReceipt","params":["<base-burn-hash>"]}'
curl -s "https://iris-api-sandbox.circle.com/v2/messages/6?transactionHash=<base-burn-hash>"
```

Check `SF-RT5QFH`, `SF-MB2GVV` and `SF-Q7JM67` in the invoices response and CSV,
confirm the report summary totals, verify the four Stellar hashes on Horizon, and
confirm the three Base burn receipts plus Circle Iris `destinationMintTxHash`
matches. The hosted `demo-merchant-token` is the documented public demo token.

## Adversarial audit batch — 2026-12-24 (offline only)

**Label:** offline/simulated only. No live testnet payments, contract deploys,
new attestation transactions, or new proof files/hashes were created in this
batch. The batch used local temp stores, mocked Horizon/Soroban/Postgres
interfaces, ephemeral servers and simulated engine cases. Existing live proof
rows below are unchanged and are not claimed as part of this batch.

**Scope:** attacker and strict-judge review of demo reset isolation, merchant
auth/tenant isolation, unmatched resolution edge cases, seeded `SF-KTBXNV`
attestation, due dates/ranking, JSON + mock-Postgres persistence, report/CSV/
HTML/dashboard/buyer agreement, replay/idempotency, malformed/oversized input,
CSV/HTML injection/private-token leakage, and the README three-step judge path.
Only reproduced bugs were fixed; no features added.

**Real bugs reproduced and fixed:**

1. **Tenant payment attribution under memo collisions** (`server/store.js`,
   `Store.paymentBelongsToTenant`). An exclusive-tenant wallet payment was
   hidden when its memo matched another tenant's invoice on another wallet or
   existed as a duplicate memo globally, because matching invoices were looked
   up across all wallets. Shared-wallet matching also checked a global memo
   list before checking the receiving wallet. **Fix:** exclusive-wallet
   ownership is sufficient for attribution; shared-wallet memo matching is
   scoped to invoices on `payment.to` and still fails closed for missing,
   unknown or ambiguous memos.
2. **Legacy default resolution undo returned 404** (`server/resolutions.js`,
   `undoResolution`). Persisted resolutions without `tenantId` are treated as
   `default` by listing, audit, resolution selection and engine logic, but undo
   compared `undefined !== tenantId` and rejected the default tenant. **Fix:**
   normalize a missing `tenantId` to `DEFAULT_TENANT`; another tenant still
   receives 404.

**Batch results** (all commands run offline from repo root; date 2026-12-24):

| Batch | Commit | Command | Label | Result | Exit |
|---|---|---|---|---|---|
| Pre-fix reproduction | `306b00c` + uncommitted `test/adversarial.test.js` | `node --test test/adversarial.test.js` | offline unit/store, no network | **7 passed, 3 failed** — exactly the two reproduced bugs (3 tests) | 1 |
| Post-fix targeted regression | `306b00c` + working-tree fixes/tests (later `fb099c5`) | `node --test test/adversarial.test.js test/auth-persistence.test.js test/demo-reset-isolation.test.js test/resolve-unmatched.test.js test/resolve-unmatched-api.test.js test/seed-attestation.test.js` | offline, mocked network/Postgres, temp stores | **66 passed, 0 failed** | 0 |
| README/docs contract check | `306b00c` + working-tree fixes/tests | `node --test test/phase6.test.js` | offline docs test | **5 passed, 0 failed** | 0 |
| Full suite before commit | `306b00c` + working-tree fixes/tests | `npm test` | offline, includes mocked Horizon/Soroban/Postgres + simulated engine | **595 passed, 0 failed** (153.2s) | 0 |
| Cargo contract tests before commit | `306b00c` + working-tree fixes/tests | `cargo test --manifest-path contracts/settlement-registry/Cargo.toml` | offline Rust/Soroban contract tests | **11 passed, 0 failed** | 0 |
| Clean commit full suite run 1 | `fb099c5` | `npm test` | offline, no live network | **595 passed, 0 failed** (134.3s) | 0 |
| Clean commit full suite run 2 | `fb099c5` | `npm test` | offline, no live network | **595 passed, 0 failed** (139.7s) | 0 |
| Clean commit adversarial rerun | `fb099c5` | `node --test test/adversarial.test.js` | offline, no live network | **10 passed, 0 failed** | 0 |
| Clean commit cargo contract tests | `fb099c5` | `cargo test --manifest-path contracts/settlement-registry/Cargo.toml` | offline Rust/Soroban contract tests | **11 passed, 0 failed** | 0 |
| Docs-update verification | `fb099c5` code + docs-only commit on top | `node --test test/phase6.test.js` | offline docs contract check | **5 passed, 0 failed** | 0 |

**New regression coverage:** `test/adversarial.test.js` (10 tests) covers
exclusive-wallet memo collisions, shared-wallet scoping/fail-closed behavior,
legacy resolution undo + tenant 404, duplicate Horizon pages/operations,
idempotent confirm/undo and attestation retries/duplicate contract errors,
report/CSV/HTML/dashboard/buyer agreement with hostile-field escaping and no
private-token leakage, seeded due dates/ranking/real Verify URL and reset
persistence, JSON + mocked Postgres persistence without duplication, and
malformed invoice/date/wallet/asset/resolution input rejection.

**Reproduction commands:**

```bash
node --test test/adversarial.test.js
node --test test/auth-persistence.test.js test/demo-reset-isolation.test.js test/resolve-unmatched.test.js test/resolve-unmatched-api.test.js test/seed-attestation.test.js
npm test
cargo test --manifest-path contracts/settlement-registry/Cargo.toml
```

**Proof references (real, pre-existing; not created by this batch):**
`seed/demo-store.json` and `proofs/onchain-registry.json` (canonical contract
`CBKYCYPWWD73MBXB5ZD3UEUKTDV45JSB6SA5UTJUMPW546YWXL6E2HLT`, `SF-KTBXNV`
registration tx `4cb73b37080eba4be32869a30e5be16a6c088ca473bfd5c8d7da2e92bf0156a8`,
18/18 MATCH), and the seeded copy of real wrong-memo tx
`b14f31e306e2e68c5dfea610e7a0ed22ebb8cc18befeb84e17a6c2a7d781eebe`.
No new live evidence is claimed.

## Final proof table — true numbers, all Stellar testnet (offline/simulated marked)

| Proof | Result | Honest label | Evidence |
|---|---|---|---|
| **Fresh live batch A–K — 2026-12-24** (XLM exact/partial/overpay/wrong-memo + resolve, USDC test-token exact/partial, XLM→USDC path payment, replay no-double-counting, Base Sepolia CCTP exact + wrong-memo resolve, canonical Soroban attestation read-back) | **11/11 passed** — 30/30 Soroban read-back MATCH; totals: 2.1105238 XLM spent, 1.849844 test-token USDC invoiced, 1.2 Base Sepolia USDC burned; all caps OK; proof file reconstructed read-only after original write crash (no new transactions) | **LIVE Stellar testnet / Base Sepolia** (full table and honest reconstruction note above) | `proofs/live-testnet-batch-2026-12-24.json` |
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
| **Soroban contract unit tests** (`cargo test`, 11 tests) | **11/11 passed** — trusted-operator constructor, operator-only writes (merchant stored without signature), attacker with own signature rejected on every write, duplicate operation/tx rejected, multi-op one tx counts, legacy fallback rejected | offline Rust tests + wasm build | `contracts/settlement-registry/src/lib.rs` |
| **Resolve unmatched payment — judge demo (seeded copy)** | **Seeded unpaid invoice `SF-NOPE98` paired with a clearly labelled seeded copy of the real Step 2 wrong-memo testnet tx `b14f31e306e2e68c5dfea610e7a0ed22ebb8cc18befeb84e17a6c2a7d781eebe` (memo `SF-NOPE99`, 7 XLM)** — deterministic suggestions rank `SF-NOPE98` first (score 135 vs next 55, not ambiguous); one confirmation resolves to `PAID` with received `7.0`; undo before attestation restores `UNPAID` and keeps audit history; reset demo restores the seed. **Not a new live testnet payment** (seeded copy of existing real tx). New resolution attestation path uses canonical contract `CBKYCYPWWD73MBXB5ZD3UEUKTDV45JSB6SA5UTJUMPW546YWXL6E2HLT` in offline mocked tests; **no new live attestation tx claimed**. | **seeded copy of real Step 2 testnet tx + offline mocked tests** | `proofs/resolve-unmatched.json`, `test/resolve-unmatched.test.js`, `test/resolve-unmatched-api.test.js` |
| **Seeded demo invoices** | **9 invoices in seed (10 payments, 2 unmatched)**; hosted boot adds `SF-DMUSDC` = 10 total — seeded proof state, not live. Includes `SF-NOPE98` judge-demo pairing paired with the seeded copy of real tx `b14f31e306e2e68c5dfea610e7a0ed22ebb8cc18befeb84e17a6c2a7d781eebe` | TESTNET proof state (seeded copy clearly labelled) | `seed/demo-store.json` |
| `test/hard100.test.js` — hard tests round 2 | **100/100 passed, exit 0** | offline, no network | `test/hard100.test.js` |
| `test/hard200.test.js` — hard tests round 3 | **200/200 passed, exit 0** | offline, no network | `test/hard200.test.js` |
| Hard suite stress — **hard + hard100 + hard200 = 309 tests, ×50 consecutive runs** (earlier baseline before 2026-12-23 auth/persistence edits; not rerun in this pass) | **50/50 runs passed, 309/309 each, 0 failures, exit 0** (historical) | offline, no network | `test/hard*.test.js` |
| `test/agent.test.js` — any-asset payment / agent link | **16/16 passed, exit 0** | offline, no network | `test/agent.test.js` |
| `test/agentpay.test.js` — agent auto-pay / private link | **16/16 passed, exit 0** | offline, no network | `test/agentpay.test.js` |
| `test/crosschain.test.js` — CCTP V2 cross-chain settlement | **17/17 passed, exit 0** | offline, no network | `test/crosschain.test.js` |
| `test/base-pay.test.js` — Pay from Base (Phase 4): fee gross-up, plan/calldata, token-gated buyer endpoints, burn ownership, pay.html wallet/progress/resume, editable Base amount | **41/41 passed, exit 0** | offline, mocked EIP-1193 wallet/Base RPC/server endpoints — no live browser-wallet burn claimed | `test/base-pay.test.js` |
| `test/endpoints.test.js` — endpoint audit + regressions | **17/17 passed, exit 0** | offline, no network | `test/endpoints.test.js` |
| `test/volume2.test.js` — Volume 2 planners + simulations | **4/4 passed, exit 0** | offline, no network | `test/volume2.test.js` |
| `test/dedup-identity.test.js` — operation-id/paging-token dedup | **6/6 passed, exit 0** | offline, no network | `test/dedup-identity.test.js` |
| `test/auth-persistence.test.js` — merchant token auth + tenant isolation + atomic persistence/recovery | **25/25 passed, exit 0** | offline, no network | `test/auth-persistence.test.js` |
| `test/merchant-pg.test.js` — Phase 5: one active token per merchant tenant, ordered Postgres snapshot queue, redeploy simulation, HTTP wait/fail-closed on 503 | **9/9 passed, exit 0** | offline, fake `pg` pool + ephemeral server — this test does not exercise live Neon connectivity | `test/merchant-pg.test.js` |
| `test/phase6.test.js` — Phase 6: GitHub Actions workflow, route-module split, README cleanup and docs link checks | **4/4 passed, exit 0** | offline, no network | `test/phase6.test.js` |
| `test/freighter.test.js` — Varial (formerly Freighter) pay-button flow (Prepare/Submit API + pay-page UI), editable buyer amount and phone card order | **37/37 passed, exit 0** | offline, mocked wallet/Horizon | `test/freighter.test.js` |
| `test/attestation.test.js` — auto-attestation, watcher sync, retries, verify links | **23/23 passed, exit 0** | offline, mocked Soroban invoke | `test/attestation.test.js` |
| `test/payment-verification.test.js` — independent Horizon verification before attestation: exact tx/operation match, evidence persistence, wrong recipient/asset/issuer/amount/memo, failed tx, missing/unverified payment, duplicate replay, forged manual resolution, CCTP mint verification | **12/12 passed, exit 0** | offline, mocked Horizon and Soroban invoke | `test/payment-verification.test.js` |
| `test/horizon-pagination.test.js` — multi-page wallet scans, page boundaries, duplicate/overlapping pages, operation-id dedup, safe cursor persistence, crash restart and busy-wallet rate limits | **7/7 passed, exit 0** | offline, mocked Horizon, temp stores | `test/horizon-pagination.test.js` |
| `test/resolve-unmatched.test.js` — deterministic suggestions, confirm/undo, attestation lifecycle, persistence, report/CSV/buyer agreement, demo seed | **20/20 passed, exit 0** | offline, mocked Soroban invoke, fake Postgres snapshot pool | `test/resolve-unmatched.test.js` |
| `test/resolve-unmatched-api.test.js` — merchant auth gate, tenant/shared-wallet isolation, simultaneous double-click resolution, undo lock, buyer/report/CSV agreement, demo reset | **5/5 passed, exit 0** | offline, ephemeral server + temp store | `test/resolve-unmatched-api.test.js` |
| `test/seed-attestation.test.js` — seeded `SF-KTBXNV` proof match, reset persistence, mismatch/missing-proof rejection | **4/4 passed, exit 0** | offline, no network | `test/seed-attestation.test.js` |
| `test/demo-reset-isolation.test.js` — adversarial default demo reset with shared wallet + second tenant byte-for-byte unchanged | **1/1 passed, exit 0** | offline, ephemeral server + temp store | `test/demo-reset-isolation.test.js` |
| **Full suite — total (historical baseline)** (`npm test`, offline) | **585/585 passed, 0 failed, exit 0** | offline, no network | `npm test` |
| **Adversarial audit — `test/adversarial.test.js`** (2026-12-24, commit `fb099c5`) | **10/10 passed, exit 0** (pre-fix repro was 7 passed / 3 failed, exit 1) | offline, no network | `test/adversarial.test.js` |
| **Full suite — adversarial audit batch** (`npm test`, offline, 2026-12-24, commit `fb099c5`) | **595/595 passed, 0 failed, exit 0** — two clean-commit runs; targeted regression 66/66 exit 0; `cargo test` **11/11 passed, 0 failed, exit 0** | offline, no network; mocked Horizon/Soroban/Postgres and simulated engine — **not live testnet proof** | `npm test`, `cargo test --manifest-path contracts/settlement-registry/Cargo.toml` |
| **Full suite — live-batch docs + UI clarity** (`npm test`, offline, 2026-12-24, pre-commit working tree) | **597/597 passed, 0 failed, exit 0** (144.99s); `cargo test` **11/11 passed, 0 failed, exit 0** | offline, no network; mocked Horizon/Soroban/Postgres and simulated engine — **not live testnet proof** | `npm test`, `cargo test --manifest-path contracts/settlement-registry/Cargo.toml` |
| **Full suite — Horizon verification before attestation** (`npm test`, offline, 2026-12-29, branch `settleflow-payment-verification`) | **640/640 passed, 0 failed, exit 0** (148.01s); `cargo test` **11/11 passed, 0 failed, exit 0** | offline, no network; mocked Horizon/Soroban/Postgres and simulated engine — **not live testnet proof** | `npm test`, `cargo test --manifest-path contracts/settlement-registry/Cargo.toml` |
| **Full suite — Horizon pagination** (`npm test`, offline, 2026-12-29, `master`) | **647/647 passed, 0 failed, exit 0**; `cargo test` **11/11 passed, 0 failed, exit 0** | offline, no network; mocked Horizon/Soroban/Postgres and simulated engine — **not live testnet proof** | `npm test`, `cargo test --manifest-path contracts/settlement-registry/Cargo.toml` |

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
[Merchant auth, tenant isolation & persistence](operations.md#merchant-auth-tenant-isolation--persistence).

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
`503 RELAYER_NOT_CONFIGURED` with the hosted-relayer-not-configured message
when unset) and the private invoice token; missing/wrong tokens return `403`.
USDC invoices preflight the receiving wallet's testnet USDC trustline
(`GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`) before Base
approve/burn and again on resume; missing trustlines are blocked with `400
NO_TRUSTLINE` and the exact asset code + issuer. The Phase 4 automated browser
suite is **offline tested** (`test/base-pay.test.js`, mocked
wallet/Base RPC/Iris); a **real phone trial** completed `SF-T5ZUW2` from Base
Sepolia to Stellar `PAID` (see Trial 1 above), while the script-driven live
CCTP proof files above remain separate.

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

## Step 3 detail — Soroban `settlement-registry` on testnet (single-operator constructor-auth contract, 2026-12-24)

Contract rebuilt to wasm from `contracts/settlement-registry` (`soroban-sdk 22.0.0`,
Rust 1.100.1, target `wasm32-unknown-unknown --release`) with a trusted operator
stored at deploy time via `__constructor`, `require_operator` on all writes
(returning `Unauthorized = 6` for any other address) followed by
`operator.require_auth()`, merchant addresses stored as data with no merchant
signature required, operation-level payment identity, duplicate-attestation
rejection, extended instance/persistent storage TTLs (30-day threshold, 90-day
extension), structured events for invoice registration, payments and hash
commits, and 11 Rust unit tests. Deployed to Soroban TESTNET via Soroban RPC
with `@stellar/stellar-sdk` 17.5.0. Deployer/invoker: MERCHANT1
(`GBTEHTVE…IPR2E`); the secret stays in `.env` only.

| Item | Value |
|---|---|
| **Contract ID (canonical, single-operator constructor-auth contract)** | `CBKYCYPWWD73MBXB5ZD3UEUKTDV45JSB6SA5UTJUMPW546YWXL6E2HLT` |
| Wasm sha256 | `fcad897e81dc64292685884aa0094f7d5ab5d982d29a352a29d0faf03391aa25` (32,290 bytes) |
| Wasm upload tx | `ba0202b4f0645e74101303b9c844ed79e50b602aa2b560ac9ea31bebfdf44289` (SUCCESS) |
| Deploy tx | `c9b38188fda7a2f4a6b8bb65fbe1194717e245d29c5ed0b2948961e5ea793cc1` (SUCCESS, ledger 6409152) |
| Proof files | `proofs/soroban-deploy.json`, `proofs/onchain-registry.json` |

On-chain attestation of the Step 2 proof invoice **`SF-KTBXNV`** ("Exact Co"
off-chain; salted customer hash on-chain, 5.0 XLM, received 5.0 XLM, status
`PAID`, payment tx
`d65ba75e58fa4fbb786bc47c33c2dbad7d6b2d6f63c9c2a6e23d3778b9d0f795`):

| Step | Contract call | Tx hash (all SUCCESS) |
|---|---|---|
| Register invoice | `register_invoice(operator, merchant, SF-KTBXNV, customer_hash 1b6507f7…81fca, 50000000 stroops, NativeXlm, due_date)` | `4cb73b37080eba4be32869a30e5be16a6c088ca473bfd5c8d7da2e92bf0156a8` |
| Record payment | `record_payment(operator, SF-KTBXNV, {tx_id, operation_id, from, 50000000, NativeXlm})` | `e5232f6f3064c51d88f2959b43356a6abb7836936f85d0a8d0c7e2b0d1cd7c9e` |
| Commit invoice hash | `record_invoice_hash(operator, SF-KTBXNV, 84c63274…d5efe)` | `58b8b0eac0e776799be97156f19eb28ad610decd499839f8cf735cc820cbf517` |
| Commit report hash | `record_report_hash(operator, SF-KTBXNV, c5d761a2…7851)` | `ee32f302c7ba5ab1fa23cf37fc8ef2c09cdf042a4b251b27875aed1dc3168c7d` |

Hash commitments (sha256 of canonical, key-sorted JSON — see
`scripts/lib/attest.js`):

- Invoice hash `84c632745781162189ffa3e7c33798cad5a8e5902566126d81c17f6a970d5efe`
  = sha256 of `{memo_code, customer_hash, amount_stroops, asset, due_date, payments[]}`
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
`record_report_hash` (trusted operator auth), `get_report_hash`. Writes extend
instance and persistent storage TTLs (30-day threshold to 90 days) and publish
events for invoice registration, payments and hash commits. The contract is a
registry/attestation log: it does not custody funds or move value.

**Trust model:** the deployer address stored by `__constructor` is the single
trusted operator and the only authorized writer. Every write function calls
`require_operator`, which rejects any other caller with `Unauthorized` before
requiring the stored operator's signature. The `merchant` field is stored data
only; no merchant signature is required, so the contract does not
cryptographically prove merchant ownership of that address. All security rests
on protecting the operator secret (kept in `.env` only); read functions are
public.

**Pre-attestation Horizon verification (backend, 2026-12-29):** before any
`register_invoice` / `record_payment` flow submits a payment attestation, the
backend independently re-fetches the transaction and operation from Stellar
Horizon and verifies: transaction success and ledger, recipient wallet,
asset/issuer, amount, and memo (classic payments) or the CCTP `mint_and_forward`
hook, forwarder contract, net amount and delivered balance change (CCTP mints).
The verification evidence (tx hash, ledger, operation id, checked fields,
timestamp) is persisted with the attestation record; mismatched, failed,
missing or unverified payments are blocked with a `FAILED` error state, and a
duplicate on-chain operation already attested for another invoice is rejected
(`REJECTED`, no second `record_payment`). This verification is performed by the
backend, not by the Soroban contract: the contract remains a **trusted-operator
registry**, not independent payment proof or a trustless oracle. Offline
adversarial coverage is in `test/payment-verification.test.js` (12/12 passed).

Rust unit tests (`cargo test`, 11/11 passing) cover: status flow, register
requiring operator auth and storing merchant without a signature,
payment/hash commit auth, an attacker signing with their own address rejected
as `Unauthorized` on every write, duplicate operation attestation rejected,
duplicate legacy tx id rejected, two operations in one transaction both counted
with replay rejected, legacy fallback after a modern operation in the same
transaction rejected, storage TTL extension and event payloads, and rejected
writes emitting no events.

### Hosted demo seeded attestation (`SF-KTBXNV`)

The hosted demo seeds the confirmed on-chain record for `SF-KTBXNV` from
`proofs/onchain-registry.json` only, and validates the seeded invoice exactly
before exposing any verified attestation link (dashboard labels it **Verify attestation on Stellar**; full buyer page uses **Verify on Stellar**):

- Canonical contract `CBKYCYPWWD73MBXB5ZD3UEUKTDV45JSB6SA5UTJUMPW546YWXL6E2HLT`
  (proof `18/18 MATCH`, `allMatch: true`; deploy tx
  `c9b38188fda7a2f4a6b8bb65fbe1194717e245d29c5ed0b2948961e5ea793cc1`).
- Invoice `SF-KTBXNV`, customer `Exact Co`, salt
  `d9c35feb7d8f84d2798fa0234001b7c9c4ec71253f0519c748bcef43efe6b00c` →
  customer hash `1b6507f717aa599c389f82a3c8edd8e2837f89f125460a9fa95ba9d1b8881fca`;
  amount `5.0 XLM`; receiving wallet
  `GBTEHTVE3AVMIGEMFL5QAKGFBURXTIJTG6XLHWMKO3CJ7FX3WXGIPR2E`; payment tx /
  operation identity
  `d65ba75e58fa4fbb786bc47c33c2dbad7d6b2d6f63c9c2a6e23d3778b9d0f795`;
  invoice hash `84c632745781162189ffa3e7c33798cad5a8e5902566126d81c17f6a970d5efe`;
  report hash `c5d761a276daedf6df363d2678007f77a74e20e3dad49d823062abed54f87851`.
- Seeded record: `REGISTERED` with `registerTxHash`
  `4cb73b37080eba4be32869a30e5be16a6c088ca473bfd5c8d7da2e92bf0156a8`;
  payment `ATTESTED` with `attestTxHash`
  `e5232f6f3064c51d88f2959b43356a6abb7836936f85d0a8d0c7e2b0d1cd7c9e`.
- `SF-KTBXNV` keeps its seeded due date `2026-12-31` (included in the canonical
  invoice hash above; changing it would break the on-chain commitment). All
  other demo invoices — including `SF-NOPE98` and `SF-DMUSDC` — use due date
  `2027-01-31`. Resolve-unmatched suggestions still rank `SF-NOPE98` first for
  `SF-NOPE99` at score `135` vs next best `55`.
- Reset demo restores this record for the default tenant only and fails loudly
  if the proof is missing or any field/hash mismatches; adversarial shared-wallet
  tests prove another tenant's invoices, wallets, cursors, payments, unmatched
  markers, resolutions, attestations, cross-chain records and reports are
  byte-for-byte unchanged.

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
  (ledger 6402831). Superseded first by `CCYB…P53A2B` and then by the canonical
  `CBKY…E2HLT`; preserved with `legacy: true` labels in
  `proofs/soroban-deploy-legacy-capq.json` and
  `proofs/onchain-registry-legacy-capq.json`.
- **`CCYBJFS33DTS76PDO6EXMBNETO34W6H4P2CRNXXRIDE5SNCD73P53A2B` — LEGACY
  previous single-operator constructor-auth instance.** Wasm sha256
  `d2aad2c68a9da2f86b62326df29b4dffd4cc14bb23ad7585318349828791b3ac`,
  upload tx `4b9d2100a43e13d88966878f1f172af4a3f7d6950756640f75d299331aba1928`,
  deploy tx `2edf4c02ddacd3ffbdb3abac95dc6558478153ed43b1cfd55e80dbed6e062f9a`
  (ledger 6402998). Superseded by canonical `CBKY…E2HLT` (TTL extension and
  events); preserved with `legacy: true` labels in
  `proofs/soroban-deploy-legacy-ccyb.json` and
  `proofs/onchain-registry-legacy-ccyb.json`.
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

Testnet only, 4 completed trials (all role-only; 2 phone, 1 laptop Varial
extension, 1 cross-chain Base Sepolia + Stellar testnet), zero paying users and
zero revenue.

## Automatic on-chain attestation (Phase 3)

When `SETTLEMENT_CONTRACT_ID` is the canonical contract and the secret
`SOROBAN_OPERATOR_SECRET` is set (environment or git-ignored `.env`; never
logged, returned, or committed), the server attests automatically:

- **New invoices:** `POST /api/invoices` calls `register_invoice` with the
  operator public key, merchant = receiving wallet, memo, customer, amount in
  stroops, asset enum and due date. Invoice creation still succeeds if the
  contract call fails; the failure is persisted and retried.
- **Matched payments:** after the Horizon watcher (manual scan, Varial
  (formerly Freighter) submit scan, or the 60s background poll) matches payments, it calls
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
- **Verify links and labels:** dashboard rows show **Verify attestation on Stellar**
  only after that invoice or payment is confirmed on-chain — the `record_payment`
  transaction when available, otherwise the registration transaction when
  available, otherwise the contract page for an already-on-chain record. Other
  dashboard rows use
  **Payment on Horizon · Soroban attestation not submitted** (or **No payment on
  Horizon · Soroban attestation not submitted** before payment), never the old
  old unconfirmed label. The full buyer page shows **Verify on Stellar**
  under the same confirmation rule. Before confirmation (unregistered, pending
  or failed) no success link is shown; the minimal private buyer view without
  the token hides the link. A dashboard note states that hosted demo
  auto-attestation is disabled for safety and that payment status comes from
  Horizon (seeded `SF-KTBXNV` shows confirmed attestation read-back).
- **Disabled by default:** blank/unset `SOROBAN_OPERATOR_SECRET` disables
  automatic writes; unconfirmed invoices show no "Verify on Stellar" success
  link. The hosted Render demo configures no operator key, so it remains
  read-only.
- **Honest scope:** Phase 3 was tested offline with a mocked Soroban client;
  no live automatic-attestation transaction is claimed. `npm run register`
  remains the manual proof script.


## Test-count history

Historical and current test-count detail lives here; the README keeps only the
judge path and proof summary.

- Earlier baseline: **442/442** passed (includes 200 new hard tests, `hard100`
  plus `hard200`; earlier `341/341` baseline before that round).
- Hard suite stress: **hard + hard100 + hard200 = 309 tests × 50 consecutive
  runs** passed (historical; not rerun in this pass).
- Previous full suite: **580/580** passed.
- Current full suite after demo reset isolation + seeded `SF-KTBXNV` attestation
  work: **585/585** passed (adds `test/demo-reset-isolation.test.js` 1/1 and
  `test/seed-attestation.test.js` 4/4), 0 failed, exit 0.
- Adversarial audit batch: **595/595** passed (adds `test/adversarial.test.js`
  10/10), 0 failed, exit 0.
- Live-batch docs + UI clarity tests (2026-12-24, pre-commit working tree):
  **597/597** passed (adds `test/ui-clarity.test.js` 2/2), 0 failed, exit 0;
  `cargo test` **11/11** passed, exit 0.
- Mobile manual payment + USDC trustline preflight fix (2026-12-24, pre-commit
  working tree): **607/607** passed (adds trustline/preflight/resume/relayer
  and mobile manual-panel tests: `test/base-pay.test.js` 36/36,
  `test/freighter.test.js` 23/23, `test/crosschain.test.js` 18/18,
  `test/ui-clarity.test.js` 3/3), 0 failed, exit 0; `cargo test` **11/11**
  passed, exit 0.
- SEP-7 mobile payment link + honest-limits wording fix (2026-12-24, pre-commit
  working tree): **610/610** passed (adds SEP-7 USDC/XLM URI, partial remaining
  amount, memo/network passphrase, copy-link and honest-limits wording tests:
  `test/freighter.test.js` 25/25, `test/step4.test.js` 5/5), 0 failed, exit 0;
  `cargo test` **11/11** passed, exit 0. No QR dependency was added; the pay
  page provides the SEP-7 open button plus copy link.
- SEP-7 inline QR (2026-12-24, pre-commit working tree): **612/612** passed
  (adds two inline SVG QR tests: `test/freighter.test.js` 27/27; version 12-L
  encoder with Reed-Solomon error correction, feature patterns, mask selection,
  quiet-zone/finder checks and over-capacity fallback, no dependency added),
  0 failed, exit 0; `cargo test` **11/11** passed, exit 0.
- Editable buyer amount + phone order fix (2026-12-25, pre-commit working
  tree): **627/627** passed, 0 failed, exit 0 (`test/freighter.test.js` 37/37,
  `test/base-pay.test.js` 41/41); `cargo test` **11/11** passed, 0 failed,
  exit 0. Offline only — no live signing or payments; Base burn/relayer/CCTP
  logic unchanged.
- Dashboard attestation wording fix (2026-12-25, pre-commit working tree):
  **628/628** passed, 0 failed, exit 0 (targeted `test/attestation.test.js`,
  `test/ui-clarity.test.js`, `test/dashboard-pay-link.test.js`,
  `test/step4.test.js`: 33/33); `cargo test` **11/11** passed, 0 failed,
  exit 0. Wording only — no payment logic changes and no live signing,
  payments, attestation writes or secret changes.
- Trial 3 docs + honest-limits update (2026-12-25, pre-commit working tree):
  **628/628** passed, 0 failed, exit 0 (targeted `test/step4.test.js`,
  `test/phase6.test.js`, `test/hard100.test.js`, `test/attestation.test.js`,
  `test/ui-clarity.test.js`: **137/137**); `cargo test` **11/11** passed, 0
  failed, exit 0. Docs/tests only — no live signing or payments, no attestation
  submission, no secret changes; Trial 3 invoices/hashes were verified read-only
  from the live API/CSV and Horizon.
- SEP-7 buyer-method removal (2026-12-25, pre-commit working tree): **624/624**
  passed, 0 failed, exit 0 (targeted `test/freighter.test.js` 33/33,
  `test/base-pay.test.js` 41/41, `test/step4.test.js` 5/5: **79/79**);
  `cargo test` **11/11** passed, 0 failed, exit 0. Removed the unproven SEP-7
  card, link, QR, copy-SEP-7-link and buyer wording after Trial 2 opened Varial
  Android black/stuck and the 2026-12-25 phone test on `SF-Q7JM67` decoded
  `web+stellar:pay` text but treated it as text/Google search and did nothing on
  Open in Stellar wallet app; no completed SEP-7 payment proof. No live signing,
  payments, attestation writes or secret changes.
- Trial 4 docs + honest-limits update (2026-12-25, pre-commit working tree):
  **624/624** passed, 0 failed, exit 0 (targeted `test/step4.test.js`,
  `test/phase6.test.js`, `test/hard100.test.js`: **110/110**); `cargo test`
  **11/11** passed, 0 failed, exit 0. Docs/tests only — no live signing,
  payments, attestation submission or secret changes; Trial 4 invoices/hashes
  were verified read-only from the live API/CSV, Horizon, Base Sepolia receipts
  and Circle Iris.
- Trial 4 improvements — live Base→Stellar progress and upfront USDC trustline
  warning (2026-12-25, pre-commit working tree): **628/628** passed, 0 failed,
  exit 0 (targeted `test/base-pay.test.js` 44/44, `test/freighter.test.js`
  34/34, `test/step4.test.js`, `test/phase6.test.js`, `test/hard100.test.js`,
  `test/ui-clarity.test.js`: **191/191**); `cargo test` **11/11** passed, 0
  failed, exit 0. Offline only — no live signing, payments, attestation
  submission or secret changes; existing burn/relayer/mint guards unchanged.
- Trial 4 improvements audit follow-up — six explicit CCTP progress steps
  (including Minted on Stellar and Invoice updated), step error state, and
  upfront USDC trustline warning moved into the Base card with issuer Copy
  button and add-trustline-first instruction (2026-12-25, pre-commit working
  tree): **628/628** passed, 0 failed, exit 0 (targeted `test/base-pay.test.js`
  44/44, `test/freighter.test.js` 34/34: **78/78**); `cargo test` **11/11**
  passed, 0 failed, exit 0. Offline only — no live signing, payments,
  attestation submission or secret changes; CCTP burn/relayer/mint logic
  unchanged.
- Soroban contract tests: **11/11** passed (`cargo test --manifest-path
  contracts/settlement-registry/Cargo.toml`).

## Screenshots

Screenshots from the running server (headless Chrome against
`http://localhost:3000`, the same app deployed at the live URL):

| Dashboard (8 seeded proof invoices + `SF-DMUSDC` demo invoice) | Buyer payment page (`/pay/SF-DMUSDC?token=demo-sf-dmusdc`) — Varial (formerly Freighter) + Base CCTP |
|---|---|
| ![Dashboard](screenshots/01-dashboard.png) | ![Buyer payment page](screenshots/02-buyer-payment-page.png) |

| Pricing — hypothesis, labelled unvalidated | Printable settlement report (`/report.html`) |
|---|---|
| ![Pricing](screenshots/03-pricing-hypothesis.png) | ![Settlement report](screenshots/04-settlement-report.png) |

