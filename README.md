# VaultDrop — Backend

Backend for **VaultDrop**, a live vintage fashion & furniture auction platform. Built for **GitHub + Railway** (Node 20, Express, PostgreSQL, WebSockets, Stripe).

---

## What this implements

Everything the VaultDrop app implies:

- **Three-tier buyer auth** — `guest` → `partial` (signed up) → `full` (Stripe-verified, can bid)
- **Two sign-up tiers** — Quick Browse (free) and Full Bidder
- **72-hour free window** — Quick Browse expires; API returns `402` to trigger the upgrade wall
- **Social + email sign-up** — Google, Apple, Facebook (token verification) + email/password (argon2)
- **Stripe payments** — bidder card verification (SetupIntent), premium subscription, seller lease, seller add-ons, and auction settlement
- **Seller Studio** — shop leases (premium tier) + 3 paid monthly add-ons (Boost, AutoPricing, Insights)
- **Live auctions** — real-time bidding, chat, and viewer counts over WebSockets, with atomic, race-safe bid placement and 15-second soft-close
- **Market Match™** — premium reverse-image search via SerpApi Google Lens, cached per item

---

## Architecture

```
Client (VaultDrop app)
   │  REST  /api/*           WebSocket  /ws/live
   ▼
Express server (src/server.js) ── attaches WS on the same port
   │
   ├─ /api/auth          sign-up (tier), social, login, refresh, me
   ├─ /api/payments      bidder setup-intent, premium/lease/addon checkout
   ├─ /api/items         browse, detail, bid (REST), watch
   ├─ /api/sellers       studio dashboard, inventory, shows, public shop
   ├─ /api/market-match  premium comparable search (cached)
   └─ /webhooks/stripe   raw-body Stripe events (idempotent)
   │
   ▼
PostgreSQL (Railway managed)   ◀── migrations/001_init.sql
```

**Auth tiers enforced in `src/middleware/auth.js`:**
- `requireAuth` — any signed-in user
- `requireActiveAccess` — blocks expired free users (`402 free_tier_expired`)
- `requireBidder` — only Stripe-verified Full Bidders (`402 payment_verification_required`)
- `requireSeller` — active lease-holders only

**Bidding is gated in two places** (REST `requireBidder` and the WS `bid` handler), so there's no path to bid without `auth_status='full'` + `payment_verified=true`.

---

## Local setup

```bash
npm install
cp .env.example .env          # fill in secrets
# point DATABASE_URL at a local Postgres, then:
npm run migrate
npm run seed
npm run dev
```

Generate JWT secrets: `openssl rand -base64 48`

---

## Deploy to Railway

1. **Push to GitHub**, then in Railway: **New Project → Deploy from GitHub repo**.
2. **Add PostgreSQL**: *New → Database → PostgreSQL*. Railway sets `DATABASE_URL` automatically.
3. **Set variables** (Service → Variables) from `.env.example` — all the `JWT_*`, `STRIPE_*`, OAuth, and `SERPAPI_KEY` values. Leave `PORT` unset (Railway injects it).
4. **Deploy** — `railway.json` runs `npm run migrate && npm start` and health-checks `/health`.
5. **Stripe webhook**: in the Stripe dashboard add an endpoint → `https://<your-app>.up.railway.app/webhooks/stripe`, subscribe to:
   - `setup_intent.succeeded`
   - `customer.subscription.created`, `.updated`, `.deleted`
   - `invoice.payment_failed`

   Paste the signing secret into `STRIPE_WEBHOOK_SECRET`.
6. **Stripe prices**: create 5 recurring prices, paste their `price_…` ids into the `STRIPE_PRICE_*` vars.
7. **Expiry worker** (optional): add a second Railway service from the same repo with start command `npm run worker:expiry`, on a cron schedule (e.g. `*/15 * * * *`).

---

## Payment flows

| Flow | Endpoint | Result |
|---|---|---|
| Become a bidder | `POST /api/payments/bidder/setup-intent` | SetupIntent → confirm with Stripe Elements → webhook flips user to `full` |
| Premium (Market Match) | `POST /api/payments/premium/checkout` | Checkout subscription → `is_premium=true` |
| Seller lease | `POST /api/payments/seller/lease/checkout` | Checkout → `lease_active=true` |
| Seller add-on | `POST /api/payments/seller/addon/:addon/checkout` | Checkout → add-on `active=true` |
| Cancel | `POST /api/payments/subscription/:id/cancel` | Cancels the Stripe subscription |

Card data is handled entirely by Stripe (SetupIntent + Elements / Checkout). The backend stores only customer/subscription/payment-method **ids**, never raw card data.

---

## Live auction WebSocket

Connect: `wss://<app>/ws/live?token=<ACCESS_JWT>` (token optional for viewing, required to bid/chat).

```jsonc
// client → server
{ "type": "join", "showId": "..." }
{ "type": "bid",  "itemId": "...", "amount": 12050 }
{ "type": "chat", "showId": "...", "text": "incredible piece" }

// server → client
{ "type": "bid", "item": {...}, "bid": {...}, "leader": "<userId>" }
{ "type": "viewers", "showId": "...", "count": 2840 }
{ "type": "sold", "itemId": "...", "winnerId": "...", "amount": 12050 }
{ "type": "error", "code": "payment_verification_required" }
```

Bids are placed inside a DB transaction with `SELECT … FOR UPDATE` on the item row, so concurrent bids can't both win at the same amount. A bid in the final 15 seconds extends `ends_at` (anti-snipe soft-close).

---

## Tech

Node 20 (ESM) · Express · PostgreSQL (`pg`) · `ws` · Stripe · argon2 · jsonwebtoken · zod · pino · helmet · express-rate-limit.

## Project layout

```
migrations/        SQL schema + forward-only runner
scripts/           seed, free-tier expiry worker
src/config/        validated env
src/db/            pg pool + tx helper
src/middleware/    auth + tier gates
src/routes/        auth, payments, items, sellers, market-match, webhooks
src/services/      tokens, oauth, stripe, bids
src/sockets/       live auction WebSocket
src/server.js      entrypoint (HTTP + WS)
railway.json       Railway deploy config
```
