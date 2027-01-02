#!/usr/bin/env node
'use strict';
// venue-write-guard-ok: writes only the report named by --out; never shows.json
/**
 * uk-show-gaps-weekly.js (BRO-10515): the weekly check for shows at ONE theatre outside London, and first stops of
 * tours, that several outlets reviewed and we have no page for (two listed outlets are enough to look, three reviews to add).
 *
 * Runs right after uk-tour-gaps-weekly.js in the `census` job of .github/workflows/audit-census-recall.yml, over the
 * review listings that job has just read (data/audit/outlet-census/london) plus, with --leads, the Mail+ reviews
 * discover-mailplus-reviews.js could not match to a page. With --card it files ONE Linear card for the board worker,
 * each show with the venue, dates and review links an add-show plan needs. Shows the tour finder lists are left to it.
 * Exits 1 when the listings were not refreshed in this run, so a blind week cannot read as "nothing missing".
 *
 * It also reads the Best of Theatre round-ups (lib/uk-roundup-reviews.js): most pantomimes are in only one of the ~16
 * listings, so 36 shows with 5 to 13 reviews each were still missing on 2027-01-02. Off: UK_ROUNDUPS_DISABLED=1.
 *
 * London (BRO-10559): promote-owe-venue-candidates.js adds a London show from the same round-ups each day. What it could
 * not place (a theatre we do not know, a West End house, a tour stop) goes on a second card here.
 *
 * FREE: local files, about 100 plain page reads, and the Linear card.
 */
require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
const fs = require('fs');
const path = require('path');
const { hasHelpFlag } = require('./lib/cli-help');
const { norm } = require('./lib/venue-metro');
const { sameShow, missingShows, townIn } = require('./lib/uk-show-gaps');
const { readRoundups } = require('./lib/uk-roundup-reviews');
const { readLondonRoundups, stageRoundupCandidates } = require('./lib/owe-roundup-staging');
const { missingTours } = require('./lib/uk-tour-gaps');
const { loadListings } = require('./uk-tour-gaps-weekly');
const { fileListCard, isoWeek } = require('./catalog-gap-weekly');

const ROOT = path.join(__dirname, '..');
const DAY = 86400000;
const FRESH_DAYS = 2;
const HUB = 'thereviewshub';
// Two of our listings is enough to look: of 47 such shows on 2027-01-02, a search found a third reviewer for 38.
const MIN_LISTED = 2;
const MIN_FRESH = 8; // of the 14 outlets the workflow refreshes
const CARD_TITLE = 'UK shows outside London that several outlets reviewed and we do not list';
const LONDON_TITLE = 'London shows that have a review round-up and no page';
// A round-up this recent still has daily runs ahead of it.
const LONDON_GRACE_DAYS = 3;
const BLIND_TITLE = 'The weekly check for UK shows at one theatre could not read its listings';
const USAGE = 'Usage: node scripts/uk-show-gaps-weekly.js [--card] [--max-new=12] [--recent-days=60] [--leads=FILE] [--reports-dir=DIR] [--shows=FILE] [--dispositions=FILE] [--now=ISO] [--out=FILE]';

function parseArgs(argv) {
  const o = { card: false, maxNew: 12, recentDays: 60, now: new Date().toISOString(), out: null, leads: null,
    reportsDir: path.join(ROOT, 'data', 'audit', 'outlet-census', 'london'),
    shows: path.join(ROOT, 'data', 'shows.json'),
    dispositions: path.join(ROOT, 'data', 'audit', 'uk-tour-dispositions.json') };
  for (const a of argv) {
    const [k, v] = a.replace(/^--/, '').split(/=(.*)/s);
    if (k === 'card') o.card = true;
    else if (k === 'max-new') o.maxNew = Math.max(1, Number(v) || 12);
    else if (k === 'recent-days') o.recentDays = Number(v) || 60;
    else if (k === 'now') o.now = new Date(v).toISOString();
    else if (!v) throw new Error(`option --${k} needs a value\n${USAGE}`);
    else if (k === 'reports-dir') o.reportsDir = path.resolve(v);
    else if (k === 'shows') o.shows = path.resolve(v);
    else if (k === 'dispositions') o.dispositions = path.resolve(v);
    else if (k === 'leads') o.leads = path.resolve(v);
    else if (k === 'out') o.out = path.resolve(v);
    else throw new Error(`unknown option --${k}\n${USAGE}`);
  }
  return o;
}

