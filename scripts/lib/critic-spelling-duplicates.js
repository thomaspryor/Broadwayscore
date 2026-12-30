/**
 * Same-show, same-outlet critic-name near-duplicate detector (BRO-4156).
 *
 * INCIDENT: london-theatre--cheryl-markoski.json and
 * london-theatre--cheryl-markosky.json were two FILES for the SAME critic
 * covering the SAME review (how-the-other-half-loves-west-end-2026) — one
 * spelling was a typo (the outlet's own byline reads "Cheryl Markosky"). The
 * misspelled filename/criticName carried real content (url, aggregator
 * cross-validation, an anchored-v6 score) that a plain "same file already
 * exists" dedup check never catches, because the two spellings produce two
 * different filenames and never collide — so the show's composite score
 * double-counted that one critic's verdict.
 *
 * Scope is deliberately SAME SHOW + SAME OUTLET, not outlet-wide: a
 * corpus-wide byline-typo scan (any two spellings ever seen at an outlet)
 * returns ~170 hits across the whole corpus, almost all of them a one-off
 * OCR/scrape typo on a DIFFERENT article by the same critic (no duplicate
 * file, no double-count — just a cosmetic misspelling already smoothed over
 * by data/auto-critic-aliases.json at score-canonicalization time). The
 * actual defect this ticket fixes — two files fighting over one show's one
 * critic slot — only shows up when the near-duplicate spelling collides on
 * the SAME (showId, outletId) pair, which is what findSpellingDuplicates()
 * groups on.
 */

'use strict';

const { isReviewTextFile } = require('./review-text-sidecars');
const fs = require('fs');
const path = require('path');
const { levenshteinDistance } = require('./deduplication');
const { listShowDirs } = require('./list-show-dirs');

