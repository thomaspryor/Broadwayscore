#!/usr/bin/env node
'use strict';
// venue-write-guard-ok: writes only the report named by --out; never shows.json
/**
 * uk-tour-gaps-weekly.js (BRO-10023): the weekly check for UK tours we do not list.
 *
 * Runs in the `census` job of .github/workflows/audit-census-recall.yml after a short London census
 * (outlet-census.js --market=london --since=<two years ago>: a tour must be seen from its start). It reads those review listings, finds titles
 * playing three or more houses outside London (scripts/lib/uk-tour-gaps.js), drops the ones the catalogue
 * already carries or a person or worker already decided, and with --card files ONE Linear card for the board
 * worker, who adds each tour and its reviews. Exits 1 when The Reviews Hub's listing was not refreshed in this
 * run (a failed fetch leaves the committed file from months ago in place, which would read as "nothing new").
 *
 * FREE: reads local files. The one outbound call is the Linear card.
 *
 * Usage:
 *   node scripts/uk-tour-gaps-weekly.js [--card] [--max-new=8] [--reports-dir=DIR] [--shows=FILE] [--reviews=FILE]
 *        [--now=ISO] [--recent-days=150] [--dispositions=FILE] [--out=FILE]
 */
require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
const fs = require('fs');
const path = require('path');
const { hasHelpFlag } = require('./lib/cli-help');
const { missingTours, tourReviewsOnLondonPages } = require('./lib/uk-tour-gaps');
const { fileListCard, isoWeek } = require('./catalog-gap-weekly');

const ROOT = path.join(__dirname, '..');
const DAY = 86400000;
const FRESH_DAYS = 2;
const HUB = 'thereviewshub';
const CARD_TITLE = 'UK tours reviewed on the road that we do not list';
const BLIND_TITLE = 'The weekly UK tour finder could not read its listings';
const USAGE = 'Usage: node scripts/uk-tour-gaps-weekly.js [--card] [--max-new=8] [--reports-dir=DIR] [--shows=FILE] [--reviews=FILE] [--now=ISO] [--recent-days=150] [--dispositions=FILE] [--out=FILE]';

function parseArgs(argv) {
  const o = { card: false, maxNew: 8, recentDays: 150, now: new Date().toISOString(), out: null,
    reportsDir: path.join(ROOT, 'data', 'audit', 'outlet-census', 'london'),
    shows: path.join(ROOT, 'data', 'shows.json'),
    reviews: path.join(ROOT, 'data', 'reviews.json'),
    dispositions: path.join(ROOT, 'data', 'audit', 'uk-tour-dispositions.json') };
  for (const a of argv) {
    const [k, v] = a.replace(/^--/, '').split(/=(.*)/s);
    if (k === 'card') o.card = true;
    else if (k === 'max-new') o.maxNew = Math.max(1, Number(v) || 8);
    else if (k === 'recent-days') o.recentDays = Number(v) || 150;
    else if (k === 'reports-dir') o.reportsDir = path.resolve(v);
    else if (k === 'shows') o.shows = path.resolve(v);
    else if (k === 'reviews') o.reviews = path.resolve(v);
    else if (k === 'dispositions') o.dispositions = path.resolve(v);
    else if (k === 'out') o.out = path.resolve(v);
    else if (k === 'now') o.now = new Date(v).toISOString();
    else throw new Error(`unknown option --${k}\n${USAGE}`);
  }
  return o;
}

// The outlets its own workflow step refreshes. The step before it refreshes seven more (BRO-10515), which must not stand in for these.
const OWN_LISTINGS = ['west-end-best-friend', 'all-that-dazzles-uk', 'theatre-weekly', 'britishtheatrecom', 'whatsonstage', 'thestage', 'thereviewshub'];
const MIN_FRESH = 5;
const MASS_EDIT = 60; // more items than this last edited on one day is a site-wide re-save (busiest real day: 48, The Stage)

const readJson = (f, fallback) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fallback; } };

/** The London census manifests: { rows, listings }, rows shaped for uk-tour-gaps.js, listings = outlet -> generatedAt. */
function loadListings(dir) {
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.manifest.json')); } catch { /* none */ }
  const rows = [];
  const listings = {};
  const incomplete = [];
  for (const f of files) {
    const m = readJson(path.join(dir, f), null);
    if (!m || !m.outletId) continue;
    listings[m.outletId] = m.generatedAt || null;
    if (m.incomplete) incomplete.push(m.outletId);
    // A soft date is the sitemap's last edit. Four of our seven listings have no other date (without them Hamilton
    // has too few outlets), and it is normally the day of the review; a day with a mass re-save is not, so skip it.
    const items = (m.items || []).filter((i) => i.url && i.publishDate);
    const softOn = {};
    for (const i of items) if (i.dateSoft) { const d = String(i.publishDate).slice(0, 10); softOn[d] = (softOn[d] || 0) + 1; }
    for (const i of items) {
      const d = String(i.publishDate).slice(0, 10);
      if (i.dateSoft && softOn[d] > MASS_EDIT) continue;
      rows.push({ o: m.outletId, d, h: i.headline, u: i.url });
    }
  }
  return { rows, listings, incomplete };
}

