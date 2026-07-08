// src/routes/webhooks.js — Stripe webhook receiver
// IMPORTANT: this route must receive the RAW body (see server.js mounting).
import { Router } from 'express';
import { stripe, classifyPrice } from '../services/stripe.js';
import { config } from '../config/env.js';
import { query, withTx } from '../db/pool.js';
import { logger } from '../utils/logger.js';

export const webhookRouter = Router();

webhookRouter.post('/stripe', async (req, res) => {
  let event;
  try {
    event = stripe.webhooks.constructEvent(
      req.body,                                  // raw Buffer
      req.headers['stripe-signature'],
      config.stripe.webhookSecret,
    );
  } catch (err) {
    logger.warn({ err: err.message }, 'Stripe signature verification failed');
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  // Idempotency — ignore events we've already processed.
  const seen = await query('SELECT 1 FROM stripe_events WHERE id=$1', [event.id]);
  if (seen.rowCount) return res.json({ received: true, duplicate: true });

  try {
    await handleEvent(event);
    await query('INSERT INTO stripe_events(id, type) VALUES ($1,$2)', [event.id, event.type]);
  } catch (err) {
    logger.error({ err, type: event.type }, 'Webhook handler failed');
    return res.status(500).json({ error: 'handler_failed' }); // Stripe will retry
  }
  res.json({ received: true });
});

async function userByCustomer(customerId) {
  const { rows } = await query('SELECT * FROM users WHERE stripe_customer_id=$1', [customerId]);
  return rows[0] || null;
}

async function handleEvent(event) {
  switch (event.type) {

    // ── Bidder verification complete ────────────────────────────────
    case 'setup_intent.succeeded': {
      const si = event.data.object;
      if (si.metadata?.purpose !== 'bidder_verification') break;
      const userId = si.metadata.vaultdrop_user_id;
      // Save the verified PM and promote to Full Bidder.
      await query(
        `UPDATE users
            SET payment_verified = TRUE,
                auth_status      = 'full',
                signup_tier      = 'bidder',
                default_pm_id    = $2,
                free_expires_at  = NULL    -- free clock no longer applies
          WHERE id = $1`,
        [userId, si.payment_method],
      );
      logger.info({ userId }, 'User verified as Full Bidder');
      break;
    }

    // ── Subscription created/updated (premium, lease, add-ons) ──────
    case 'customer.subscription.created':
    case 'customer.subscription.updated': {
      const sub = event.data.object;
      const user = await userByCustomer(sub.customer);
      if (!user) break;
      const priceId = sub.items?.data?.[0]?.price?.id;
      const { kind, addon } = classifyPrice(priceId);
      const active = ['active', 'trialing', 'past_due'].includes(sub.status);
      const periodEnd = sub.current_period_end ? new Date(sub.current_period_end * 1000) : null;

      await withTx(async (c) => {
        // Mirror into payments
        await c.query(
          `INSERT INTO payments(user_id, kind, state, stripe_object_id, stripe_price_id, related_addon, current_period_end)
           VALUES ($1,$2,$3,$4,$5,$6,$7)
           ON CONFLICT DO NOTHING`,
          [user.id, kind, sub.status, sub.id, priceId, addon || null, periodEnd],
        );

        if (kind === 'premium_sub') {
          await c.query('UPDATE users SET is_premium=$2, premium_until=$3 WHERE id=$1',
            [user.id, active, periodEnd]);
        }
        if (kind === 'seller_lease') {
          await c.query(
            `UPDATE seller_profiles SET lease_active=$2, lease_until=$3 WHERE user_id=$1`,
            [user.id, active, periodEnd]);
        }
        if (kind === 'seller_addon' && addon) {
          const sp = await c.query('SELECT id FROM seller_profiles WHERE user_id=$1', [user.id]);
          if (sp.rows[0]) {
            await c.query(
              `INSERT INTO seller_addons(seller_id, addon, active, stripe_subscription_id, current_period_end)
               VALUES ($1,$2,$3,$4,$5)
               ON CONFLICT (seller_id, addon)
               DO UPDATE SET active=$3, stripe_subscription_id=$4, current_period_end=$5`,
              [sp.rows[0].id, addon, active, sub.id, periodEnd]);
          }
        }
      });
      break;
    }

    // ── Subscription cancelled ──────────────────────────────────────
    case 'customer.subscription.deleted': {
      const sub = event.data.object;
      const user = await userByCustomer(sub.customer);
      if (!user) break;
      const priceId = sub.items?.data?.[0]?.price?.id;
      const { kind, addon } = classifyPrice(priceId);
      if (kind === 'premium_sub') await query('UPDATE users SET is_premium=FALSE WHERE id=$1', [user.id]);
      if (kind === 'seller_lease') await query('UPDATE seller_profiles SET lease_active=FALSE WHERE user_id=$1', [user.id]);
      if (kind === 'seller_addon' && addon) {
        await query(`UPDATE seller_addons SET active=FALSE
                       WHERE seller_id=(SELECT id FROM seller_profiles WHERE user_id=$1) AND addon=$2`,
          [user.id, addon]);
      }
      await query(`UPDATE payments SET state='canceled' WHERE stripe_object_id=$1`, [sub.id]);
      break;
    }

    // ── Recurring invoice paid / failed ─────────────────────────────
    case 'invoice.payment_failed': {
      const inv = event.data.object;
      await query(`UPDATE payments SET state='past_due' WHERE stripe_object_id=$1`, [inv.subscription]);
      break;
    }

    default:
      // ignore other event types
      break;
  }
}
