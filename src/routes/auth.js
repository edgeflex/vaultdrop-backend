// src/routes/auth.js
import { Router } from 'express';
import argon2 from 'argon2';
import { z } from 'zod';
import { query, withTx } from '../db/pool.js';
import { config } from '../config/env.js';
import { signAccessToken, issueRefreshToken, rotateRefreshToken, revokeAllSessions } from '../services/tokens.js';
import { requireAuth } from '../middleware/auth.js';
import { verifySocialToken } from '../services/oauth.js';

export const authRouter = Router();

// ---- helpers ----------------------------------------------------------------
function publicUser(u) {
  return {
    id: u.id,
    email: u.email,
    displayName: u.display_name,
    authStatus: u.auth_status,        // guest | partial | full
    signupTier: u.signup_tier,        // browse | bidder
    isPremium: u.is_premium,
    paymentVerified: u.payment_verified,
    freeExpiresAt: u.free_expires_at,
  };
}

async function sessionResponse(res, user, req) {
  const access = signAccessToken(user);
  const refresh = await issueRefreshToken(user.id, {
    userAgent: req.headers['user-agent'],
    ip: req.ip,
  });
  res.json({ user: publicUser(user), accessToken: access, refreshToken: refresh });
}

// Apply the 72h free window when a browse-tier account is created.
function freeWindowFields(tier) {
  if (tier !== 'browse') return { free_started_at: null, free_expires_at: null };
  const now = new Date();
  const expires = new Date(now.getTime() + config.freeTierHours * 3600_000);
  return { free_started_at: now, free_expires_at: expires };
}

// ---- EMAIL SIGN-UP ----------------------------------------------------------
const signupSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6),
  tier: z.enum(['browse', 'bidder']).default('browse'),
  displayName: z.string().min(1).max(60).optional(),
});

authRouter.post('/signup/email', async (req, res) => {
  const parsed = signupSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'invalid_input', details: parsed.error.flatten() });
  const { email, password, tier, displayName } = parsed.data;

  const exists = await query('SELECT 1 FROM users WHERE email=$1', [email]);
  if (exists.rowCount) return res.status(409).json({ error: 'email_in_use' });

  const password_hash = await argon2.hash(password);
  const fw = freeWindowFields(tier);
  // New accounts are 'partial' until Stripe verification turns them 'full'.
  const { rows } = await query(
    `INSERT INTO users(email, password_hash, display_name, auth_provider, auth_status, signup_tier, free_started_at, free_expires_at)
     VALUES ($1,$2,$3,'email','partial',$4,$5,$6) RETURNING *`,
    [email, password_hash, displayName || null, tier, fw.free_started_at, fw.free_expires_at],
  );
  await sessionResponse(res, rows[0], req);
});

// ---- SOCIAL SIGN-UP / LOGIN -------------------------------------------------
// Front-end completes OAuth with the provider, then posts the provider token here.
const socialSchema = z.object({
  provider: z.enum(['google', 'apple', 'facebook']),
  idToken: z.string().min(10),            // provider-issued id token / access token
  tier: z.enum(['browse', 'bidder']).default('browse'),
});

authRouter.post('/signup/social', async (req, res) => {
  const parsed = socialSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'invalid_input' });
  const { provider, idToken, tier } = parsed.data;

  // Verify the token with the provider, get a stable subject id + email.
  let profile;
  try {
    profile = await verifySocialToken(provider, idToken);
  } catch (e) {
    return res.status(401).json({ error: 'social_verification_failed' });
  }

  // Find existing by provider id or email, else create.
  const found = await query(
    `SELECT * FROM users WHERE (auth_provider=$1 AND provider_user_id=$2) OR email=$3 LIMIT 1`,
    [provider, profile.sub, profile.email],
  );
  if (found.rowCount) {
    await query('UPDATE users SET last_login_at=now() WHERE id=$1', [found.rows[0].id]);
    return sessionResponse(res, found.rows[0], req);
  }

  const fw = freeWindowFields(tier);
  const { rows } = await query(
    `INSERT INTO users(email, display_name, auth_provider, provider_user_id, email_verified,
                       auth_status, signup_tier, free_started_at, free_expires_at)
     VALUES ($1,$2,$3,$4,$5,'partial',$6,$7,$8) RETURNING *`,
    [profile.email, profile.name || null, provider, profile.sub, !!profile.email_verified,
     tier, fw.free_started_at, fw.free_expires_at],
  );
  await sessionResponse(res, rows[0], req);
});

// ---- EMAIL LOGIN ------------------------------------------------------------
authRouter.post('/login', async (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password) return res.status(400).json({ error: 'invalid_input' });
  const { rows } = await query('SELECT * FROM users WHERE email=$1', [email]);
  const user = rows[0];
  if (!user || !user.password_hash) return res.status(401).json({ error: 'invalid_credentials' });
  const ok = await argon2.verify(user.password_hash, password);
  if (!ok) return res.status(401).json({ error: 'invalid_credentials' });
  await query('UPDATE users SET last_login_at=now() WHERE id=$1', [user.id]);
  await sessionResponse(res, user, req);
});

// ---- REFRESH ----------------------------------------------------------------
authRouter.post('/refresh', async (req, res) => {
  const { refreshToken } = req.body || {};
  if (!refreshToken) return res.status(400).json({ error: 'missing_refresh' });
  const rotated = await rotateRefreshToken(refreshToken, {
    userAgent: req.headers['user-agent'], ip: req.ip,
  });
  if (!rotated) return res.status(401).json({ error: 'invalid_refresh' });
  // Reload the user behind the rotated session
  const [sessionId] = rotated.split('.');
  const { rows } = await query(
    `SELECT u.* FROM users u JOIN sessions s ON s.user_id=u.id WHERE s.id=$1`, [sessionId],
  );
  res.json({ accessToken: signAccessToken(rows[0]), refreshToken: rotated, user: publicUser(rows[0]) });
});

// ---- LOGOUT -----------------------------------------------------------------
authRouter.post('/logout', requireAuth, async (req, res) => {
  await revokeAllSessions(req.user.id);
  res.json({ ok: true });
});

// ---- ME ---------------------------------------------------------------------
authRouter.get('/me', requireAuth, (req, res) => {
  res.json({ user: publicUser(req.user) });
});
