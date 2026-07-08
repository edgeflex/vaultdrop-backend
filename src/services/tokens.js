// src/services/tokens.js — JWT access tokens + opaque refresh tokens
import jwt from 'jsonwebtoken';
import argon2 from 'argon2';
import crypto from 'node:crypto';
import { config } from '../config/env.js';
import { query } from '../db/pool.js';

export function signAccessToken(user) {
  return jwt.sign(
    {
      sub: user.id,
      email: user.email,
      auth_status: user.auth_status,
      signup_tier: user.signup_tier,
      is_premium: user.is_premium,
    },
    config.jwt.accessSecret,
    { expiresIn: config.jwt.accessTtl, issuer: config.jwt.issuer },
  );
}

export function verifyAccessToken(token) {
  return jwt.verify(token, config.jwt.accessSecret, { issuer: config.jwt.issuer });
}

// Refresh tokens: random opaque string, only its hash is stored.
export async function issueRefreshToken(userId, { userAgent, ip } = {}) {
  const raw = crypto.randomBytes(48).toString('base64url');
  const refresh_hash = await argon2.hash(raw);
  const ttlDays = parseInt(config.jwt.refreshTtl, 10) || 30;
  const expires = new Date(Date.now() + ttlDays * 86400_000);
  const { rows } = await query(
    `INSERT INTO sessions(user_id, refresh_hash, user_agent, ip, expires_at)
     VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    [userId, refresh_hash, userAgent || null, ip || null, expires],
  );
  // token sent to client = sessionId.rawSecret  (sessionId lets us look up the row fast)
  return `${rows[0].id}.${raw}`;
}

export async function rotateRefreshToken(token, ctx) {
  const [sessionId, raw] = String(token).split('.');
  if (!sessionId || !raw) return null;
  const { rows } = await query(
    `SELECT * FROM sessions WHERE id=$1 AND revoked_at IS NULL AND expires_at > now()`,
    [sessionId],
  );
  const sess = rows[0];
  if (!sess) return null;
  const ok = await argon2.verify(sess.refresh_hash, raw);
  if (!ok) return null;
  // revoke old, issue new (rotation)
  await query('UPDATE sessions SET revoked_at = now() WHERE id=$1', [sessionId]);
  return issueRefreshToken(sess.user_id, ctx);
}

export async function revokeAllSessions(userId) {
  await query('UPDATE sessions SET revoked_at = now() WHERE user_id=$1 AND revoked_at IS NULL', [userId]);
}
