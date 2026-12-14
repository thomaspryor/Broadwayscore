'use strict';
/**
 * email-prefs-token.js (BRO-9315): the code in a reader's "Choose which emails
 * you get" link, so only the reader can change their own email settings.
 *
 *   token = "1" + hex(HMAC-SHA256(K, "email-prefs:" + normalizeEmail(email)))[:32]
 *   K     = HMAC-SHA256(SUPABASE_SERVICE_ROLE_KEY, "bsc-email-prefs-v1")
 *
 * No new secret (GitHub is at its 100-secret cap): K is derived from the
 * service key both Vercel and Actions already hold, the BRO-8056 precedent
 * (scripts/lib/show-refresh/revalidate-secret.js). EMAIL_PREFS_SECRET, when
 * set, wins (local runs, a future dedicated secret).
 *
 * The token never expires: it rides every email footer (CAN-SPAM wants the
 * link to keep working) and is stored on the Resend contact as the
 * `prefs_token` property so broadcasts can print it. Rotating the service key
 * voids every token: then run `node scripts/email-prefs/ensure-tokens.mjs --all`
 * and the version digit moves to "2". Until then, a stale link lands on the
 * page's "email me a fresh link" step, never on an error.
 *
 * Pure and dependency-free: the site routes and the Actions scripts share it.
 */
const crypto = require('crypto');

const TOKEN_VERSION = '1';
const DERIVE_LABEL = 'bsc-email-prefs-v1';
const TOKEN_HEX = 32; // 128 bits
const TOKEN_PROPERTY = 'prefs_token';

/** One normaliser for every email comparison in this feature. */
function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

/** Signing key from env, or null when no secret is available. */
function signingKey(env = process.env) {
  if (env.EMAIL_PREFS_SECRET) return String(env.EMAIL_PREFS_SECRET);
  const base = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!base || String(base).length < 20) return null;
  return crypto.createHmac('sha256', String(base)).update(DERIVE_LABEL).digest('hex');
}

function tokenFor(email, key) {
  if (!key) throw new Error('email-prefs-token: no signing key (SUPABASE_SERVICE_ROLE_KEY unset)');
  const e = normalizeEmail(email);
  if (!e.includes('@')) throw new Error('email-prefs-token: not an email address');
  const mac = crypto.createHmac('sha256', key).update(`email-prefs:${e}`).digest('hex').slice(0, TOKEN_HEX);
  return `${TOKEN_VERSION}${mac}`;
}

/** { ok: true, email } or { ok: false, reason: 'no-key' | 'malformed' | 'bad-signature' }. */
function verifyToken(email, token, key) {
  if (!key) return { ok: false, reason: 'no-key' };
  const e = normalizeEmail(email);
  const t = String(token || '');
  if (!e.includes('@') || !/^[0-9][0-9a-f]{32}$/.test(t)) return { ok: false, reason: 'malformed' };
  const expected = tokenFor(e, key);
  if (!crypto.timingSafeEqual(Buffer.from(t), Buffer.from(expected))) return { ok: false, reason: 'bad-signature' };
  return { ok: true, email: e };
}

const SITE = 'https://broadwayscorecard.com';

/** Settings page link for one reader (transactional sends, where we know the address). */
function settingsUrl(email, key, origin = SITE) {
  const e = normalizeEmail(email);
  return `${origin}/email-settings?e=${encodeURIComponent(e)}&t=${tokenFor(e, key)}`;
}

/**
 * Settings page link inside a Resend broadcast: Resend fills in each
 * contact's address and stored token at send time.
 */
const BROADCAST_SETTINGS_URL = `${SITE}/email-settings?e={{{contact.email}}}&t={{{contact.${TOKEN_PROPERTY}}}}`;

module.exports = {
  TOKEN_PROPERTY, normalizeEmail, signingKey, tokenFor, verifyToken, settingsUrl, BROADCAST_SETTINGS_URL,
};
