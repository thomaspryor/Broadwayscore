#!/usr/bin/env node
/**
 * audit-critic-splits.js (BRO-6928)
 *
 * Finds critic pages in data/reviews.json that are probably the same person
 * under two bylines (typo, transposed letters, nickname, extra words) using
 * scripts/lib/critic-variant-match.js.
 *
 *   node scripts/audit-critic-splits.js            # report
 *   node scripts/audit-critic-splits.js --json     # machine-readable
 *   node scripts/audit-critic-splits.js --strict   # exit 1 on a new merge pair, or on a
 *                                                  # pile-up of unvoted review pairs
 *   node scripts/audit-critic-splits.js --update-baseline
 *
 * Pairs a human confirmed are different people live in
 * data/audit/critic-distinct-people.json ({ "pairs": ["slug-a|slug-b", ...] },
 * sorted slugs). Pairs still waiting on a merge decision live in
 * data/audit/critic-splits-baseline.json so only NEW splits fail the gate.
 * Merges themselves go to data/auto-critic-aliases.json (scripts/detect-critic-typos.js
 * --from-reviews writes them), which review-normalization already applies at load.
 */
const fs = require('fs');
const path = require('path');
const { hasHelpFlag } = require('./lib/cli-help');
const { criticProfileKey } = require('./lib/url-slug');
const { classifyVariantPair, foldTokens, hasApostrophe } = require('./lib/critic-variant-match');
const { newSplitPairs, triageSplitPairs } = require('./lib/critic-split-resolution');

const ROOT = path.join(__dirname, '..');
const REVIEWS = path.join(ROOT, 'data', 'reviews.json');
const DISTINCT = path.join(ROOT, 'data', 'audit', 'critic-distinct-people.json');
const { computeStaleBaselineKeys, runStaleModes } = require('./lib/stale-baseline');
const BASELINE = path.join(ROOT, 'data', 'audit', 'critic-splits-baseline.json');
const MIN_REVIEWS_FOR_STALE = 1000;
const VOTES = path.join(ROOT, 'data', 'audit', 'critic-split-votes.json'); // written by settle-critic-splits.js

function readJson(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; }
}

/** Collapse reviews into critic pages the way src/lib/data-reviews.ts does. */
function buildPages(reviews) {
  const pages = new Map();
  for (const r of reviews) {
    if (r.inheritedFromShowId || !r.criticName) continue;
    const slug = criticProfileKey(r.criticName);
    if (!slug) continue;
    let p = pages.get(slug);
    if (!p) { p = { slug, name: r.criticName, count: 0, outlets: new Set(), spell: new Map() }; pages.set(slug, p); }
    p.count++;
    p.outlets.add(r.outlet);
    p.spell.set(r.criticName, (p.spell.get(r.criticName) || 0) + 1);
  }
  for (const p of pages.values()) {
    p.name = [...p.spell.entries()].sort((x, y) => y[1] - x[1] || y[0].length - x[0].length)[0][0];
  }
  return pages;
}

/**
 * BRO-8217: a joint credit ("A, B", "A and B", "A & B") is its own page by design, never
 * a typo of either author. Three cards (BRO-7222/7855/8143) each hand-recorded one such
 * pair after the live gate failed; recognise the shape up front instead.
 */
function jointParts(name) {
  const parts = rawJointParts(name);
  return parts.length >= 2 && parts.every(s => foldTokens(s).length >= 2) ? parts.map(s => foldTokens(s).join(' ')) : null;
}
/**
 * True when `joint` is a joint byline of known critics: every part is itself a critic page
 * (`known` = folded names of all pages) and one of them is `other`. Garbled tails such as
 * "Rick Mauch and Photo by ..." or "Leslie Katz, Bay City News" have an unknown part and
 * stay reported.
 */
