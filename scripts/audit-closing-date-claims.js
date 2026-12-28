#!/usr/bin/env node
/**
 * Closing-date blind-spot audit (BRO-9171 item d). Advisory: exits 0 unless --strict.
 *
 * Why audit-closing-dates.yml missed Operation Mincemeat's 13th extension (Jul 4 2027 -> Jan 16 2028, announced
 * Dec 7 2026): it reads the broadway.com schedule, which only lists ~5 months of performances, so an extension of a
 * date already past that window can never show up there; and the show sat in ambiguousAllowlist with
 * verifiedStored == stored, which the audit treats as a MATCH with no expiry. Nothing else compared the press to
 * shows.json. This audit closes both holes:
 *   1. unappliedExtensions: a sourced closingDate fact from the money pipeline (pending moneyClaims or the hourly
 *      money-news ledger) later than shows.json's closingDate for that show.
 *      BRO-10083: also a date in a held article (data/review-texts, rejected as "not a review") whose URL says the
 *      run was extended (scripts/lib/held-extension-claims.js). No other audit compares Off-West-End dates.
 *   2. staleAllowlist: ambiguousAllowlist entries verified more than STALE_DAYS ago whose stored date is still in
 *      the future, so a person re-checks them against the press.
 *
 *   node scripts/audit-closing-date-claims.js [--strict] [--stale-days=90] [--alert]
 *     --alert: one worker card for the held-article dates (scripts/lib/audit-alert.js), closed when none are left
 */
const fs = require('fs');
const path = require('path');
const { MAIN_REPO_ROOT } = require('./lib/repo-root');
const { exitFlushed } = require('./lib/exit-flushed');
const { heldExtensionClaim } = require('./lib/held-extension-claims');
const { fold } = require('./lib/closing-story-text');

const STALE_DAYS = 90;
const ISO = /^\d{4}-\d{2}-\d{2}$/;

/** Map show id/slug -> show, so pending/ledger slugs (no year suffix) and ids both resolve. */
function indexShows(shows) {
  const by = new Map();
  for (const s of shows || []) {
    if (!s || !s.id) continue;
    by.set(s.id, s);
    if (s.slug && !by.has(s.slug)) by.set(s.slug, s);
  }
  return by;
}

/** Sourced closingDate facts later than the stored closingDate of an open/previews show. */
function unappliedExtensions(shows, pending, ledger, todayStr) {
  const idx = indexShows(shows);
  const claims = [];
  for (const [slug, row] of Object.entries((pending && pending.shows) || {})) {
    for (const c of (row && row.moneyClaims) || []) {
      if (c && c.field === 'closingDate' && (c.kind || 'fact') === 'fact') claims.push({ slug, value: c.value, source: c.sourceUrl || row.sourceUrl || null, from: 'pending' });
    }
  }
  for (const e of (ledger && ledger.entries) || []) {
    if (e && e.fields && e.fields.closingDate) claims.push({ slug: e.slug, value: e.fields.closingDate, source: e.url || null, from: 'ledger' });
  }
  const out = new Map();
  for (const c of claims) {
    const show = idx.get(c.slug);
    if (!show || !ISO.test(String(c.value)) || show.status === 'closed') continue;
    const stored = show.closingDate || null;
    if (!stored || c.value <= stored || c.value <= todayStr) continue;
    const key = `${show.id}|${c.value}`;
    if (!out.has(key)) out.set(key, { id: show.id, stored, claimed: c.value, source: c.source, from: c.from });
  }
  return [...out.values()];
}

const CLOSED_LOOKBACK_DAYS = 120; // well past any real extension's length; keeps the scan off the back catalogue
const daysSince = (d, todayStr) => (Date.parse(todayStr) - Date.parse(d)) / 86400000;

/** Stored date re-checked by hand (either closing-date config) on or after the day the article came out. */
function settledByHand(claim, configs) {
  return configs.some(c => {
    const e = c && c.ambiguousAllowlist && c.ambiguousAllowlist.entries && c.ambiguousAllowlist.entries[claim.id];
    return !!e && e.verifiedStored === claim.stored && ISO.test(String(e.verifiedAt)) && e.verifiedAt >= claim.publishedAt;
  });
}