const readJson = (f, fallback) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fallback; } };
const keyOf = (g) => `${g.key}|${g.town}`;

/** { ok, problems, week, shows, capped }: shows reviewed in the last recentDays, minus tours and decided ones. */
function buildPlan({ rows, listings, incomplete = [], leads = [] }, shows, { now, recentDays = 60, maxNew = 12, dispositions = {} }) {
  const since = new Date(Date.parse(now) - recentDays * DAY).toISOString().slice(0, 10);
  const fresh = Object.entries(listings || {}).filter(([, d]) => (Date.parse(now) - Date.parse(d || 0)) / DAY <= FRESH_DAYS).map(([o]) => o);
  const problems = [];
  if (!shows.length) problems.push('shows.json unreadable or empty');
  if (!fresh.includes(HUB)) problems.push('The Reviews Hub listing was not refreshed in this run');
  if (incomplete.includes(HUB)) problems.push('The Reviews Hub listing was only partly read');
  if (fresh.length < MIN_FRESH) problems.push(`only ${fresh.length} listings were refreshed in this run, at least ${MIN_FRESH} are needed`);
  if (problems.length) return { ok: false, problems, week: isoWeek(now), shows: [], capped: [] };
  // Reviews start up to two months before the last one, so read a little further back than we report.
  const from = new Date(Date.parse(now) - (recentDays + 60) * DAY).toISOString().slice(0, 10);
  // Left to the tour card only when this theatre is a stop of a tour still on the road: an Aladdin tour is not every Aladdin.
  const tours = missingTours(rows, shows).filter((t) => t.last >= from);
  const onTour = (g) => tours.some((t) => sameShow(t.key, g.key) && t.houses.some((h) => townIn(norm(h)) === g.town));
  const decided = (g) => Object.entries(dispositions).some(([k, d]) => { const [key, town] = k.split('|'); return town === g.town && sameShow(key, g.key) && (!d.decidedAt || g.first <= d.decidedAt); });
  const all = missingShows([...rows, ...leads].filter((r) => r.d >= from), shows, { minOutlets: MIN_LISTED }).filter((g) => g.last >= since && !onTour(g) && !decided(g));
  return { ok: true, problems, week: isoWeek(now), shows: all.slice(0, maxNew), capped: all.slice(maxNew).map(keyOf) };
}

function cardNotes(plan) {
  const lines = [
    `Weekly list (${plan.week}): ${plan.shows.length} show(s) outside London that two or more outlets reviewed and data/shows.json has no page for.`, '',
    'We list about 16 outlets and the Best of Theatre round-ups, so for a show with two, search the web for more reviews first (title, theatre, "review"). A page needs three for a score; with fewer than three after searching, give it a disposition instead.', '',
    'For each: (1) open the links and confirm they review the same production; (2) read the run dates on the theatre\'s own site; (3) add it with an add-show approved-fix plan (data/pending-fixes/bro-10515.json is the model: id `<title>-<house>-regional-<year>`, or `<title>-uk-tour-regional-<year>` with tags `regional`, `uk-tour` and the tour\'s officialUrl when it goes on to other theatres); (4) send the links through ingest-urls.yml, one per outlet, and confirm the page shows a score. "theatre not in our table" means data/uk-regional-venues.json, data/venue-metros.json and scripts/lib/venue-addresses.js need the house first, or the page lands on the wrong shelf. If the page exists already, or this is opera, dance or a one-off, add {"shows": {"<key>": {"decision": "...", "reason": "...", "decidedAt": "YYYY-MM-DD"}}} to data/audit/uk-tour-dispositions.json so it is not listed again.', '',
  ];
  plan.shows.forEach((g, i) => {
    const where = g.entry ? `${g.entry.venue || g.entry.match} (house key ${g.entry.idKey})` : `${g.house || g.town}, theatre not in our table`;
    lines.push(`${i + 1}. ${g.title || g.key} at ${where} (key: ${keyOf(g)}; ${g.outlets.length} outlets; ${g.first} to ${g.last}${g.towns.length > 1 ? `; also reviewed in ${g.towns.filter((t) => t !== g.town).join(', ')}, so perhaps a tour` : ''})`);
    const ru = g.reviews.find((r) => r.roundup);
    if (ru) lines.push(`   round-up: ${ru.roundup}${ru.closes ? ` (runs until ${ru.closes})` : ''}`);
    const seen = new Set();
    for (const r of g.reviews) if (!seen.has(r.o)) { seen.add(r.o); lines.push(`   ${r.d} ${r.o} ${r.u}`); }
  });
  if (plan.capped.length) lines.push('', `Over this week's cap, listed again next week: ${plan.capped.join('; ')}.`);
  lines.push('', 'Closes when every show above is added (PR-EVIDENCE on the add-show land) or has a disposition entry.');
  return lines.join('\n');
}

