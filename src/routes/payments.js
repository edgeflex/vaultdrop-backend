// src/routes/payments.js
import { Router } from 'express';
import { config } from '../config/env.js';
import { requireAuth } from '../middleware/auth.js';
import {
  createBidderSetupIntent,
  createSubscriptionCheckout,
  cancelSubscription,
} from '../services/stripe.js';
import { query } from '../db/pool.js';

export const paymentsRouter = Router();

// ── 1. Become a Full Bidder — verify a card (SetupIntent) ──────────
// Front-end takes the clientSecret and confirms with Stripe Elements.
// On setup_intent.succeeded the webhook promotes the user to 'full'.
paymentsRouter.post('/bidder/setup-intent', requireAuth, async (req, res) => {
  const { clientSecret, setupIntentId } = await createBidderSetupIntent(req.user);
  res.json({ clientSecret, setupIntentId });
});

// ── 2. Premium (Market Match) subscription — $24.99/mo ─────────────
paymentsRouter.post('/premium/checkout', requireAuth, async (req, res) => {
  const { successUrl, cancelUrl } = req.body || {};
  const out = await createSubscriptionCheckout(req.user, {
    priceId: config.stripe.prices.premium,
    kind: 'premium_sub',
    successUrl: successUrl || 'https://app.vaultdrop.com/premium/success',
    cancelUrl:  cancelUrl  || 'https://app.vaultdrop.com/premium/cancel',
  });
  res.json(out);
});

// ── 3. Seller storefront lease — $109/mo ───────────────────────────
paymentsRouter.post('/seller/lease/checkout', requireAuth, async (req, res) => {
  const { successUrl, cancelUrl, shopName, shopSlug, category } = req.body || {};
  // Create the (inactive) seller profile up front; webhook flips lease_active.
  await query(
    `INSERT INTO seller_profiles(user_id, shop_name, shop_slug, category, initials)
     VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (user_id) DO UPDATE SET shop_name=$2, shop_slug=$3, category=$4`,
    [req.user.id, shopName || 'My Shop', (shopSlug || `shop-${req.user.id.slice(0,8)}`),
     category || null, (shopName || 'MS').slice(0,2).toUpperCase()],
  ).catch(() => {});
  const out = await createSubscriptionCheckout(req.user, {
    priceId: config.stripe.prices.sellerLease,
    kind: 'seller_lease',
    successUrl: successUrl || 'https://app.vaultdrop.com/seller/success',
    cancelUrl:  cancelUrl  || 'https://app.vaultdrop.com/seller/cancel',
  });
  res.json(out);
});

// ── 4. Seller add-ons — boost / autopricing / insights ─────────────
const ADDON_PRICE = {
  boost:       () => config.stripe.prices.addonBoost,
  autopricing: () => config.stripe.prices.addonAutoprice,
  insights:    () => config.stripe.prices.addonInsights,
};
paymentsRouter.post('/seller/addon/:addon/checkout', requireAuth, async (req, res) => {
  const addon = req.params.addon;
  const priceFn = ADDON_PRICE[addon];
  if (!priceFn) return res.status(400).json({ error: 'unknown_addon' });
  const out = await createSubscriptionCheckout(req.user, {
    priceId: priceFn(),
    kind: 'seller_addon',
    addon,
    successUrl: req.body?.successUrl || 'https://app.vaultdrop.com/seller/studio',
    cancelUrl:  req.body?.cancelUrl  || 'https://app.vaultdrop.com/seller/studio',
  });
  res.json(out);
});

// ── Cancel an add-on / premium / lease subscription ────────────────
paymentsRouter.post('/subscription/:id/cancel', requireAuth, async (req, res) => {
  // ensure the subscription belongs to this user
  const { rows } = await query(
    'SELECT * FROM payments WHERE stripe_object_id=$1 AND user_id=$2',
    [req.params.id, req.user.id]);
  if (!rows[0]) return res.status(404).json({ error: 'not_found' });
  await cancelSubscription(req.params.id);
  res.json({ ok: true });
});