/** { ok, problems, tours, capped }: tours still being reviewed in the last recentDays, minus decided ones. */
function buildPlan({ rows, listings, incomplete = [] }, shows, { now, recentDays = 150, maxNew = 8, dispositions = {}, reviewDispositions = {}, reviews = null }) {
  const since = new Date(Date.parse(now) - recentDays * DAY).toISOString().slice(0, 10);
  const problems = [];
  if (!shows.length) problems.push('shows.json unreadable or empty');
  // The Reviews Hub is the only listing that names every house, so without it the check sees nothing.
  const age = (Date.parse(now) - Date.parse((listings || {})[HUB] || 0)) / DAY;
  if (!(age <= FRESH_DAYS)) problems.push('The Reviews Hub listing was not refreshed in this run');
  // Half a listing lacks a tour's early stops, so a tour can fall under the thresholds and read as "nothing missing".
  if (incomplete.includes(HUB)) problems.push('The Reviews Hub listing was only partly read');
  if (!rows.some((r) => r.o === HUB && r.d >= since)) problems.push('no recent rows from The Reviews Hub');
  // A tour needs three outlets, so too few refreshed listings would read as "nothing missing".
  const fresh = Object.entries(listings || {}).filter(([o, d]) => OWN_LISTINGS.includes(o) && (Date.parse(now) - Date.parse(d || 0)) / DAY <= FRESH_DAYS).length;
  if (fresh < MIN_FRESH) problems.push(`only ${fresh} listings were refreshed in this run, at least ${MIN_FRESH} are needed`);
  // A decision covers the tour it was made about, not a later one of the same title.
  const decided = (t) => { const d = dispositions[t.key]; return !!d && (!d.decidedAt || t.first <= d.decidedAt); };
  const all = problems.length ? [] : missingTours(rows, shows, { reviews: reviews || [] }).filter((t) => t.last >= since && !decided(t));
  return { ok: problems.length === 0, problems, week: isoWeek(now), tours: all.slice(0, maxNew), capped: all.slice(maxNew).map((t) => t.title),
    // Its own health: an unreadable reviews.json must not hide a missing tour.
    reviewsUnread: !!reviews && !reviews.length,
    misfiled: problems.length ? [] : tourReviewsOnLondonPages(reviews || [], shows, rows).filter((m) => !reviewDispositions[m.url]) };
}

const misfiledNotes = (list) => (!list.length ? [] : ['',
  `${list.length} review(s) of a tour stop look to be counted on the London page of the same title. Open each and confirm it was seen on the tour, then move the file with a review-file-op plan (data/pending-fixes/bro-10023-tour-moves.json is the model; ingest-urls.yml refuses a URL another page holds). One that belongs to London goes in data/audit/uk-tour-dispositions.json as {"reviews": {"<url>": {"decision": "london", "reason": "...", "decidedAt": "YYYY-MM-DD"}}}:`,
  ...list.map((m) => `   ${m.date} ${m.url} (${m.from} -> ${m.to})`)]);

