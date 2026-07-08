// src/services/oauth.js — verify provider tokens, return { sub, email, name, email_verified }
//
// These call the providers' public token-info / userinfo endpoints. In production
// you typically verify Google/Apple id_tokens by signature against their JWKS;
// for clarity here we use the providers' tokeninfo/userinfo endpoints which is
// simpler and works server-side. Swap to JWKS verification for higher throughput.
import { config } from '../config/env.js';

export async function verifySocialToken(provider, token) {
  switch (provider) {
    case 'google':   return verifyGoogle(token);
    case 'facebook': return verifyFacebook(token);
    case 'apple':    return verifyApple(token);
    default: throw new Error('unsupported_provider');
  }
}

async function verifyGoogle(idToken) {
  // Google id_token introspection
  const r = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`);
  if (!r.ok) throw new Error('google_verify_failed');
  const d = await r.json();
  if (config.oauth.google.clientId && d.aud !== config.oauth.google.clientId) {
    throw new Error('google_aud_mismatch');
  }
  return { sub: d.sub, email: d.email, name: d.name, email_verified: d.email_verified === 'true' || d.email_verified === true };
}

async function verifyFacebook(accessToken) {
  const r = await fetch(`https://graph.facebook.com/me?fields=id,name,email&access_token=${encodeURIComponent(accessToken)}`);
  if (!r.ok) throw new Error('facebook_verify_failed');
  const d = await r.json();
  if (!d.id) throw new Error('facebook_no_id');
  return { sub: d.id, email: d.email || `${d.id}@facebook.local`, name: d.name, email_verified: !!d.email };
}

async function verifyApple(idToken) {
  // Apple issues a signed JWT (id_token). Decode the payload; verify signature
  // against https://appleid.apple.com/auth/keys (JWKS) in production.
  const [, payloadB64] = idToken.split('.');
  if (!payloadB64) throw new Error('apple_bad_token');
  const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  if (config.oauth.apple.clientId && payload.aud !== config.oauth.apple.clientId) {
    throw new Error('apple_aud_mismatch');
  }
  return { sub: payload.sub, email: payload.email || `${payload.sub}@apple.local`, name: null, email_verified: payload.email_verified === 'true' || payload.email_verified === true };
}
