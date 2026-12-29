#!/usr/bin/env node
'use strict';
/**
 * audit-syndicated-critic-pairs.js (BRO-6046): published reviews.json rows where
 * one critic's review of a show ships twice, once at an outlet and once at that
 * outlet's syndication primary (per-critic pair or publishing group, e.g. an
 * Observer column also filed as "guardian"). The rebuild's syndication shield
 * should never let both through; a hit means a primary/secondary relationship
 * the shield does not know about yet, or a shield regression.
 *
 * BRO-6054 widened it to any show where one named critic ships at two outlets:
 * a pair that syndication-pairs.js does not explain must be listed in
 * scripts/config/same-critic-pairs-allowlist.json as two separate reviews,
 * otherwise it is a double count or a wrong outlet attribution.
 *
 * BRO-9183: listing every honest pair by hand never ended. Each import of older reviews brought more critics who really
 * wrote two reviews (22 pairs, then 40, then 46), so the real double counts sat in a card nobody finished. When the
 * review texts are on disk the audit now compares them: two full texts that share almost no six-word runs are two
 * reviews, provided the critic wrote for both outlets that year. A missing or short text proves nothing: that pair is reported.
 *
 * Usage: node scripts/audit-syndicated-critic-pairs.js [--reviews=PATH] [--allowlist=PATH] [--texts=DIR] [--strict]
 *   --strict   exit 1 when any syndicated or unexplained pair exists (exit 3: unreadable input)
 *   --alert    file/refresh one worker card via owner-alert-router; clears it when clean (BRO-7181)
 */
const { hasHelpFlag } = require('./lib/cli-help.js');
const fs = require('fs');
const path = require('path');
const { getSyndicationPrimaries, criticFileSlug } = require('./lib/syndication-pairs');
const { buildAuditAlert, routeAuditDecisions } = require('./lib/audit-alert');

const DEFAULT_ALLOWLIST = path.join(__dirname, 'config', 'same-critic-pairs-allowlist.json');
const BYLINE_PLACEHOLDER = /^(unknown|staff|n\/a|none|anonymous)$/;

/**
 * @param {Array<{showId:string,outletId:string,criticName?:string}>} reviews
 * @returns {Array<{showId:string,criticName:string,secondary:string,primary:string}>}
 */
function groupOutletsByShowCritic(reviews) {
  const outletsByKey = new Map();
  for (const r of reviews || []) {
    // Slug key folds diacritics, case and spacing so name variants of one critic group together.
    const critic = criticFileSlug(r.criticName);
    if (!r.showId || !r.outletId || !critic) continue;
    const key = `${r.showId}\u0000${critic}`;
    if (!outletsByKey.has(key)) outletsByKey.set(key, { showId: r.showId, criticName: r.criticName, outlets: new Set() });
    outletsByKey.get(key).outlets.add(r.outletId);
  }
  return [...outletsByKey.values()];
}

function findSyndicatedCriticPairs(reviews) {
  const pairs = [];
  for (const { showId, criticName, outlets } of groupOutletsByShowCritic(reviews)) {
    if (outlets.size < 2) continue;
    for (const outlet of outlets) {
      for (const primary of getSyndicationPrimaries(criticName, outlet)) {
        if (outlets.has(primary)) pairs.push({ showId, criticName, secondary: outlet, primary });
      }
    }
  }
  return pairs;
}

const pairKey = (showId, critic, a, b) => [showId, criticFileSlug(critic), ...[a, b].sort()].join('\u0000');

/**
 * Same show + same named critic at 2+ outlets, minus outlets that are a
 * syndication secondary of an outlet also present (findSyndicatedCriticPairs
 * reports those). Every remaining outlet pair must be allowlisted.
 * @param {Array<{showId:string,outletId:string,criticName?:string}>} reviews
 * @param {Array<{showId:string,critic:string,outlets:string[]}>} allowlist
 * @param {(pair:{showId:string,criticName:string,outlets:string[]}) => boolean} [areSeparate] true when the stored
 *   texts prove two reviews (see separateByText); such pairs come back as `separate`
 * @returns {{unexplained:Array<{showId:string,criticName:string,outlets:string[]}>, separate:Array<object>, stale:Array<object>}}
 */
function findUnexplainedSameCriticPairs(reviews, allowlist = [], areSeparate = () => false) {
  const allowed = new Map(allowlist.map(e => [pairKey(e.showId, e.critic, e.outlets[0], e.outlets[1]), e]));
  const seen = new Set();
  const unexplained = [];
  const separate = [];
  for (const { showId, criticName, outlets } of groupOutletsByShowCritic(reviews)) {
    if (outlets.size < 2 || BYLINE_PLACEHOLDER.test(String(criticName).toLowerCase().trim())) continue;
    const kept = [...outlets].filter(o => !getSyndicationPrimaries(criticName, o).some(p => outlets.has(p))).sort();
    for (let i = 0; i < kept.length; i++) {
      for (let j = i + 1; j < kept.length; j++) {
        const key = pairKey(showId, criticName, kept[i], kept[j]);
        const pair = { showId, criticName, outlets: [kept[i], kept[j]] };
        if (allowed.has(key)) seen.add(key);
        else (areSeparate(pair) ? separate : unexplained).push(pair);
      }
    }
  }
  const stale = [...allowed].filter(([k]) => !seen.has(k)).map(([, e]) => e);
  return { unexplained, separate, stale };
}

