-- ============================================================
--  VaultDrop — PostgreSQL schema (Railway)
--  Migration 001 — initial schema
--  Models: users, tiers, sellers, leases, add-ons, items,
--          live shows, bids, payments, market-match cache
-- ============================================================

-- Extensions ------------------------------------------------
CREATE EXTENSION IF NOT EXISTS "pgcrypto";   -- gen_random_uuid()
CREATE EXTENSION IF NOT EXISTS "citext";     -- case-insensitive email

-- ============================================================
--  ENUM TYPES
-- ============================================================
DO $$ BEGIN
  CREATE TYPE auth_status   AS ENUM ('guest','partial','full');           -- buyer verification tier
  CREATE TYPE signup_tier   AS ENUM ('browse','bidder');                  -- chosen at sign-up
  CREATE TYPE auth_provider AS ENUM ('google','apple','facebook','email');
  CREATE TYPE item_status   AS ENUM ('draft','active','scheduled','live','sold','ended','withdrawn');
  CREATE TYPE show_status   AS ENUM ('draft','scheduled','live','ended','cancelled');
  CREATE TYPE bid_status    AS ENUM ('placed','outbid','winning','won','lost','void');
  CREATE TYPE payment_kind  AS ENUM ('premium_sub','seller_lease','seller_addon','auction_settlement','setup_only');
  CREATE TYPE payment_state AS ENUM ('pending','active','past_due','canceled','succeeded','failed','refunded');
  CREATE TYPE addon_key     AS ENUM ('boost','autopricing','insights');
EXCEPTION WHEN duplicate_object THEN null; END $$;