/** The site already has that end date on another row of the title: a return or transfer (Degenerates, Dec-Jan 2026). */
const onAnotherRow = (show, claim, shows) => shows.some(s => s && s.id !== show.id && s.closingDate === claim.claimed && fold(s.title) === fold(show.title));

/**
 * @param {object[]} shows
 * @param {(id: string) => object[]|null} readFiles the show's review-texts files, null when it has none
 * @param {object[]} configs parsed closing-date audit configs
 * @returns {{claims: object[], scanned: number}} scanned = dated shows, running or just closed, that had files
 */
function heldExtensions(shows, readFiles, configs, todayStr) {
  const claims = [];
  let scanned = 0;
  for (const show of shows || []) {
    if (!show || !show.closingDate || (show.status === 'closed' && daysSince(show.closingDate, todayStr) > CLOSED_LOOKBACK_DAYS)) continue;
    const files = readFiles(show.id);
    if (!files || !files.length) continue;
    scanned++;
    const claim = heldExtensionClaim(show, files, { todayStr });
    if (claim && !settledByHand(claim, configs) && !onAnotherRow(show, claim, shows)) claims.push(claim);
  }
  return { claims, scanned };
}

/** ambiguousAllowlist entries verified more than staleDays ago that still suppress a future closing date. */
function staleAllowlist(config, shows, todayStr, staleDays = STALE_DAYS) {
  const idx = indexShows(shows);
  const entries = (config && config.ambiguousAllowlist && config.ambiguousAllowlist.entries) || {};
  const today = Date.parse(todayStr);
  const out = [];
  for (const [id, e] of Object.entries(entries)) {
    if (!e || id.startsWith('_')) continue;
    const show = idx.get(id);
    if (!show || show.status === 'closed' || !show.closingDate || show.closingDate <= todayStr) continue;
    if (String(e.verifiedStored || '') !== show.closingDate) continue; // the audit already bypasses a diverged entry
    const at = Date.parse(e.verifiedAt || '');
    const age = Number.isFinite(at) ? Math.floor((today - at) / 86400000) : Infinity;
    if (age > staleDays) out.push({ id, stored: show.closingDate, verifiedAt: e.verifiedAt || null, ageDays: Number.isFinite(age) ? age : null });
  }
  return out;
}

// A missing or unparseable input is reported, never read as "no blind spots" (BRO-9171 review).
const problems = [];
// money-news-ledger.json is only written once the RSS poll has logged a story, so it may not exist yet.
const readJson = (p, d, { optional = false } = {}) => {
  let raw;
  try { raw = fs.readFileSync(p, 'utf8'); } catch (e) { if (optional && e.code === 'ENOENT') return d; problems.push(`${path.basename(p)} ${e.code === 'ENOENT' ? 'missing' : 'unreadable'}`); return d; }
  try { return JSON.parse(raw); } catch { problems.push(`${path.basename(p)} is not valid JSON`); return d; }
};
function dataFile(f) {
  const local = path.join(__dirname, '..', 'data', f);
  return fs.existsSync(local) ? local : path.join(MAIN_REPO_ROOT, 'data', f);
}

/** Reader for one show's files, or null when this machine or job has no review-texts. Files it cannot read go to `gaps`. */
function reviewTextsReader(gaps) {
  const dir = [path.join(__dirname, '..', 'data', 'review-texts'), path.join(MAIN_REPO_ROOT, 'data', 'review-texts')].find(d => fs.existsSync(d) && fs.readdirSync(d).length);
  if (!dir) return null;
  return id => {
    let names;
    try { names = fs.readdirSync(path.join(dir, id)); } catch (e) { if (e.code !== 'ENOENT') gaps.push(`${id} unreadable`); return null; }
    return names.filter(n => n.endsWith('.json')).map(n => {
      try { return JSON.parse(fs.readFileSync(path.join(dir, id, n), 'utf8')); } catch { gaps.push(`${id}/${n} unreadable`); return null; }
    }).filter(Boolean);
  };
}

const HELD_ALERT_KEY = 'closing-date-held-extension';

