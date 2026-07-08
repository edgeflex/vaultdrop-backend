// scripts/free-tier-expiry-worker.js
// Sweeps expired Quick Browse (free) accounts. Run as a Railway cron service
// (e.g. every 15 min):  npm run worker:expiry
//
// We don't delete accounts — we just mark the window lapsed so the API's
// requireActiveAccess gate returns 402 and the app shows the upgrade wall.
// (The gate already computes expiry live; this worker is for analytics,
//  notifications, and any cleanup you want to batch.)
import { pool, query } from '../src/db/pool.js';
import { logger } from '../src/utils/logger.js';

async function run() {
  // Find newly-expired free users (expired in the last hour) to notify.
  const { rows } = await query(
    `SELECT id, email, free_expires_at
       FROM users
      WHERE signup_tier='browse'
        AND auth_status='partial'
        AND free_expires_at IS NOT NULL
        AND free_expires_at <= now()
        AND free_expires_at > now() - interval '1 hour'`,
  );

  logger.info(`Free-tier expiry sweep: ${rows.length} newly-expired account(s)`);

  for (const u of rows) {
    // Hook: send "your free trial ended — upgrade to keep bidding" email here.
    logger.info({ userId: u.id, email: u.email }, 'free_tier_expired');
    // Example: await sendUpgradeEmail(u.email);
  }

  await pool.end();
}

run().catch((err) => { logger.error({ err }, 'expiry worker failed'); process.exit(1); });
