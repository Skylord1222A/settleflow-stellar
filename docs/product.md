# Product, pricing and matching rules

Pricing hypothesis, market feedback, and the deterministic matching/reporting rules. Summary is in the [README](../README.md).

## Who pays — pricing hypothesis ($5–9 starter / $19 ops / $49 scale), zero paying users, zero revenue

| Tier | Price (hypothesis) | Status |
|---|---|---|
| Starter | **$5–9 / month** | **Unvalidated hypothesis** — nobody has paid; suggested by Trial 4 conditional WTP and market replies 2 and 5 |
| Ops | **$19 / month** | **Unvalidated hypothesis** — nobody has paid |
| Scale | **$49 / month** | **Unvalidated hypothesis** — nobody has paid |

**Zero paying users. Zero revenue.** Nobody has signed up, nobody has paid
$5–9, $19 or $49, and no merchant has processed a real invoice. Four role-only
trials completed on testnet (two phone trials, one laptop Varial extension trial
and one cross-chain Base Sepolia + Stellar testnet trial by a freelance
developer / remote contractor; see [docs/proofs.md](proofs.md)) are feedback,
not customers or paying users. The cross-chain trial's role-only feedback
included conditional WTP of **$5–9/month starter or pay-per-invoice**
($19/month felt steep for a solo freelancer) — stated willingness-to-pay, not
revenue. The target users are SMEs, exporters, freelancers, agencies and payment
providers reconciling stablecoin invoices.

The `/pricing` page currently shows the $19/$49 tiers and labels them
**unvalidated** on the page and in the settlement report; the $5–9 starter tier
is an additional unvalidated hypothesis from Trial 4 feedback. $5–9, $19 and $49
are guesses, not validated market prices.

### Market feedback — 5 role-only replies (stated WTP, not revenue or users)

Five informal conversations about the $19/month hypothesis, kept role-only with
names redacted. These are **stated willingness-to-pay reactions**, not payments,
signups, or traction: zero users and zero revenue remain.

| Reply | Role (from context) | Stated reaction to $19/month | Requests / blockers | Evidence |
|---|---|---|---|---|
| 1 | Merchant handling small/medium invoices and exchange payouts | **Conditional yes** — "$19/month feels fair once I'm doing steady volume" | Configurable fee tolerance (e.g. ±$1 auto-close) for exchange withdrawals/missing memos; custom logo/branding on invoices | [feedback-1.jpg](../evidence/settleflow-feedback/feedback-1.jpg) |
| 2 | Merchant billing in Naira terms | **No at $19 as-is** — over ₦30k/month; would test 1 invoice first | Cheaper starter tier (~$5–$7/month), pay-per-invoice, or Naira-equivalent tracking at payment time | [feedback-2.jpg](../evidence/settleflow-feedback/feedback-2.jpg) |
| 3 | Ops/bookkeeping team | **No at $19 for status tags alone**; **$19 is "cheap for an ops team"** once bookkeeping features exist | Clean CSV/PDF invoice + tx-hash proof export, graceful overpayment/wrong-memo handling, Slack/email webhook on settlement; otherwise sticks with Request Finance/shared sheet | [feedback-3.jpg](../evidence/settleflow-feedback/feedback-3.jpg) |
| 4 | Multi-chain agency | **Conditional yes** — "$19/month is an easy yes" if the flow is clean and clients need no unusual wallet steps | No chain/asset lock-in: clients also pay on Base or Solana, otherwise half the invoices stay in a spreadsheet | [feedback-4.jpg](../evidence/settleflow-feedback/feedback-4.jpg) |
| 5 | Low-volume crypto merchant/freelancer (3–6 invoices/month) | **No at $19 as-is** — flat $19 feels steep vs a free Stellar Expert check | Free up to 5 invoices, ~$5–$9/month, or a tiny % per settled invoice | [feedback-5.jpg](../evidence/settleflow-feedback/feedback-5.jpg) |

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
- **Optional fee tolerance (off by default):** an invoice may set an absolute
  `feeTolerance` in its asset (strictly less than the amount). A positive
  shortfall at or below it settles the invoice as `PAID` off-chain,
  `toleranceApplied: true`; the API, dashboard, buyer page and report show
  `shortfallAmount` clearly. The Soroban contract still derives status strictly
  from the received amount (`contractStatus: PARTIAL`), and both statuses are
  shown honestly. Zero payments never settle, and settled-with-tolerance
  invoices cannot be paid again.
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

