// src/middleware/auth.js — authentication + tier gates
import { verifyAccessToken } from '../services/tokens.js';
import { query } from '../db/pool.js';

// Attach req.user from the Bearer token (does not block if absent).
export async function attachUser(req, _res, next) {
  const hdr = req.headers.authorization || '';
  const token = hdr.startsWith('Bearer ') ? hdr.slice(7) : null;
  if (!token) return next();
  try {
    const claims = verifyAccessToken(token);
    // Load fresh row so tier/expiry checks reflect current DB state.
    const { rows } = await query('SELECT * FROM users WHERE id=$1', [claims.sub]);
    req.user = rows[0] || null;
  } catch {
    req.user = null;
  }
  next();
}

// Require a logged-in user (any tier).
export function requireAuth(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'auth_required' });
  next();
}

// Compute whether a browse-tier user's 72h free window has lapsed.
export function freeExpired(user) {
  return (
    user &&
    user.signup_tier === 'browse' &&
    user.auth_status === 'partial' &&
    user.free_expires_at &&
    new Date(user.free_expires_at).getTime() <= Date.now()
  );
}

// Gate ordinary browsing for expired free users (read endpoints can still 200,
// but anything behind this returns 402 to trigger the upgrade wall).
export function requireActiveAccess(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'auth_required' });
  if (freeExpired(req.user)) {
    return res.status(402).json({ error: 'free_tier_expired', upgrade: 'full_bidder' });
  }
  next();
}

// The bidding gate — only Stripe-verified Full Bidders may bid.
export function requireBidder(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'auth_required' });
  if (req.user.auth_status !== 'full' || !req.user.payment_verified) {
    return res.status(402).json({ error: 'payment_verification_required', upgrade: 'full_bidder' });
  }
  next();
}

// Seller-only routes (must hold an active lease).
export async function requireSeller(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'auth_required' });
  const { rows } = await query(
    'SELECT * FROM seller_profiles WHERE user_id=$1 AND lease_active=TRUE',
    [req.user.id],
  );
  if (!rows[0]) return res.status(403).json({ error: 'seller_lease_required' });
  req.seller = rows[0];
  next();
}

export function requireAdmin(req, res, next) {
  if (!req.user?.is_admin) return res.status(403).json({ error: 'admin_required' });
  next();
}