// Measured on the 46 pairs open on 2026-12-29: one article at two outlets shares 48% or more of the shorter text's
// six-word runs (20% when one copy is a garbled Theatre Record scan); two separate reviews share under 15%, bar two
// Mark Shenton pairs (17%, 21%) that stay on the allowlist. A pair in between is reported for someone to read.
const SEPARATE_MAX_SHARED = 0.15;
const SEPARATE_MIN_RUNS = 60;

function sixWordRuns(text) {
  const words = String(text || '').normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ');
  const runs = new Set();
  for (let i = 0; i + 6 <= words.length; i++) runs.add(words.slice(i, i + 6).join(' '));
  return runs;
}

/** True only when both texts are long enough to judge and share almost nothing. */
function areSeparateTexts(a, b) {
  const [small, large] = [sixWordRuns(a), sixWordRuns(b)].sort((x, y) => x.size - y.size);
  if (small.size < SEPARATE_MIN_RUNS) return false;
  let shared = 0;
  for (const run of small) if (large.has(run)) shared++;
  return shared / small.size < SEPARATE_MAX_SHARED;
}

// Two different texts can also mean one byline is wrong: a Peter Marks review filed under David Rooney at the Washington
// Post, or a 2009 Frank Scheck review filed under Rooney at the Hollywood Reporter, which he joined in 2010. So the critic
// must have reviewed at least this many other shows for each outlet in the same year.
const MIN_OTHER_SHOWS_THAT_YEAR = 2;

const reviewYear = (r) => (String(r.publishDate || '').match(/\b(?:19|20)\d\d\b/) || String(r.showId).match(/(?:19|20)\d\d$/) || [null])[0];

/** @returns {(pair:{showId:string,criticName:string,outlets:string[]}) => boolean} */
function wroteForBothThatYear(reviews) {
  const shows = new Map();
  const years = new Map();
  for (const r of reviews || []) {
    const row = `${criticFileSlug(r.criticName)}\u0000${r.outletId}`;
    const key = `${row}\u0000${reviewYear(r)}`;
    if (!shows.has(key)) shows.set(key, new Set());
    shows.get(key).add(r.showId);
    years.set(`${row}\u0000${r.showId}`, reviewYear(r));
  }
  return ({ showId, criticName, outlets }) => outlets.every((outlet) => {
    const row = `${criticFileSlug(criticName)}\u0000${outlet}`;
    const year = years.get(`${row}\u0000${showId}`);
    return !!year && shows.get(`${row}\u0000${year}`).size > MIN_OTHER_SHOWS_THAT_YEAR;
  });
}

/** What main() treats as proof of two reviews: a critic writing for both outlets that year, and two different texts. */
function provedSeparate(reviews, reviewTextsDir) {
  const wroteForBoth = wroteForBothThatYear(reviews);
  const byText = separateByText(reviewTextsDir);
  return (pair) => wroteForBoth(pair) && byText(pair);
}

const HIDDEN_FLAGS = ['duplicateOf', 'wrongProduction', 'wrongShow', 'wrongAttribution', 'isRoundupArticle', 'isNonReview', 'nonReviewFlag', 'nonReviewContent', 'crossOutletDuplicate', 'isSyndicatedDuplicate'];

/** areSeparate for findUnexplainedSameCriticPairs, read from review-texts. Every live file of one outlet must differ from every live file of the other. */
function separateByText(reviewTextsDir) {
  return ({ showId, criticName, outlets }) => {
    const dir = path.join(reviewTextsDir, showId);
    if (!fs.existsSync(dir)) return false;
    const live = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => {
      try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { return null; }
    }).filter((r) => r && criticFileSlug(r.criticName) === criticFileSlug(criticName) && !HIDDEN_FLAGS.some((k) => r[k]));
    const [a, b] = outlets.map((o) => live.filter((r) => r.outletId === o));
    return a.length > 0 && b.length > 0 && a.every((x) => b.every((y) => areSeparateTexts(x.fullText, y.fullText)));
  };
}

const PAIR_ALERT_KEY = 'syndicated-critic-pairs:unexplained';

/**
 * BRO-7181: one worker card for both finding kinds --strict fails on, so a
 * syndicated pair alone can never resolve the card. Pure. Rows carry show id,
 * the published byline and outlet ids only.
 */