async function alertHeld(claims) {
  const { buildAuditAlert, routeAuditDecisions } = require('./lib/audit-alert');
  await routeAuditDecisions(buildAuditAlert({
    conditionKey: HELD_ALERT_KEY,
    rows: claims.map(c => `${c.id}: site says ${c.stored}, article of ${c.publishedAt} says ${c.claimed} ${c.source}`),
    title: n => `${n} show(s) extended in an article we hold, old closing date still on the site`,
    intro: 'An article in data/review-texts announces a later end date than shows.json has.',
    hint: 'Check each date against the theatre or a second outlet. Right: set closingDate, closingDateSource and closingDateUpdatedAt in shows.json (private core-data repo). Wrong: add the show to ambiguousAllowlist in data/we-closing-date-audit-config.json (London) or data/closing-date-audit-config.json with verifiedStored (the stored date), verifiedAt (today) and source (what you checked, with its URL). Done when `node scripts/audit-closing-date-claims.js` prints no "held claim" line.',
    resolveReason: `${HELD_ALERT_KEY}: no held article gives a later end date, still ahead, than shows.json has`,
  }), 'audit-closing-date-claims');
}

async function main(argv = process.argv.slice(2)) {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log('Usage: node scripts/audit-closing-date-claims.js [--strict] [--stale-days=90] [--alert]');
    return 0;
  }
  const staleArg = argv.find(a => a.startsWith('--stale-days='));
  const staleDays = staleArg ? Number(staleArg.split('=')[1]) : STALE_DAYS;
  if (!Number.isFinite(staleDays) || staleDays < 0) { console.error(`bad --stale-days: ${staleArg}`); return 2; }
  problems.length = 0;
  const showsRaw = readJson(dataFile('shows.json'), null);
  if (!showsRaw) { console.error('shows.json not found (run scripts/setup-local-data.sh)'); return 2; }
  const shows = showsRaw.shows || showsRaw;
  const today = new Date().toISOString().slice(0, 10);
  const ext = unappliedExtensions(shows, readJson(dataFile('commercial-pending-review.json'), {}), readJson(dataFile('money-news-ledger.json'), {}, { optional: true }), today);
  const config = readJson(dataFile('closing-date-audit-config.json'), {});
  const gaps = [];
  const readFiles = reviewTextsReader(gaps);
  const held = readFiles ? heldExtensions(shows, readFiles, [config, readJson(dataFile('we-closing-date-audit-config.json'), {})], today) : null;
  if (held) ext.push(...held.claims);
  const inputsMissing = problems.length > 0;
  if (held && !held.scanned) gaps.push('no files for any running show');
  if (gaps.length) problems.push(`review-texts: ${gaps.slice(0, 5).join(', ')}${gaps.length > 5 ? ` and ${gaps.length - 5} more` : ''}`);
  const stale = staleAllowlist(config, shows, today, staleDays);
  console.log(`closing-date blind spots: ${ext.length} sourced later closing date(s) not on the site, ${stale.length} allowlisted date(s) unverified for ${staleDays}+ days`);
  console.log(held ? `held articles: scanned for ${held.scanned} show(s), ${held.claims.length} later date(s)` : 'held articles: not scanned (no data/review-texts here)');
  for (const e of ext) console.log(`EXTENSION ${e.id}: stored ${e.stored}, ${e.from} claim ${e.claimed} ${e.source || ''}`);
  for (const s of stale) console.log(`REVERIFY ${s.id}: stored ${s.stored} last verified ${s.verifiedAt || 'never'} (${s.ageDays == null ? '?' : s.ageDays}d)`);
  if (argv.includes('--alert')) {
    // No decision on missing input. An unreadable article must not close a card, but what was found still counts.
    if (!held || inputsMissing || (gaps.length && !held.claims.length)) console.log('alert: held articles or an input missing, no decision');
    else await alertHeld(held.claims);
  }
  if (problems.length) { console.log(`INCOMPLETE: ${problems.join('; ')}. The counts above leave those inputs out.`); if (argv.includes('--strict')) return 2; }
  return argv.includes('--strict') && (ext.length || stale.length) ? 1 : 0;
}

module.exports = { main, unappliedExtensions, heldExtensions, staleAllowlist, STALE_DAYS };
if (require.main === module) main().then(exitFlushed, e => { console.error(e); return exitFlushed(1); });