function isJointOf(joint, other, known, outletSlugs = new Set()) {
  const names = new Set([...other.spell.keys()].map(n => foldTokens(n).join(' ')));
  return [...joint.spell.keys()].some(n => {
    const parts = jointParts(n);
    if (!parts) return false;
    if (parts.every(x => known.has(x)) && parts.some(x => names.has(x))) return true;
    // BRO-8217 v2 (the gate still went red on joint credits, BRO-7855/9034): a combined
    // credit whose people are a strict subset of this one ("Jane Edwardes, Thomas W
    // Hodgkinson" vs "David Dougill, Jane Edwardes, Thomas W Hodgkinson") is another
    // combined credit, never a typo of it.
    const namesOnly = rawJointParts(n).every(raw => isPersonShaped(raw) && !outletSlugs.has(criticProfileKey(raw)));
    for (const o of other.spell.keys()) {
      const op = jointParts(o);
      if (namesOnly && op && op.length < parts.length && op.every(x => parts.includes(x))) return true;
    }
    // "Susie Rosenbluth and Sue Weston" vs "Sue Weston": a co-author need not have a page
    // of their own. Every part must read as a person's name and not be an outlet ("Rick
    // Mauch and Photo by ..." stays reported). A comma also carries "Name, Outlet" tails
    // ("Leslie Katz, Bay City News"), so a comma credit needs 3+ names.
    if (!parts.some(x => names.has(x))) return false;
    if (/,/.test(n) && parts.length < 3) return false;
    return namesOnly;
  });
}