function decideSyndicatedPairAlert(pairs, unexplained) {
  const rows = [
    ...(pairs || []).map((p) => `${p.showId}: ${p.criticName} ships as ${p.secondary} and its syndication primary ${p.primary}`),
    ...(unexplained || []).map((u) => `${u.showId}: ${u.criticName} ships as ${u.outlets.join(' and ')}`),
  ];
  return buildAuditAlert({
    conditionKey: PAIR_ALERT_KEY,
    rows,
    title: (n) => `Same-critic outlet pairs: ${n} show/critic pair${n === 1 ? '' : 's'} counted at two outlets`,
    intro: `The daily syndicated critic pair audit found ${rows.length} show/critic pair${rows.length === 1 ? '' : 's'} where one critic's review ships at two outlets that syndication-pairs.js and scripts/config/same-critic-pairs-allowlist.json do not explain. Each is a double count, a wrong attribution, or two real reviews (pairs whose stored texts already prove that are left out).`,
    hint: 'For each row open both review files. Same article at two outlets: keep the primary, mark the other duplicateOf. Wrong byline: fix criticName. Two separate reviews: add the pair to scripts/config/same-critic-pairs-allowlist.json with the evidence (both URLs, different text). Never allowlist without reading both. Done when node scripts/audit-syndicated-critic-pairs.js --strict exits 0.',
    resolveReason: 'no unexplained same-critic outlet pairs',
  });
}

async function main(argv) {
  if (hasHelpFlag(argv)) {
    console.log('Usage:\n  node scripts/audit-syndicated-critic-pairs.js [--reviews=PATH] [--allowlist=PATH] [--texts=DIR] [--strict] [--alert]\n  --alert      file/refresh a worker card via owner-alert-router (BRO-7181)\n  --strict     exit 1 when a show ships one critic at an outlet and its syndication primary,\n               or at two outlets the allowlist does not name as separate reviews\n  --help, -h   print this usage and exit');
    return 0;
  }
  const reviewsArg = argv.find(a => a.startsWith('--reviews='));
  const file = reviewsArg ? reviewsArg.split('=')[1] : path.join(__dirname, '..', 'data', 'reviews.json');
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  const reviews = Array.isArray(doc) ? doc : doc.reviews;
  const pairs = findSyndicatedCriticPairs(reviews);
  console.log(`[syndicated-critic-pairs] ${pairs.length} show+critic pair(s) shipped at both a secondary outlet and its primary`);
  for (const p of pairs) {
    console.log(`::warning::${p.showId}: ${p.criticName} ships as ${p.secondary} and ${p.primary}`);
  }
  const textsArg = argv.find(a => a.startsWith('--texts='));
  const textsDir = textsArg ? textsArg.split('=')[1] : path.join(__dirname, '..', 'data', 'review-texts');
  if (!fs.existsSync(textsDir)) console.log('::warning::review-texts is missing, so no pair can be proved separate by its text');
  const allowArg = argv.find(a => a.startsWith('--allowlist='));
  const allowlist = JSON.parse(fs.readFileSync(allowArg ? allowArg.split('=')[1] : DEFAULT_ALLOWLIST, 'utf8')).pairs;
  const { unexplained, separate, stale } = findUnexplainedSameCriticPairs(reviews, allowlist, provedSeparate(reviews, textsDir));
  console.log(`[syndicated-critic-pairs] ${separate.length} same-critic outlet pair(s) proved separate by their texts${separate.map((p) => `\n  ${p.showId}: ${p.criticName}, ${p.outlets.join(' and ')}`).join('')}`);
  console.log(`[syndicated-critic-pairs] ${unexplained.length} same-critic outlet pair(s) not explained by syndication or the allowlist`);
  for (const u of unexplained) {
    console.log(`::warning::${u.showId}: ${u.criticName} ships as ${u.outlets.join(' and ')} (double count, wrong attribution, or allowlist it)`);
  }
  if (stale.length) console.log(`[syndicated-critic-pairs] info: ${stale.length} allowlist entr${stale.length === 1 ? 'y no longer matches' : 'ies no longer match'}: ${stale.map(e => `${e.showId}/${e.critic}`).join(', ')}`);
  // An empty corpus (failed rebuild) or a fixture override is not a clean scan: never resolve the card on it.
  if (argv.includes('--alert') && (reviewsArg || !Array.isArray(reviews) || !reviews.length)) {
    console.log('[syndicated-critic-pairs] --alert skipped: fixture input or empty reviews.json');
  } else if (argv.includes('--alert')) await routeAuditDecisions(decideSyndicatedPairAlert(pairs, unexplained), 'audit-syndicated-critic-pairs');
  return (pairs.length || unexplained.length) && argv.includes('--strict') ? 1 : 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (err) => {
    console.error(`audit-syndicated-critic-pairs: ${err.stack || err.message}`);
    process.exitCode = 3;
  });
}

module.exports = { areSeparateTexts, separateByText, provedSeparate, findSyndicatedCriticPairs, findUnexplainedSameCriticPairs, decideSyndicatedPairAlert, PAIR_ALERT_KEY };