const londonKey = (r) => `london|${r.url.split('/').filter(Boolean).pop()}`;

/** London round-ups with three or more reviews and still no page: [{ roundup, reason }]. Ones with a disposition are left out. */
function londonLeft(roundups, shows, reviews, { now, dispositions = {} }) {
  const { rows, left } = stageRoundupCandidates(roundups, { shows, reviews });
  const waiting = rows.map((w) => ({ roundup: roundups.find((r) => r.url === w.sourceUrl), reason: 'the daily step has not added it (it reads the last 30 days; what it held is in the newest Promote Off-West End Venue Candidates log)' }));
  return [...left, ...waiting].filter((l) => !dispositions[londonKey(l.roundup)] && Date.parse(now) - Date.parse(l.roundup.date) > LONDON_GRACE_DAYS * DAY);
}

function londonNotes(list, week) {
  return [`Weekly list (${week}): ${list.length} London show(s) with a Best of Theatre round-up of three or more reviews and no page.`, '',
    'For each: read the round-up, check data/shows.json for the show under another title, then either add it (an add-show approved-fix plan, or its theatre in SMALL_HOUSES in scripts/lib/owe-roundup-staging.js so the daily step adds it) and send its links through ingest-urls.yml, or add {"shows": {"<key>": {"decision": "...", "reason": "...", "decidedAt": "YYYY-MM-DD"}}} to data/audit/uk-tour-dispositions.json.', '',
    ...list.map(({ roundup: r, reason }, i) => `${i + 1}. ${r.title} at ${r.house} (key: ${londonKey(r)}; ${r.rows.length} reviews; ${r.date}${r.closes ? `, runs until ${r.closes}` : ''}): ${reason}\n   ${r.url}`),
    '', 'Closes when every show above has a page or a disposition entry.'].join('\n');
}

// One read of each page serves both halves.
const pages = new Map();
const readPage = async (u) => { if (!pages.has(u)) pages.set(u, await require('./lib/scraper').fetchPage(u, { directOnly: true })); return pages.get(u); };

/** London round-ups of the last recentDays, or null when they could not be read. */
async function londonRows(o, fetchPage = readPage) {
  if (process.env.UK_ROUNDUPS_DISABLED === '1') return [];
  try {
    const r = await readLondonRoundups({ fetchPage, since: new Date(Date.parse(o.now) - o.recentDays * DAY).toISOString().slice(0, 10) });
    console.log(`Best of Theatre: ${r.roundups.length} London round-ups read, ${r.failed.length} failed`);
    return !r.roundups.length || r.failed.length > r.roundups.length ? null : r.roundups;
  } catch (e) { console.log(`Best of Theatre (London): ${e.message}`); return null; }
}

/** The round-ups of the last recentDays as finder rows, or null when they could not be read. */
async function roundupRows(o, fetchPage = readPage) {
  if (process.env.UK_ROUNDUPS_DISABLED === '1') return [];
  try {
    const r = await readRoundups({ fetchPage, since: new Date(Date.parse(o.now) - o.recentDays * DAY).toISOString().slice(0, 10) });
    console.log(`Best of Theatre: ${r.roundups.length} round-ups outside London read, ${r.failed.length} failed, ${r.unplaced.length} with no town we know (London, or add it to MORE_TOWNS)`);
    if (r.unplaced.length) console.log(`  no town: ${r.unplaced.join('; ')}`);
    return !r.roundups.length || r.failed.length > r.roundups.length ? null : r.roundups.flatMap((x) => x.rows);
  } catch (e) { console.log(`Best of Theatre: ${e.message}`); return null; }
}

