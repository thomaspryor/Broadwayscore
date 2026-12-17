'use strict';

// BRO-6763: one owner-only email per new Profitability Scorecard sign-up.
// Pure decision logic; scripts/money-signup-notify.js does the I/O.
//
// Stateless on purpose: no cursor to commit every 15 minutes. A row is "new"
// when created_at is after SEED and inside WINDOW_MS. Resend's Idempotency-Key
// (24h, first send wins) stops a row being emailed twice while it sits in the
// window; WINDOW_MS stays under 24h so the key always outlives the window.
// Cost: a gap in runs longer than WINDOW_MS loses those rows (the daily digest
// still counts them). SEED only matters for the first WINDOW_MS after deploy.

const crypto = require('crypto');
const { isOwnerTestEmail, parseSignupPage } = require('./admin-money-signups');

// Newest sign-up that existed when this was built (44 rows): never emailed.
const SEED = '2026-10-30T23:25:33.639794+00:00';
const WINDOW_MS = 20 * 60 * 60 * 1000;
const MAX_PER_RUN = 10;
// BRO-9481: since each sign-up now starts a run within seconds, the burst cap must look at a short
// span, not the whole 20h window: a normal busy day (11+ sign-ups) would otherwise re-send everything
// as an ever-growing digest. Only more than `cap` sign-ups inside this span count as a burst.
const BURST_MS = 60 * 60 * 1000;

function rowKey(row, secret) {
  // Logs of this public repo print the key, so never derive it from the bare email.
  const mac = crypto.createHmac('sha256', secret || 'money-signup').update(String(row.email).toLowerCase()).digest('hex').slice(0, 16);
  return `money-signup:${Date.parse(row.created_at)}:${mac}`;
}

/**
 * rows: every table row (email, created_at, role, first_page, signup_count).
 * Returns { send, digest, total }. Fresh rows get one email each (deduped by key).
 * Rows with more than `cap` real rows within `burstMs` of them (a burst, likely
 * abuse) go in one digest instead; every other fresh row still goes one each.
 * digestKey changes only when the set of burst rows changes, so a repeat run
 * over the same set is deduped. (Stateless code cannot tell which
 * rows an earlier run sent, so "first N now, rest later" would resend the
 * first N and strand the rest.) ordinal = 1-based running total at that row,
 * owner test addresses excluded.
 */
function planNotifications(rows, { now = new Date(), seed = SEED, windowMs = WINDOW_MS, cap = MAX_PER_RUN, burstMs = BURST_MS, secret } = {}) {
  const real = rows
    .filter(r => typeof r?.email === 'string' && Number.isFinite(Date.parse(r.created_at)) && !isOwnerTestEmail(r.email))
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.email.localeCompare(b.email));
  const seedMs = Date.parse(seed);
  const since = Math.max(seedMs, new Date(now).getTime() - windowMs);
  const fresh = [];
  real.forEach((row, i) => {
    const t = Date.parse(row.created_at);
    if (t > since && t <= new Date(now).getTime()) fresh.push({ row, ordinal: i + 1, key: rowKey(row, secret) });
  });
  // A row is a burst row when more than `cap` real rows sit within burstMs of it on either side. That
  // depends only on the rows, never on `now`, so a row digested once stays digested as it ages and is
  // never re-sent one by one later (BRO-9481 review). Two-pointer scan over the sorted list.
  const ts = real.map(r => Date.parse(r.created_at));
  const inBurst = new Array(real.length).fill(false);
  for (let i = 0, lo = 0, hi = 0; i < real.length; i++) {
    while (ts[lo] < ts[i] - burstMs) lo++;
    while (hi + 1 < real.length && ts[hi + 1] <= ts[i] + burstMs) hi++;
    inBurst[i] = hi - lo + 1 > cap;
  }
  const burst = fresh.filter(f => inBurst[f.ordinal - 1]);
  if (burst.length === 0) return { send: fresh, digest: null, total: real.length };
  const digestKey = 'money-signup-digest:' + crypto.createHash('sha256').update(burst.map(f => f.key).join('|')).digest('hex').slice(0, 24);
  return { send: fresh.filter(f => !burst.includes(f)), digest: { items: burst, key: digestKey }, total: real.length };
}

function esc(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// BRO-9481: one number only. The old "Running total: 133 (135 now)" showed two totals when a run
// caught up on several sign-ups, and read as a count that could not be trusted.
function buildSignupEmail({ row, ordinal }) {
  const subject = `New Profitability Scorecard sign-up #${ordinal}`;
  // The signup writers store source:path, not a URL. No origin was recorded,
  // so show the path and source separately instead of implying a URL scheme.
  const page = parseSignupPage(row.first_page);
  const pageLines = page ? [['First page path', page.path], ['Signup source', page.source]]
    : [['First page', row.first_page || 'unknown']];
  const lines = [
    ['Email', row.email], ['Role', row.role || 'not given'], ...pageLines,
    ['Sign-up count', row.signup_count == null ? 1 : row.signup_count], ['Signed up', row.created_at],
    ['Total sign-ups', ordinal],
  ];
  const html = `<div style="font-family:system-ui,sans-serif;max-width:600px"><h2>${esc(subject)}</h2><ul>${
    lines.map(([k, v]) => `<li><strong>${esc(k)}:</strong> ${esc(v)}</li>`).join('')}</ul>` +
    '<p style="color:#999;font-size:12px">Owner-only notification. This person was not emailed.</p></div>';
  return { subject, html };
}

function buildDigestEmail({ items }, total) {
  const subject = `${items.length} new Profitability Scorecard sign-ups at once`;
  const li = items.map(({ row, ordinal }) => `<li>#${ordinal} ${esc(row.email)} (${esc(row.role || 'no role')}, ${esc(row.created_at)})</li>`).join('');
  const html = `<div style="font-family:system-ui,sans-serif;max-width:600px"><h2>${esc(subject)}</h2><p>Over the per-run cap, so sent as one email. ${total} sign-ups now.</p><ul>${li}</ul>` +
    '<p style="color:#999;font-size:12px">Owner-only notification. These people were not emailed.</p></div>';
  return { subject, html };
}

module.exports = { buildDigestEmail, SEED, WINDOW_MS, MAX_PER_RUN, BURST_MS, rowKey, planNotifications, buildSignupEmail };
