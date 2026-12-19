# SettleFlow Intelligence (Stellar Hacks)

Stablecoin invoice reconciliation on **Stellar testnet**.

Merchants create invoices with a unique memo code (`SF-XXXXXX`). SettleFlow
watches the merchant's wallet(s) via Horizon testnet payments, auto-matches
incoming payments by **memo + asset + wallet**, accumulates partials from
different payers, tracks settlement status, and exports settlement reports
(JSON / CSV / printable HTML).

## Status of this milestone (honest limits)

- **Scaffold + matching engine + tests only.** No Soroban contract deployment,
  no transactions built or submitted, nothing on-chain.
- **Testnet only.** No mainnet, no real funds.
- **Zero users. Zero revenue.** The [pricing page](http://localhost:3000/pricing)
  ($19 / $49) is an explicitly labelled, **unvalidated hypothesis**.
- **Deterministic, not AI.** "Intelligence" = exact rule-based matching
  (memo + asset + wallet). No machine learning anywhere.

## Stack

- Node 20+ (zero web framework; `http` + `@stellar/stellar-sdk`)
- Static dashboard served by the same Node server (`npm start`)
- JSON file store at `data/store.json` (runtime state, git-ignored)
- Soroban Rust contract scaffold in `contracts/settlement-registry`
  (**not deployed**)
- Horizon: `https://horizon-testnet.stellar.org`
- Soroban RPC: `https://soroban-testnet.stellar.org`
- Testnet USDC issuer: `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`

## Run

```bash
cp .env.example .env   # optional; defaults are testnet values
npm install
npm start              # http://localhost:3000
```

No `.env` is required to start — defaults are the public testnet endpoints.
Secrets live only in `.env`, which is git-ignored. This scaffold holds no
private keys at all (it never signs anything).

## Pages

| Route | What it is |
|---|---|
| `/` | Merchant dashboard: create invoices, watch wallets, scan, unmatched view |
| `/pay/SF-XXXXXX` | Buyer payment page (wallet, amount, asset, memo to include) |
| `/pricing` | Pricing hypothesis, clearly labelled unvalidated |
| `/report.html` | Printable settlement report |
| `/api/report.json` `/api/report.csv` | Machine-readable reports |

## API

- `POST /api/invoices` — `{customer, amount, asset: "USDC"|"XLM", dueDate, receivingWallet}`
- `GET /api/invoices`, `GET /api/invoices/:memo`
- `GET /api/pay/:memo` — limited buyer view
- `GET/POST /api/wallets` — watched merchant wallets
- `POST /api/scan` — poll Horizon for all watched wallets (also polled every 60s)
- `GET /api/unmatched`, `GET /api/health`

## Matching rules (deterministic)

A payment matches an invoice iff **all three** hold:

1. payment recipient `to` = the invoice's receiving wallet
2. payment memo = the invoice memo code (`SF-XXXXXX`)
3. payment asset = the invoice asset (USDC with the exact testnet issuer, or native XLM)

- Duplicate transactions (same tx hash) are counted **once**, no matter how
  often the watcher re-observes them.
- Partial payments from different payers **accumulate**.
- Invoice statuses: `UNPAID` / `PARTIAL` / `PAID` / `OVERPAID`.
- Payments that match nothing are kept as `UNMATCHED` for triage.

## Tests

```bash
npm test
```

Scenarios: exact, partial ×2 different payers, under, over, duplicate tx,
wrong memo, multi-wallet — plus asset rules, determinism, Horizon
normalization fixtures, store persistence, and report output.

## Layout

```
server/           config, money (stroops/BigInt), store, engine, horizon watcher, reports, http server
public/           dashboard, buyer payment page, pricing, styles
contracts/settlement-registry/   Soroban Rust scaffold (NOT deployed)
test/             node:test suite
data/store.json   runtime state (git-ignored)
```

## Next milestones (not done here)

1. Deploy `settlement-registry` to Soroban testnet, record attestations on-chain.
2. Build/submit payment transactions (needs funded testnet keys in `.env` only).
3. Stream (SSE) instead of 60s polling.
