// src/services/stripe.js — all Stripe interactions
import Stripe from 'stripe';
import { config } from '../config/env.js';
import { query } from '../db/pool.js';

export const stripe = new Stripe(config.stripe.secretKey, { apiVersion: '2024-12-18.acacia' });

// Ensure the user has a Stripe customer; persist the id.
export async function ensureCustomer(user) {
  if (user.stripe_customer_id) return user.stripe_customer_id;
  const customer = await stripe.customers.create({
    email: user.email,
    name: user.display_name || undefined,
    metadata: { vaultdrop_user_id: user.id },
  });
  await query('UPDATE users SET stripe_customer_id=$1 WHERE id=$2', [customer.id, user.id]);
  return customer.id;
}

// ── BIDDER VERIFICATION ──────────────────────────────────────────────
// We don't charge to enable bidding; we verify a card via a SetupIntent.
// The front-end confirms it with Stripe Elements; the webhook then flips
// the user to auth_status='full', payment_verified=true.
export async function createBidderSetupIntent(user) {
  const customer = await ensureCustomer(user);
  const si = await stripe.setupIntents.create({
    customer,
    usage: 'off_session',                 // so we can later charge a won auction
    payment_method_types: ['card'],
    metadata: { vaultdrop_user_id: user.id, purpose: 'bidder_verification' },
  });
  return { clientSecret: si.client_secret, setupIntentId: si.id };
}

// ── SUBSCRIPTIONS (premium, lease, add-ons) ─────────────────────────
// Returns a Checkout Session URL for the given price.
export async function createSubscriptionCheckout(user, { priceId, kind, addon, successUrl, cancelUrl, metadata = {} }) {
  if (!priceId) throw new Error('missing_price_id');
  const customer = await ensureCustomer(user);
  const session = await stripe.checkout.sessions.create({
    mode: 'subscription',
    customer,
    line_items: [{ price: priceId, quantity: 1 }],
    success_url: successUrl,
    cancel_url: cancelUrl,
    metadata: { vaultdrop_user_id: user.id, kind, addon: addon || '', ...metadata },
  });
  return { url: session.url, sessionId: session.id };
}

// Cancel a subscription (premium / lease / add-on).
export async function cancelSubscription(stripeSubscriptionId) {
  return stripe.subscriptions.cancel(stripeSubscriptionId);
}

// ── AUCTION SETTLEMENT ───────────────────────────────────────────────
// Charge the winner off-session using their saved payment method.
export async function chargeAuctionWinner(user, amountUsd, item) {
  const customer = await ensureCustomer(user);
  const pi = await stripe.paymentIntents.create({
    customer,
    amount: Math.round(amountUsd * 100),
    currency: 'usd',
    payment_method: user.default_pm_id || undefined,
    off_session: true,
    confirm: true,
    metadata: { vaultdrop_user_id: user.id, item_id: item.id, purpose: 'auction_settlement' },
  });
  return pi;
}

// Map a Stripe price id back to our internal kind/addon for webhook handling.
export function classifyPrice(priceId) {
  const p = config.stripe.prices;
  if (priceId === p.premium)        return { kind: 'premium_sub' };
  if (priceId === p.sellerLease)    return { kind: 'seller_lease' };
  if (priceId === p.addonBoost)     return { kind: 'seller_addon', addon: 'boost' };
  if (priceId === p.addonAutoprice) return { kind: 'seller_addon', addon: 'autopricing' };
  if (priceId === p.addonInsights)  return { kind: 'seller_addon', addon: 'insights' };
  return { kind: 'setup_only' };
}