// hygiene-help-flag-ok: the fetch above only runs when main calls roundupRows, after its hasHelpFlag check
async function main(argv, file = fileListCard, readRows = roundupRows, readLondon = londonRows) {
  if (hasHelpFlag(argv)) { console.log(USAGE); return 0; }
  let o;
  try { o = parseArgs(argv); } catch (e) { console.error(e.message); return 2; }
  const j = readJson(o.shows, []);
  const leads = o.leads ? readJson(o.leads, null) : [];
  const roundups = await readRows(o);
  const shows = Array.isArray(j) ? j : j.shows || [];
  const dispositions = (readJson(o.dispositions, {}) || {}).shows || {};
  const plan = buildPlan({ ...loadListings(o.reportsDir), leads: [...(leads || []), ...(roundups || [])] }, shows, { ...o, dispositions });
  const london = await readLondon(o);
  const rv = london && london.length ? readJson(path.join(path.dirname(o.shows), 'reviews.json'), []) : [];
  const left = shows.length ? londonLeft(london || [], shows, Array.isArray(rv) ? rv : rv.reviews || [], { ...o, dispositions }) : [];
  const md = [`### UK shows outside London we do not list (${plan.week})`, `${plan.shows.length} listed, ${plan.capped.length} over the cap.`,
    ...plan.shows.map((g) => `- ${g.title || g.key}, ${g.town}: ${g.outlets.length} outlets (${g.first} to ${g.last})`)];
  if (!plan.ok) md.push('', `HEALTH: ${plan.problems.join('; ')}`);
  if (!leads) md.push('', 'HEALTH: the Mail+ leads were not written, so Daily Mail reviews were not counted');
  if (!roundups) md.push('', 'HEALTH: the Best of Theatre round-ups could not be read, so shows only they name are missing');
  md.push('', `### London shows with a round-up and no page: ${left.length}`, ...left.map((l) => `- ${l.roundup.title}, ${l.roundup.house}: ${l.reason}`));
  if (!london) md.push('', 'HEALTH: the London round-ups could not be read');
  console.log(md.join('\n'));
  if (process.env.GITHUB_STEP_SUMMARY) { try { fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md.join('\n')}\n`); } catch { /* summary is advisory */ } }
  if (o.out) fs.writeFileSync(o.out, `${JSON.stringify(plan, null, 2)}\n`);
  let londonFailed = false;
  if (o.card && left.length) {
    const r = file({ title: LONDON_TITLE, notes: londonNotes(left, isoWeek(o.now)), week: isoWeek(o.now) });
    console.log(`card: ${JSON.stringify(r)}`);
    londonFailed = /failed$/.test(r.action);
    if (londonFailed) console.error(`::error::London show card step failed (${r.action})`);
  }
  if (!plan.ok) {
    // The tour finder, one step earlier, already files a card when The Reviews Hub is the trouble.
    if (o.card && !plan.problems.some((p) => p.startsWith('The Reviews Hub'))) {
      console.log(`card: ${JSON.stringify(file({ title: BLIND_TITLE, notes: `${plan.week}: the check looked at nothing. ${plan.problems.join('; ')}.\n\nThe listing steps just before "UK shows at one theatre" in the latest audit-census-recall.yml run print which outlets failed and why.\n\nCloses when a run of that step prints its section with no HEALTH line.`, week: plan.week }))}`);
    }
    return 1;
  }
  if (o.card && plan.shows.length) {
    const r = file({ title: CARD_TITLE, notes: cardNotes(plan), week: plan.week });
    console.log(`card: ${JSON.stringify(r)}`);
    if (/failed$/.test(r.action)) { console.error(`::error::UK show card step failed (${r.action})`); return 1; }
  }
  return leads && roundups && london && !londonFailed ? 0 : 1;
}

if (require.main === module) main(process.argv.slice(2)).then(require('./lib/exit-flushed').exitFlushed, (e) => { console.error(e.stack || e.message); process.exitCode = 1; });

module.exports = { main, parseArgs, buildPlan, cardNotes, roundupRows, londonLeft, CARD_TITLE, LONDON_TITLE };
