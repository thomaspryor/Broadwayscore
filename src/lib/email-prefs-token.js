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
 * voids every token: then run `node scripts/email-prefs/daily.mjs --all`
 * and the version digit moves to "2". Until then, a stale link lands on the
 * page's "email me a fresh link" step, never on an error.
 *
 * Pure and dependency-free: the site routes and the Actions scripts share it.
 */
const crypto = require('crypto');
const { EMAIL_TOPICS } = require('./email-topics.js');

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

/**
 * Money unsubscribe links sent before BRO-9315 carry no token, so anyone could
 * unsubscribe anyone. Those already-sent links keep working until this date
 * (CAN-SPAM: 30+ days after the last unsigned send); after it, an unsigned link
 * is refused and lands on the settings page's "email me a link" step.
 */
const UNSIGNED_MONEY_LINKS_UNTIL = Date.parse('2027-02-15T00:00:00Z');
function unsignedMoneyLinkAllowed(nowMs = Date.now()) {
  return nowMs < UNSIGNED_MONEY_LINKS_UNTIL;
}

/** Signed Profitability Scorecard unsubscribe link (money welcome email, one-click header). */
function moneyUnsubscribeUrl(email, key, origin = SITE) {
  const e = normalizeEmail(email);
  // tokenFor throws without a key: an unsigned link would stop working after the grace date.
  return `${origin}/api/unsubscribe?list=money&email=${encodeURIComponent(e)}&t=${tokenFor(e, key)}`;
}

/** Settings page link for one reader (transactional sends, where we know the address). */
function settingsUrl(email, key, origin = SITE) {
  const e = normalizeEmail(email);
  return `${origin}/email-settings?e=${encodeURIComponent(e)}&t=${tokenFor(e, key)}`;
}

/**
 * List-Unsubscribe=One-Click target for one email type (RFC 8058): mail apps
 * POST here and the reader drops that one topic. Pair it with
 * `List-Unsubscribe-Post: List-Unsubscribe=One-Click`.
 */
function oneClickUrl(email, topicKey, key, origin = SITE) {
  const e = normalizeEmail(email);
  if (!Object.prototype.hasOwnProperty.call(EMAIL_TOPICS, topicKey)) throw new Error(`oneClickUrl: unknown topic ${topicKey}`);
  return `${origin}/api/email-prefs/one-click?e=${encodeURIComponent(e)}&t=${tokenFor(e, key)}&topic=${topicKey}`;
}

/**
 * Settings page link inside a Resend broadcast: Resend fills in each
 * contact's address and stored token at send time.
 */
const BROADCAST_SETTINGS_URL = `${SITE}/email-settings?e={{{contact.email}}}&t={{{contact.${TOKEN_PROPERTY}}}}`;

const SITE_CHECK_EMAIL = 'delivered@resend.dev';

/**
 * Does the live site verify links signed with this key? Links are signed in two
 * places (the site, and jobs in GitHub Actions), so a key that differs between
 * them breaks every job-signed link at once. 'ok' | 'mismatch' | 'unreachable'.
 */
async function siteKeyCheck(key, { origin = SITE, fetchImpl = fetch } = {}) {
  const url = `${origin}/api/email-prefs?check=1&e=${encodeURIComponent(SITE_CHECK_EMAIL)}&t=${tokenFor(SITE_CHECK_EMAIL, key)}`;
  let res;
  try { res = await fetchImpl(url, { signal: AbortSignal.timeout(15000) }); } catch { return 'unreachable'; }
  if (res.status === 200) return 'ok';
  if (res.status === 401) return 'mismatch';
  // 503 from this route (check=1 returns before Resend is touched) means the site has
  // no signing key at all: every link it is sent would fail, same as a mismatch.
  if (res.status === 503) return 'no-site-key';
  return 'unreachable';
}

module.exports = {
  siteKeyCheck,
  TOKEN_PROPERTY, normalizeEmail, signingKey, tokenFor, verifyToken, settingsUrl, oneClickUrl, BROADCAST_SETTINGS_URL,
  UNSIGNED_MONEY_LINKS_UNTIL, unsignedMoneyLinkAllowed, moneyUnsubscribeUrl,
};