-- ============================================================
--  USERS  (buyers; a seller is a user with a seller_profile)
-- ============================================================
CREATE TABLE IF NOT EXISTS users (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email              CITEXT UNIQUE NOT NULL,
  password_hash      TEXT,                                   -- null for pure-social accounts
  display_name       TEXT,
  auth_provider      auth_provider NOT NULL DEFAULT 'email',
  provider_user_id   TEXT,                                   -- OAuth subject id
  auth_status        auth_status NOT NULL DEFAULT 'partial', -- partial until Stripe-verified
  signup_tier        signup_tier NOT NULL DEFAULT 'browse',
  -- Free-tier (Quick Browse) 72-hour window
  free_started_at    TIMESTAMPTZ,
  free_expires_at    TIMESTAMPTZ,                            -- free_started_at + 72h
  -- Premium (Market Match) subscription
  is_premium         BOOLEAN NOT NULL DEFAULT FALSE,
  premium_until      TIMESTAMPTZ,
  -- Stripe linkage
  stripe_customer_id TEXT UNIQUE,
  default_pm_id      TEXT,                                   -- verified payment method
  payment_verified   BOOLEAN NOT NULL DEFAULT FALSE,         -- true => can bid (auth_status='full')
  -- Meta
  email_verified     BOOLEAN NOT NULL DEFAULT FALSE,
  is_admin           BOOLEAN NOT NULL DEFAULT FALSE,
  last_login_at      TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_users_free_expires ON users (free_expires_at)
  WHERE signup_tier = 'browse' AND auth_status = 'partial';
CREATE INDEX IF NOT EXISTS idx_users_provider ON users (auth_provider, provider_user_id);

-- ============================================================
--  SESSIONS  (refresh-token store; access tokens are JWT)
-- ============================================================
CREATE TABLE IF NOT EXISTS sessions (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  refresh_hash    TEXT NOT NULL,                  -- argon2 hash of the refresh token
  user_agent      TEXT,
  ip              INET,
  expires_at      TIMESTAMPTZ NOT NULL,
  revoked_at      TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions (user_id);

-- ============================================================
--  SELLER PROFILES  (shop lease-holders, premium tier)
-- ============================================================
CREATE TABLE IF NOT EXISTS seller_profiles (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          UUID UNIQUE NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  shop_name        TEXT NOT NULL,
  shop_slug        CITEXT UNIQUE NOT NULL,
  initials         TEXT,
  category         TEXT,                          -- primary category
  bio              TEXT,
  verified         BOOLEAN NOT NULL DEFAULT FALSE, -- KYC/KYB passed
  rating           NUMERIC(2,1) DEFAULT 0.0,
  followers        INTEGER NOT NULL DEFAULT 0,
  -- Lease (storefront subscription)
  lease_plan       TEXT DEFAULT 'boutique',       -- boutique | flagship | …
  lease_active     BOOLEAN NOT NULL DEFAULT FALSE,
  lease_until      TIMESTAMPTZ,
  stripe_connect_id TEXT,                          -- Stripe Connect acct for payouts
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_seller_user ON seller_profiles (user_id);

-- ============================================================
--  SELLER ADD-ONS  (paid monthly subscriptions per seller)
-- ============================================================
CREATE TABLE IF NOT EXISTS seller_addons (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_id              UUID NOT NULL REFERENCES seller_profiles(id) ON DELETE CASCADE,
  addon                  addon_key NOT NULL,
  active                 BOOLEAN NOT NULL DEFAULT FALSE,
  stripe_subscription_id TEXT,
  current_period_end     TIMESTAMPTZ,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (seller_id, addon)
);

-- ============================================================
--  CATEGORIES & SUBCATEGORIES  (vintage fashion & furniture)
-- ============================================================
CREATE TABLE IF NOT EXISTS categories (
  id        SERIAL PRIMARY KEY,
  name      TEXT UNIQUE NOT NULL,
  icon_key  TEXT,
  sort      INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS subcategories (
  id           SERIAL PRIMARY KEY,
  category_id  INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  UNIQUE (category_id, name)
);

-- ============================================================
--  ITEMS  (auction lots)
-- ============================================================
CREATE TABLE IF NOT EXISTS items (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_id       UUID NOT NULL REFERENCES seller_profiles(id) ON DELETE CASCADE,
  title           TEXT NOT NULL,
  description     TEXT,
  category_id     INTEGER REFERENCES categories(id),
  subcategory_id  INTEGER REFERENCES subcategories(id),
  icon_key        TEXT,
  image_url       TEXT,                            -- public hosted image (Market Match needs this)
  start_bid       NUMERIC(12,2) NOT NULL,
  reserve_price   NUMERIC(12,2),                   -- hidden minimum
  current_bid     NUMERIC(12,2) NOT NULL DEFAULT 0,
  bid_count       INTEGER NOT NULL DEFAULT 0,
  -- proprietary signals
  rarity_score    SMALLINT,                        -- 0..100
  vault_grade     TEXT,                            -- A+ … C
  heat_index      SMALLINT,                        -- 1..5
  free_shipping   BOOLEAN NOT NULL DEFAULT FALSE,
  status          item_status NOT NULL DEFAULT 'draft',
  show_id         UUID,                            -- FK added after live_shows
  ends_at         TIMESTAMPTZ,
  winner_id       UUID REFERENCES users(id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_items_seller ON items (seller_id);
CREATE INDEX IF NOT EXISTS idx_items_status ON items (status);
CREATE INDEX IF NOT EXISTS idx_items_show   ON items (show_id);

-- ============================================================
--  LIVE SHOWS  (scheduled / live auction streams)
-- ============================================================
CREATE TABLE IF NOT EXISTS live_shows (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_id     UUID NOT NULL REFERENCES seller_profiles(id) ON DELETE CASCADE,
  title         TEXT NOT NULL,
  status        show_status NOT NULL DEFAULT 'draft',
  scheduled_at  TIMESTAMPTZ,
  started_at    TIMESTAMPTZ,
  ended_at      TIMESTAMPTZ,
  viewer_count  INTEGER NOT NULL DEFAULT 0,
  reminder_count INTEGER NOT NULL DEFAULT 0,
  -- Boost & Promote add-on flag (featured placement)
  is_featured   BOOLEAN NOT NULL DEFAULT FALSE,
  current_item_id UUID REFERENCES items(id),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_shows_seller ON live_shows (seller_id);
CREATE INDEX IF NOT EXISTS idx_shows_status ON live_shows (status);

-- now that live_shows exists, link items.show_id
ALTER TABLE items
  DROP CONSTRAINT IF EXISTS fk_items_show,
  ADD CONSTRAINT fk_items_show FOREIGN KEY (show_id)
    REFERENCES live_shows(id) ON DELETE SET NULL;

-- ============================================================
--  BIDS  (append-only ledger; current_bid on items is derived)
-- ============================================================
CREATE TABLE IF NOT EXISTS bids (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  item_id       UUID NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  user_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  amount        NUMERIC(12,2) NOT NULL,
  status        bid_status NOT NULL DEFAULT 'placed',
  is_auto       BOOLEAN NOT NULL DEFAULT FALSE,   -- proxy/max bid
  max_amount    NUMERIC(12,2),                    -- for proxy bidding
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_bids_item ON bids (item_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_bids_user ON bids (user_id);
-- Guard: a bid must beat the item's current bid (enforced in service layer + this CHECK helps)
CREATE INDEX IF NOT EXISTS idx_bids_item_amount ON bids (item_id, amount DESC);

-- ============================================================
--  PAYMENTS / SUBSCRIPTIONS  (mirror of Stripe state)
-- ============================================================
CREATE TABLE IF NOT EXISTS payments (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind                   payment_kind NOT NULL,
  state                  payment_state NOT NULL DEFAULT 'pending',
  amount                 NUMERIC(12,2),
  currency               TEXT NOT NULL DEFAULT 'usd',
  stripe_object_id       TEXT,        -- subscription / paymentintent / setupintent id
  stripe_price_id        TEXT,
  related_item_id        UUID REFERENCES items(id),
  related_addon          addon_key,
  current_period_end     TIMESTAMPTZ,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_payments_user ON payments (user_id);
CREATE INDEX IF NOT EXISTS idx_payments_stripe ON payments (stripe_object_id);

-- Idempotency: record processed Stripe event ids so webhooks are safe to retry
CREATE TABLE IF NOT EXISTS stripe_events (
  id           TEXT PRIMARY KEY,        -- Stripe event id (evt_...)
  type         TEXT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ============================================================
--  MARKET MATCH cache  (premium reverse-image search results)
-- ============================================================
CREATE TABLE IF NOT EXISTS market_match_cache (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  item_id      UUID NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  payload      JSONB NOT NULL,          -- normalized comps + valuation
  provider     TEXT NOT NULL DEFAULT 'serpapi-google-lens',
  fetched_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at   TIMESTAMPTZ NOT NULL,    -- cache TTL (e.g. 24h)
  UNIQUE (item_id)
);

-- ============================================================
--  WATCHLIST / FOLLOWS
-- ============================================================
CREATE TABLE IF NOT EXISTS watchlist (
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_id    UUID NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, item_id)
);
CREATE TABLE IF NOT EXISTS follows (
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  seller_id  UUID NOT NULL REFERENCES seller_profiles(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, seller_id)
);

-- ============================================================
--  REFERRAL INVITES
-- ============================================================
CREATE TABLE IF NOT EXISTS referrals (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  referrer_id   UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code          TEXT UNIQUE NOT NULL,
  invited_email CITEXT,
  joined_user_id UUID REFERENCES users(id),
  credited      BOOLEAN NOT NULL DEFAULT FALSE,    -- credited only when invitee verifies
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ============================================================
--  updated_at triggers
-- ============================================================
CREATE OR REPLACE FUNCTION touch_updated_at() RETURNS trigger AS $$
BEGIN NEW.updated_at = now(); RETURN NEW; END;
$$ LANGUAGE plpgsql;

DO $$ BEGIN
  CREATE TRIGGER t_users_touch   BEFORE UPDATE ON users          FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
  CREATE TRIGGER t_seller_touch  BEFORE UPDATE ON seller_profiles FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
  CREATE TRIGGER t_items_touch   BEFORE UPDATE ON items          FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
  CREATE TRIGGER t_pay_touch     BEFORE UPDATE ON payments       FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN null; END $$;