function cardNotes(plan) {
  const lines = [
    `Weekly list (${plan.week}): ${plan.tours.length} show(s) being reviewed at several theatres outside London that data/shows.json has no page for. One page per tour, as with Hamilton (data/pending-fixes/bro-10023.json is the model).`,
    '',
    'For each title: (1) confirm it is one touring production and get its first venue, first performance and final date from two sources; (2) add it with an add-show approved-fix plan: id `<title>-uk-tour-regional-<year>`, category and market `regional`, tags `regional`, `uk-tour`, venue `<Theatre>, <Town> (UK Tour)` (or `(UK and Ireland Tour)`), officialUrl the tour\'s own https site (a running tour without one is refused: its page would have no ticket button), so the site files it under Beyond London; (3) send the review links below through ingest-urls.yml, one per outlet, and confirm the page shows a score. If an existing page already is this production, or it is not a tour, add {"titles": {"<key>": {"decision": "...", "reason": "...", "decidedAt": "YYYY-MM-DD"}}} to data/audit/uk-tour-dispositions.json so it is not listed again.',
    '',
  ];
  plan.tours.forEach((t, i) => {
    lines.push(`${i + 1}. ${t.title} (key: ${t.key}; ${t.outlets.length} outlets; ${t.first} to ${t.last}; seen at ${t.houses.slice(0, 5).join('; ')})`);
    if (t.stops.length) lines.push(`   same title already listed: ${t.stops.join(', ')}. If it is a stop on this tour, keep both pages, and move the reviews of other stops off it instead of sending them through ingest-urls.yml`);
    if (t.short) lines.push(`   only ${t.outlets.length} of the outlets we list reviewed it on the road, and a score needs three. Before leaving it out, search the web for more reviews of the tour stops: regional sites and blogs count (Heathers had six more)`);
    const seen = new Set();
    for (const r of t.reviews) if (!seen.has(r.o)) { seen.add(r.o); lines.push(`   ${r.d} ${r.u}`); }
  });
  if (plan.capped.length) lines.push('', `Over this week's cap, listed again next week: ${plan.capped.join('; ')}.`);
  lines.push(...misfiledNotes(plan.misfiled || []));
  lines.push('', 'Closes when every title above is added (PR-EVIDENCE on the add-show land) or has a disposition entry, and every review listed for a move is on its tour page or has a disposition entry.');
  return lines.join('\n');
}

/** A blind week lists nothing, which looks like "no tours missing", so it gets a card of its own. */
const blindNotes = (plan) => [
  `${plan.week}: the finder checked nothing. ${plan.problems.join('; ')}.`, '',
  'New UK tours are not being noticed until this is fixed. The "UK tours we have no page for" step of the latest audit-census-recall.yml run prints which listing failed and why. The Reviews Hub is read through the paid page reader when it refuses the runner (owner approved, weekly, BRO-10023), so check that reader\'s keys, budget and credits first. Any other refusing site: do not route around it, that is the owner\'s decision.', '',
  'Closes when a run of that step prints a "UK tours we do not list" section with no HEALTH line.',
].join('\n');

function main(argv, file = fileListCard) {
  if (hasHelpFlag(argv)) { console.log(USAGE); return 0; }
  let o;
  try { o = parseArgs(argv); } catch (e) { console.error(e.message); return 2; }
  const j = readJson(o.shows, []);
  const rv = readJson(o.reviews, []);
  const decisions = readJson(o.dispositions, {}) || {};
  const plan = buildPlan(loadListings(o.reportsDir), Array.isArray(j) ? j : j.shows || [], { ...o, reviews: Array.isArray(rv) ? rv : rv.reviews || [], dispositions: decisions.titles || {}, reviewDispositions: decisions.reviews || {} });
  const md = [`### UK tours we do not list (${plan.week})`, `${plan.tours.length} listed, ${plan.capped.length} over the cap.`,
    ...plan.tours.map((t) => `- ${t.title}: ${t.outlets.length} outlets, ${t.houses.length} theatres (${t.first} to ${t.last})`),
    ...plan.misfiled.map((m) => `- move: ${m.date} ${m.url} (${m.from} -> ${m.to})`)];
  if (!plan.ok) md.push('', `HEALTH: ${plan.problems.join('; ')}`);
  if (plan.reviewsUnread) md.push('', 'HEALTH: reviews.json unreadable or empty, so misfiled tour reviews were not checked');
  console.log(md.join('\n'));
  if (process.env.GITHUB_STEP_SUMMARY) { try { fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md.join('\n')}\n`); } catch { /* summary is advisory */ } }
  if (o.out) fs.writeFileSync(o.out, `${JSON.stringify(plan, null, 2)}\n`);
  if (!plan.ok) {
    if (o.card) console.log(`card: ${JSON.stringify(file({ title: BLIND_TITLE, notes: blindNotes(plan), week: plan.week }))}`);
    return 1;
  }
  if (o.card && (plan.tours.length || plan.misfiled.length)) {
    const r = file({ title: CARD_TITLE, notes: cardNotes(plan), week: plan.week });
    console.log(`card: ${JSON.stringify(r)}`);
    if (/failed$/.test(r.action)) { console.error(`::error::UK tour card step failed (${r.action})`); return 1; }
  }
  return plan.reviewsUnread ? 1 : 0;
}

if (require.main === module) require('./lib/exit-flushed').exitFlushed(main(process.argv.slice(2)));

module.exports = { main, parseArgs, loadListings, buildPlan, cardNotes, CARD_TITLE };
