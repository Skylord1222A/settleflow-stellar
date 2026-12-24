# Operations, auth and hosting

Merchant auth and tenant isolation, persistence, Render hosting, next milestones and licence. Summary is in the [README](../README.md).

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
  override their token's tenant via the request body. When two tenants share a
  wallet, a payment is attributed only when its memo uniquely names one invoice
  on that wallet; unknown, missing and ambiguous memos are hidden from both
  tenants.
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
    HTTP responses wait for commit/fail closed. The hosted demo now has
    `DATABASE_URL` configured in Render's secret environment and uses Neon
    Postgres snapshot persistence; the connection string is not committed to
    git.
- **Atomic JSON + restart recovery (local fallback).** `server/store.js` writes a unique temp
  file, fsyncs, renames over the main file and fsyncs the directory (where
  supported), keeping the previous valid main as `store.json.bak`. On load, a
  corrupt or missing main file is recovered from a valid `.bak` and rewritten
  atomically; a corrupt main with no valid backup still throws `SyntaxError`.
  `test/auth-persistence.test.js` covers atomic save (no temp leftovers),
  restart reload, corrupt/missing recovery, and corrupt-without-backup failure.
- **Hosted demo token:** `render.yaml` sets `MERCHANT_TOKENS` to `sync: false`,
  so the value is supplied from Render's environment dashboard and never
  committed to git. Set it to `demo-merchant-token=default` for the public demo
  (or real tokens for real data) in Render's secret environment variables.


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
     `SETTLEMENT_CONTRACT_ID=CBKYCYPWWD73MBXB5ZD3UEUKTDV45JSB6SA5UTJUMPW546YWXL6E2HLT`,
     `MERCHANT_TOKENS` (`sync: false` — set it in the Render dashboard; use
     `demo-merchant-token=default` for the public demo),
     `CROSSCHAIN_RELAYER_SECRET` (`sync: false` — required for hosted Base
     Sepolia CCTP resume/mint; set the value only in Render's secret
     environment or local `.env`, never commit it)
4. Auto-deploy is enabled on `master`; the live URL is
   `https://settleflow-stellar.onrender.com`.

**B. Manual web service:** create a Web Service pointing at this repo with
the same values as `render.yaml`.

Free-tier honest notes:

- **Spins down when idle** (~15 min); the next request pays a cold start.
- **Ephemeral disk + Neon snapshot:** the local `data/store.json` resets on
  deploy/restart, but the hosted demo has `DATABASE_URL` configured in Render's
  secret environment and restores/commits a Neon Postgres snapshot, so state
  survives restarts. With `DEMO_SEED=1` the server seeds only when the durable
  store is empty (the bundled public proof state in `seed/demo-store.json`: 9
  seeded proof/judge-demo invoices, including unpaid `SF-NOPE98` paired with
  the clearly labelled seeded copy of real wrong-memo tx
  `b14f31e306e2e68c5dfea610e7a0ed22ebb8cc18befeb84e17a6c2a7d781eebe`; hosted
  boot also adds `SF-DMUSDC`). Invoices created on the hosted demo persist
  through the snapshot; use the dashboard **Reset demo** button or
  `POST /api/demo/reset` (only enabled when `DEMO_SEED=1`) to restore the seed
  for the next judge. Reset clears resolutions, audit entries and invoice
  attestation state along with payment/invoice data for the default tenant.
- **Durable data (Phase 5, enabled on hosted demo, $0):** the hosted demo uses
  a free Neon project with `DATABASE_URL` set as a Render **secret** env var
  (Render Dashboard → Environment → Add Environment Variable; never put it in
  `render.yaml` or git). On boot the server restores the snapshot before
  listening and commits every mutation before responding. To self-host, create
  a free Neon project (neon.com, no card; Free plan: 1 GB/project, 20 GB
  account, 100 CU-hours per project/month, scales to zero), copy its Postgres
  connection string into `DATABASE_URL`; leave it unset to keep the original
  local JSON-only store. Single-row last-write-wins snapshot, not a backup/HA
  or multi-instance schema.
- **Hosted relayer config (Base Sepolia CCTP resume/mint):**
  `CROSSCHAIN_RELAYER_SECRET` is required in Render's **secret** environment
  for hosted Base CCTP resume/mint (`sync: false`; set the value in Render or
  local `.env` only — never commit it or put a value in `render.yaml`). If it
  is missing, the API returns `503 RELAYER_NOT_CONFIGURED` and the buyer UI
  says the hosted cross-chain relayer is not configured, that the Base burn is
  saved, not to pay again, and to contact the operator and use "Resume
  interrupted payment" later. The hosted demo still configures no
  `SOROBAN_OPERATOR_SECRET`, so automatic on-chain attestation stays disabled
  and no "Verify on Stellar" success link is shown until an invoice or payment
  is confirmed on-chain. `MERCHANT_TOKENS` is also `sync: false` and supplied
  from Render's secret env (use `demo-merchant-token=default` for the public
  demo, or real tokens for any non-demo use). Any operator key belongs in
  Render secret env too (never in git).

## Next milestones

1. Stream (SSE) instead of 60s polling.
2. Mainnet readiness review (real USDC issuer, fees, key management) — not started.
3. Phase 4 is implemented as an offline-tested browser-wallet flow (no live browser-wallet Base proof claimed yet). Phase 5 is implemented: one active private token per merchant tenant with tenant isolation tested, plus Neon Free Postgres snapshot persistence enabled on the hosted demo (`DATABASE_URL` set in Render's secret environment) and offline-tested for self-hosting. Phase 6 is implemented: GitHub Actions runs `npm test` and `cargo test`, `server/index.js` delegates to route modules, and detailed README sections moved to `docs/`.


## Licence

MIT — see [LICENSE](../LICENSE). Copyright (c) 2026 **Adeniyi Adebayo**.