const JOINT_SEP = /\s*(?:,|&|\/|\band\b|\+)\s*/i;
function rawJointParts(name) {
  return String(name).split(JOINT_SEP).map(s => s.trim()).filter(Boolean);
}
// Words that mark a byline fragment, not a person ("Photo by", "and Friends", "News").
const NOT_A_NAME = /^(?:by|photo|photos|photography|with|the|of|staff|team|friends|review|reviews|reviewed|written|news|desk|editor|editors|uk|london|nyc)$/i;
/** 2-4 capitalised tokens ("Jesse David Fox", "Mary-Jane O'Neil", "G. Bruce Smith"). */
function isPersonShaped(raw) {
  const toks = String(raw).trim().split(/\s+/);
  return toks.length >= 2 && toks.length <= 4
    && toks.every(t => /^\p{Lu}[\p{L}'\u2019.-]*$/u.test(t) && !NOT_A_NAME.test(t.replace(/\.$/, '')));
}

/** All candidate pairs, bucketed so this stays near-linear. */
function findSplitPairs(pages, opts = {}) {
  const buckets = new Map();
  const add = (key, p) => { if (!buckets.has(key)) buckets.set(key, []); buckets.get(key).push(p); };
  for (const p of pages.values()) {
    const t = foldTokens(p.name);
    if (!t.length) continue;
    add('L:' + t[t.length - 1], p);            // same last name
    add('F:' + t[0] + (t.length > 1 ? '' : '!'), p);  // same first name (last-name typos)
    if (t.length >= 3) add('L:' + t[t.length - 1], p);
    // extra leading words: also bucket under the last two tokens
    if (t.length >= 2) add('T:' + t.slice(-2).join(' '), p);
    add('J:' + t.join(''), p);                  // same letters, other word breaks ("JR Deeter")
    // transposed or typo'd last names: bucket by first 3 letters of last name
    add('P:' + t[0] + ':' + t[t.length - 1].slice(0, 3), p);
    add('S:' + t[0].slice(0, 3) + ':' + t[t.length - 1].slice(-3), p);
  }
  const known = new Set();
  for (const p of pages.values()) for (const n of p.spell.keys()) known.add(foldTokens(n).join(' '));
  const outletSlugs = new Set();
  for (const p of pages.values()) for (const o of p.outlets) outletSlugs.add(criticProfileKey(o));
  const seen = new Set();
  const out = [];
  for (const list of buckets.values()) {
    if (list.length > 400) continue;
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
      const a = list[i], b = list[j];
      if (a.slug === b.slug) continue;
      const key = [a.slug, b.slug].sort().join('|');
      if (seen.has(key)) continue;
      seen.add(key);
      // The distinct list holds page slugs; classifyVariantPair compares folded names, which lose an apostrophe.
      if (opts.distinct && opts.distinct.has(key)) continue;
      if (isJointOf(a, b, known, outletSlugs) || isJointOf(b, a, known, outletSlugs)) continue;
      const res = classifyVariantPair(a, b, opts);
      if (res.verdict === 'distinct') continue;
      const [canon, typo] = res.canonical === 'a' ? [a, b] : [b, a];
      out.push({ key, verdict: res.verdict, relation: res.relation, reason: res.reason,
        canonical: { slug: canon.slug, name: canon.name, count: canon.count, spellings: [...canon.spell.keys()], outlets: [...canon.outlets] },
        variant: { slug: typo.slug, name: typo.name, count: typo.count, spellings: [...typo.spell.keys()], outlets: [...typo.outlets] } });
    }
  }
  // A name that contains TWO other pages' names is a joint byline, whatever the
  // pairwise rule said: one alias cannot serve both critics.
  const targets = new Map();
  for (const o of out) {
    if (o.relation !== 'extra') continue;
    if (!targets.has(o.variant.slug)) targets.set(o.variant.slug, new Set());
    targets.get(o.variant.slug).add(o.canonical.slug);
  }
  for (const o of out) {
    if (o.relation === 'extra' && targets.get(o.variant.slug).size > 1 && o.verdict === 'merge') {
      o.verdict = 'review';
      o.reason = 'joint byline: contains two critics\' names';
    }
  }
  // BRO-8217: check-corpus-drift.yml writes every 'merge' daily with no human, so a variant
  // that reads as a list of people ("Sara Holdren, Jesse David Fox": a two-name comma
  // credit isJointOf leaves alone because "Name, Outlet" has the same shape) is never
  // merged into one of them. "Leslie Katz, Bay City News" is not a list of people and
  // still merges.
  for (const o of out) {
    if (o.verdict !== 'merge') continue;
    const people = (n) => { const r = rawJointParts(n); return r.length >= 2 && r.every(x => isPersonShaped(x) && !outletSlugs.has(criticProfileKey(x))); };
    if (o.variant.spellings.some(people)) {
      o.verdict = 'review';
      o.reason = 'possible joint credit (a list of names), settled by model vote (settle-critic-splits.js)';
    }
  }
  // A critic whose name is also an outlet (Carole Di Tosti's own blog) cannot be an alias
  // key: critic-alias-picker.test.mjs forbids outlet-named keys. Both pages stay (settle-critic-splits.js blocks it).
  for (const o of out) {
    if (o.verdict === 'merge' && outletSlugs.has(o.canonical.slug)) {
      o.verdict = 'review';
      o.reason = 'canonical name is also an outlet name';
    }
  }
  return out.sort((x, y) => (y.canonical.count + y.variant.count) - (x.canonical.count + x.variant.count));
}

/**
 * Record every 'merge' pair into an aliases map ({ canonicalSlug: [forms] }) in place.
 * The ONE writer of split-pair aliases: applyMerges (--apply, run daily by
 * check-corpus-drift.yml, BRO-8217) and detect-critic-typos.js (weekly) both call it,
 * so the two can never record different forms again (BRO-9034 fixed only this copy).
 * Returns the number of alias strings added.
 */
function recordMergeAliases(aliases, pairs) {
  const { recordAlias, aliasTarget } = require('./lib/critic-alias-picker');
  const { slugify: fileSlug } = require('./lib/review-normalization');
  let added = 0;
  for (const p of pairs.filter(x => x.verdict === 'merge')) {
    // normalizeCritic() looks aliases up by the exact lower-cased byline, so a de-slugged
    // string ("aubrey d arminio") never matches "aubrey d'arminio" (BRO-9034). Record the
    // real spellings as well as the spaced slug.
    const spaced = p.variant.slug.replace(/-/g, ' ');
    const forms = new Set([spaced, ...(p.variant.spellings || [p.variant.name]).map(n => String(n).toLowerCase().trim())]);
    // BRO-8217: normalizeCritic() (filenames, review keys) drops an apostrophe, the page slug hyphenates it. Key such a
    // critic by the filename form, and record their real spelling so the display form keeps the apostrophe.
    const apostrophe = hasApostrophe(p.canonical.name);
    const key = apostrophe ? fileSlug(p.canonical.name) : p.canonical.slug;
    // The same when the alias goes under another key with the same letters ("j-d-knapp" under "jd-knapp"): without the
    // canonical's own forms there, its page would stay apart.
    if (apostrophe || aliasTarget(aliases, key) !== p.canonical.slug) {
      forms.add(p.canonical.slug.replace(/-/g, ' '));
      if (p.canonical.name) forms.add(p.canonical.name.toLowerCase().trim().replace(/[\u2018\u2019]/g, "'"));
    }
    for (const form of forms) {
      const res = recordAlias(aliases, key, form, { exact: form !== spaced });
      if (res.added) added++;
    }
  }
  return added;
}

/**
 * Write every 'merge' pair into data/auto-critic-aliases.json (the same table the
 * weekly typo detector fills). recordAlias refuses to claim a string another key
 * owns. Returns the number of aliases added.
 */
function applyMerges(pairs, aliasPath = path.join(ROOT, 'data', 'auto-critic-aliases.json')) {
  const doc = readJson(aliasPath, { aliases: {} });
  if (!doc.aliases || typeof doc.aliases !== 'object') doc.aliases = {};
  const added = recordMergeAliases(doc.aliases, pairs);
  if (added) {
    doc._lastUpdated = new Date().toISOString();
    fs.writeFileSync(aliasPath, JSON.stringify(doc, null, 2) + '\n');
  }
  return added;
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  if (hasHelpFlag(argv)) {
    console.log('Usage: node scripts/audit-critic-splits.js [--json] [--strict] [--update-baseline] [--check-stale] [--prune-stale] [--apply]\nFinds critic pages split by byline spelling variants (BRO-6928).');
    process.exit(0);
  }
  const reviews = readJson(REVIEWS, null);
  if (!reviews || !Array.isArray(reviews.reviews)) {
    console.log('data/reviews.json missing; nothing to audit (core data not attached).');
    // A stale check that could not look must not pass.
    process.exit(argv.includes('--check-stale') || argv.includes('--prune-stale') ? 2 : 0);
  }
  const distinct = loadDistinct();
  const pairs = findSplitPairs(buildPages(reviews.reviews), { distinct });
  // A truncated reviews.json would make every baselined pair look stale.
  if ((argv.includes('--check-stale') || argv.includes('--prune-stale')) && reviews.reviews.length < MIN_REVIEWS_FOR_STALE) {
    console.error(`only ${reviews.reviews.length} reviews; refusing to judge stale entries on partial data.`);
    process.exit(2);
  }
  const base = loadBaseline();
  runStaleModes(argv, {
    stale: computeStaleBaselineKeys(base, pairs.map(p => p.key)),
    label: 'critic-splits',
    updateCmd: 'node scripts/audit-critic-splits.js --prune-stale',
    prune: (stale) => fs.writeFileSync(BASELINE, JSON.stringify({ ...readJson(BASELINE, {}), pairs: [...base].filter(k => !stale.includes(k)) }, null, 2) + '\n'),
  });
  if (argv.includes('--update-baseline')) {
    fs.mkdirSync(path.dirname(BASELINE), { recursive: true });
    fs.writeFileSync(BASELINE, JSON.stringify({ pairs: pairs.map(p => p.key).sort() }, null, 2) + '\n');
    console.log(`baseline written: ${pairs.length} pairs`);
    process.exit(0);
  }
  if (argv.includes('--apply')) {
    console.log(`aliases added: ${applyMerges(pairs)}`);
    process.exit(0);
  }
  if (argv.includes('--json')) { return void process.stdout.write(JSON.stringify(pairs, null, 2) + '\n', () => process.exit(0)); } // exit after flush: piped output past 64KB
  for (const p of pairs) {
    console.log(`${p.verdict.toUpperCase().padEnd(6)} ${p.variant.slug} (${p.variant.count}) -> ${p.canonical.slug} (${p.canonical.count})  [${p.reason}]`);
  }
  console.log(`\n${pairs.filter(p => p.verdict === 'merge').length} merge, ${pairs.filter(p => p.verdict === 'review').length} review`);
  if (argv.includes('--strict')) {
    const { failing: fresh } = triageSplitPairs(pairs, loadBaseline(), loadVotes(), { lastRunAt: loadLastRunAt() });
    if (fresh.length) {
      console.error(`\n${fresh.length} NEW split pair(s) the self-heal and model vote did not handle:`);
      fresh.forEach(p => console.error(`  ${p.variant.slug} -> ${p.canonical.slug}`));
      process.exit(1);
    }
  }
}

/** Pairs still waiting on a merge decision, as a Set of "slugA|slugB". */
function loadBaseline() {
  return new Set((readJson(BASELINE, { pairs: [] }).pairs) || []);
}

/** The model-vote state per pair key ({ attempts, result, ... }). */
function loadVotes() {
  return readJson(VOTES, { pairs: {} }).pairs || {};
}

/** When the settler last ran (ISO), or null before its first stamped run. */
function loadLastRunAt() {
  return readJson(VOTES, {}).lastRunAt || null;
}

/** The confirmed-different-people allowlist as a Set of "slugA|slugB". */
function loadDistinct() {
  return new Set((readJson(DISTINCT, { pairs: [] }).pairs) || []);
}

module.exports = { jointParts, rawJointParts, isJointOf, isPersonShaped, buildPages, findSplitPairs, applyMerges, recordMergeAliases, loadDistinct, loadBaseline, loadVotes, loadLastRunAt, newSplitPairs, triageSplitPairs };