/** Lowercase, strip accents/punctuation, collapse whitespace. */
function foldName(name) {
  return String(name || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z\s]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * True when two criticName spellings look like the same person typo'd two
 * ways (Markoski/Markosky), not two different critics.
 *
 * Guards against false positives on genuinely different critics:
 *  - identical (folded) names are not a "duplicate spelling" finding at all
 *  - names under 6 folded chars are too short for edit distance to be
 *    meaningful ("Al"/"Ed"-length names)
 *  - a different word count ("Cheryl Markosky" vs "Cheryl Markosky Jones")
 *    means a structural difference, not a spelling variant
 *  - the edit distance must be small BOTH absolutely (<=2) and relative to
 *    length (<=20%) — "Markos Papadatos" vs "Cheryl Markosky" shares a
 *    substring but is nowhere near either bound
 */
function isNearDuplicateCriticName(nameA, nameB) {
  const a = foldName(nameA);
  const b = foldName(nameB);
  if (!a || !b || a === b) return false;
  const maxLen = Math.max(a.length, b.length);
  if (maxLen < 6) return false;
  if (a.split(' ').length !== b.split(' ').length) return false;
  const distance = levenshteinDistance(a, b);
  if (distance === 0) return false;
  return distance <= 2 && distance / maxLen <= 0.2;
}

/**
 * Carries a verdict about the review itself that normally hides it. Only a first filter: the rebuild keeps some flagged
 * files (cleared or stale flags), so isHiddenFromSite asks it. Not duplicateOf: a pointer cycle is recovered by the
 * rebuild, and findSpellingDuplicates judges pointers per pair. BRO-10273: folding a tour stop's page into its tour page put two
 * spellings of one hidden 2023 review side by side, and the alarm fired though neither one counts.
 */
function hasHidingFlag(d) {
  return d.wrongProduction === true || d.wrongShow === true || d.isNonReview === true || d.isRoundupArticle === true;
}

/** Flagged AND left out by the rebuild's own inclusion rule. Anything that rule cannot judge counts as shown, so the alarm fires. */
function isHiddenFromSite(d, show, filePath) {
  if (!hasHidingFlag(d)) return false;
  try { return !require('./review-guards').isIncludableForRebuild(d, show, filePath); } catch { return false; }
}

/** shows.json by id; {} when this checkout has no core data (the per-review rules still apply). */
function loadShowsById() {
  try {
    const raw = JSON.parse(fs.readFileSync(require('./shows-json-path').showsJsonPath(), 'utf8'));
    return Object.fromEntries((raw.shows || raw).map((s) => [s.id, s]));
  } catch { return {}; }
}

/**
 * Group critic-name records by (showId, outletId) and find near-duplicate
 * spelling pairs WITHIN each group — i.e. two files that both claim to be
 * the same outlet's coverage of the same show, under two spellings of what
 * is almost certainly one critic.
 *
 * @param {{outletId:string, criticName:string, showId:string, file?:string, duplicateOf?:string|null, hidden?:boolean}[]} records - hidden:
 *   left out of the site by a verdict on the review itself (isHiddenFromSite), so it cannot count a critic twice
 * @param {{allow?: Set<string>, criticKey?: (name:string)=>string}} [opts] - criticKey: the rebuild's critic identity. Two
 *   spellings with one key count once: the rebuild keeps one file per outlet and key. allow: set of
 *   "showId::outletId::nameA::nameB" keys (either name order) known-good and
 *   never flagged — e.g. two genuinely different critics who both covered
 *   the same show for the same outlet under close-but-real names.
 * @returns {{showId:string, outletId:string, nameA:string, nameB:string, examplesA:string[], examplesB:string[]}[]}
 */
function findSpellingDuplicates(records, opts = {}) {
  const allow = opts.allow || new Set();
  const byGroup = new Map(); // "showId::outletId" -> Map(criticName -> file[])
  const dupOf = new Map(); // "showId::file" -> the file its duplicateOf points at
  for (const r of records) {
    if (r.file && r.duplicateOf) dupOf.set(`${r.showId}::${r.file}`, r.duplicateOf);
    if (r.hidden || !r.outletId || !r.criticName || !r.showId) continue;
    const groupKey = `${r.showId}::${r.outletId}`;
    if (!byGroup.has(groupKey)) byGroup.set(groupKey, new Map());
    const names = byGroup.get(groupKey);
    if (!names.has(r.criticName)) names.set(r.criticName, []);
    names.get(r.criticName).push(r.file || r.criticName);
  }
  const findings = [];
  for (const [groupKey, names] of byGroup) {
    if (names.size < 2) continue;
    const [showId, outletId] = groupKey.split('::');
    const uniqueNames = [...names.keys()];
    for (let i = 0; i < uniqueNames.length; i++) {
      for (let j = i + 1; j < uniqueNames.length; j++) {
        const a = uniqueNames[i];
        const b = uniqueNames[j];
        const allowKeyAB = `${showId}::${outletId}::${a}::${b}`;
        const allowKeyBA = `${showId}::${outletId}::${b}::${a}`;
        if (allow.has(allowKeyAB) || allow.has(allowKeyBA)) continue;
        if (!isNearDuplicateCriticName(a, b)) continue;
        if (opts.criticKey && opts.criticKey(a) === opts.criticKey(b)) continue;
        // Already resolved: every file under one spelling is a duplicateOf a file
        // under the other, and nothing points back (a cycle is not an exclusion:
        // the rebuild recovers both members), so the review counts once (BRO-6928).
        const filesA = names.get(a), filesB = names.get(b);
        const pointsInto = (from, to) => from.every((f) => to.includes(dupOf.get(`${showId}::${f}`)));
        const anyPoints = (from, to) => from.some((f) => to.includes(dupOf.get(`${showId}::${f}`)));
        if ((pointsInto(filesA, filesB) && !anyPoints(filesB, filesA))
          || (pointsInto(filesB, filesA) && !anyPoints(filesA, filesB))) continue;
        findings.push({
          showId,
          outletId,
          nameA: a,
          nameB: b,
          examplesA: names.get(a),
          examplesB: names.get(b),
        });
      }
    }
  }
  return findings;
}

/**
 * Scan a review-texts corpus directory for same-show, same-outlet
 * critic-name near-duplicates. Tolerates a missing/partial checkout via
 * listShowDirs() (dangling symlinks etc. are skipped, not fatal — see
 * list-show-dirs.js).
 *
 * @param {string} reviewTextsDir
 * BRO-10273: a known alias (data/auto-critic-aliases.json, "Clare Allfree" = "Claire Allfree") is not a finding. The
 * rebuild already keeps one row for the pair, so the alarm was false each time a review moved next to its twin.
 *
 * @param {{allow?: Set<string>, showsById?: Object, criticKey?: (name:string)=>string}} [options]
 */
function scanReviewTextsForCriticDuplicates(reviewTextsDir, options = {}) {
  const opts = { criticKey: require('./review-normalization').normalizeCritic, ...options };
  const records = [];
  const flagged = new Map(); // "showId::file" -> record, for files with a hiding flag
  let scanned = 0;
  for (const showId of listShowDirs(reviewTextsDir, { silent: true })) {
    // `_pending` / `_superseded-misattributed` are holding areas for moved files
    // from many shows, not a show: grouping them by "show" pairs up unrelated
    // shows' files (BRO-5740). Other corpus audits skip them the same way.
    if (showId.startsWith('_')) continue;
    const showDir = path.join(reviewTextsDir, showId);
    let files;
    try {
      files = fs.readdirSync(showDir);
    } catch {
      continue;
    }
    for (const file of files) {
      if (!isReviewTextFile(file)) continue;
      let data;
      try {
        data = JSON.parse(fs.readFileSync(path.join(showDir, file), 'utf8'));
      } catch {
        continue;
      }
      if (!data.outletId || !data.criticName) continue;
      scanned++;
      const rec = { outletId: data.outletId, criticName: data.criticName, showId, file, duplicateOf: data.duplicateOf || null };
      records.push(rec);
      if (hasHidingFlag(data)) flagged.set(`${showId}::${file}`, { rec, data });
    }
  }
  // The inclusion rule is slow, so it is asked only about the flagged files a finding rests on.
  let findings = findSpellingDuplicates(records, opts);
  const suspects = findings.flatMap((f) => [...f.examplesA, ...f.examplesB].map((x) => flagged.get(`${f.showId}::${x}`))).filter(Boolean);
  if (suspects.length) {
    const shows = opts.showsById || loadShowsById();
    for (const { rec, data } of suspects) rec.hidden = isHiddenFromSite(data, shows[rec.showId] || null, path.join(reviewTextsDir, rec.showId, rec.file));
    findings = findSpellingDuplicates(records, opts);
  }
  return { findings, scanned };
}

module.exports = {
  isHiddenFromSite,
  foldName,
  isNearDuplicateCriticName,
  findSpellingDuplicates,
  scanReviewTextsForCriticDuplicates,
};
