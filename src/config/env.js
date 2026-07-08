// src/config/env.js — central, validated environment config
import dotenv from 'dotenv';
dotenv.config();

function required(name, fallback = undefined) {
  const v = process.env[name] ?? fallback;
  if (v === undefined) {
    // In production (Railway) all secrets come from the dashboard; fail loud.
    throw new Error(`Missing required env var: ${name}`);
  }
  return v;
}
function optional(name, fallback = '') {
  return process.env[name] ?? fallback;
}

export const config = {
  env:  optional('NODE_ENV', 'development'),
  port: parseInt(optional('PORT', '8080'), 10),     // Railway injects PORT

  // Postgres — Railway provides DATABASE_URL automatically when you add a PG plugin
  databaseUrl: required('DATABASE_URL'),
  pgSsl: optional('PGSSL', 'true') === 'true',       // Railway PG requires SSL

  // JWT
  jwt: {
    accessSecret:  required('JWT_ACCESS_SECRET'),
    refreshSecret: required('JWT_REFRESH_SECRET'),
    accessTtl:  optional('JWT_ACCESS_TTL', '15m'),
    refreshTtl: optional('JWT_REFRESH_TTL', '30d'),
    issuer: 'vaultdrop',
  },

  // Free tier
  freeTierHours: parseInt(optional('FREE_TIER_HOURS', '72'), 10),

  // Stripe
  stripe: {
    secretKey:       required('STRIPE_SECRET_KEY'),
    webhookSecret:   required('STRIPE_WEBHOOK_SECRET'),
    // Price IDs (create these in the Stripe dashboard, paste the price_… ids)
    prices: {
      premium:        optional('STRIPE_PRICE_PREMIUM'),         // Market Match $24.99/mo
      sellerLease:    optional('STRIPE_PRICE_SELLER_LEASE'),    // $109/mo
      addonBoost:     optional('STRIPE_PRICE_ADDON_BOOST'),     // $59/mo
      addonAutoprice: optional('STRIPE_PRICE_ADDON_AUTOPRICE'), // $49/mo
      addonInsights:  optional('STRIPE_PRICE_ADDON_INSIGHTS'),  // $69/mo
    },
  },

  // OAuth (social sign-up) — client ids/secrets per provider
  oauth: {
    google:   { clientId: optional('GOOGLE_CLIENT_ID'),   clientSecret: optional('GOOGLE_CLIENT_SECRET') },
    apple:    { clientId: optional('APPLE_CLIENT_ID'),    teamId: optional('APPLE_TEAM_ID'), keyId: optional('APPLE_KEY_ID'), privateKey: optional('APPLE_PRIVATE_KEY') },
    facebook: { clientId: optional('FACEBOOK_CLIENT_ID'), clientSecret: optional('FACEBOOK_CLIENT_SECRET') },
  },

  // Market Match (SerpApi Google Lens)
  marketMatch: {
    apiKey: optional('SERPAPI_KEY'),
    cacheTtlHours: parseInt(optional('MARKET_MATCH_TTL_HOURS', '24'), 10),
  },

  // CORS — your front-end origin(s)
  corsOrigins: optional('CORS_ORIGINS', '*').split(',').map(s => s.trim()),
};
