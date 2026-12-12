'use strict';
/**
 * Profitability Scorecard sign-ups also join the main email list (owner call
 * 2026-12-11, BRO-9174): they get opening-night emails as well as Scorecard
 * emails. sync-followers.js reads money_scorecard_signups and adds each
 * address to data/subscribers.json ONCE. The imported set is remembered in
 * subscribers.json, so someone who later leaves the main list is never added
 * back by this path.
 *
 * Pure: no network, no file access. Callers pass the rows and the sets.
 */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * @param {Array<{email: string, unsubscribed_at?: string|null}>} rows money sign-ups
 * @param {Set<string>} current  emails on the main list now (lower-case)
 * @param {Set<string>} imported emails this path has handled before (lower-case)
 * @param {(e: string) => boolean} [isTestEmail]
 * @returns {{ toAdd: string[], markImported: string[], skipped: {unsubscribed: number, test: number, invalid: number, handledBefore: number, alreadyOnList: number} }}
 */
function planMoneyImports(rows, current, imported, isTestEmail = () => false) {
  const toAdd = [];
  const markImported = [];
  const skipped = { unsubscribed: 0, test: 0, invalid: 0, handledBefore: 0, alreadyOnList: 0 };
  const seen = new Set();
  for (const row of rows || []) {
    const email = String((row && row.email) || '').toLowerCase().trim();
    if (!EMAIL_RE.test(email)) { skipped.invalid++; continue; }
    if (seen.has(email)) continue;
    seen.add(email);
    if (email.endsWith('@bsc-test.dev') || isTestEmail(email)) { skipped.test++; continue; }
    if (imported.has(email)) { skipped.handledBefore++; continue; }
    // Left the Scorecard list before being imported: not a sign-up we act
    // on, and not marked. (The signup RPC does not clear unsubscribed_at on a
    // repeat sign-up, so today such a person stays skipped.)
    if (row.unsubscribed_at) { skipped.unsubscribed++; continue; }
    markImported.push(email);
    if (current.has(email)) { skipped.alreadyOnList++; continue; }
    toAdd.push(email);
  }
  return { toAdd, markImported, skipped };
}

/**
 * Read every money sign-up with the service role key, 1000 rows a page.
 * Returns null when the env is missing (callers skip the step).
 */
async function fetchMoneySignups({ url, key, fetchImpl = fetch, maxRows = 200000 }) {
  if (!url || !key) return null;
  const rows = [];
  for (let offset = 0; ; offset += 1000) {
    const res = await fetchImpl(
      `${url.replace(/\/$/, '')}/rest/v1/money_scorecard_signups?select=email,unsubscribed_at&order=created_at,email&limit=1000&offset=${offset}`,
      { headers: { apikey: key, Authorization: `Bearer ${key}` } },
    );
    if (!res.ok) throw new Error(`money_scorecard_signups HTTP ${res.status}`);
    const page = await res.json();
    if (!Array.isArray(page)) throw new Error('money_scorecard_signups: unexpected response');
    rows.push(...page);
    if (page.length < 1000) break;
    if (rows.length >= maxRows) throw new Error(`money_scorecard_signups: over ${maxRows} rows, refusing a partial read`);
  }
  return rows;
}

module.exports = { planMoneyImports, fetchMoneySignups };
