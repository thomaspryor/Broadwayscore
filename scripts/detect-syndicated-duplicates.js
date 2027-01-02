#!/usr/bin/env node
/**
 * Detect Syndicated Duplicate Reviews
 *
 * Finds reviews where the same critic publishes substantially similar text
 * at multiple outlets (syndication). Marks the secondary outlet's copy with
 * `isSyndicatedDuplicate: true` + `syndicatedPrimaryFile` so rebuild skips it.
 *
 * The primary outlet is chosen by: higher tier > more text > alphabetical.
 * Known syndication pairs are defined in scripts/lib/syndication-pairs.js.
 *
 * Usage:
 *   node scripts/detect-syndicated-duplicates.js [options]
 *
 * Options:
 *   --dry-run       Log what would change without writing files
 *   --show=A,B      Only process these shows
 *   --threshold=N   Similarity threshold 0-100 (default: 50)
 *   --containment-threshold=N  Truncated-copy containment threshold (default: 90, BRO-7391)
 *   --no-containment           Jaccard only (pre-BRO-7391 behaviour)
 *   --verbose       Extra logging
 *   --report        Generate audit report only (implies --dry-run)
 */
require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
const { isReviewTextFile } = require('./lib/review-text-sidecars');
const fs = require('fs');
const path = require('path');
const { safeWriteReview, shouldSkipLockedEnrichment } = require('./lib/review-write-guard');
const { listShowDirs } = require('./lib/list-show-dirs');

let lockedSkipCount = 0;

// --- CLI args ---
const args = process.argv.slice(2);
const DRY_RUN = args.includes('--dry-run') || args.includes('--report');
const REPORT = args.includes('--report');
const VERBOSE = args.includes('--verbose');
const SHOW_FILTER = (args.find(a => a.startsWith('--show=')) || '').split('=')[1] || '';
const SHOW_SET = new Set(SHOW_FILTER.split(',').filter(Boolean));
const outsideFilter = (id) => SHOW_SET.size > 0 && !SHOW_SET.has(id);
const THRESHOLD = parseInt((args.find(a => a.startsWith('--threshold=')) || '').split('=')[1]) || 50;

const REVIEW_TEXTS_DIR = path.join(__dirname, '../data/review-texts');
const AUDIT_DIR = path.join(__dirname, '../data/audit');

// Known syndication pairs — single source of truth shared with rebuild-all-reviews.js
const { KNOWN_SYNDICATION_PAIRS: KNOWN_SYNDICATION } = require('./lib/syndication-pairs');

// BRO-7957: market-aware primacy needs the show (market + openingDate).
const showById = (() => {
  try { const j = JSON.parse(fs.readFileSync(path.join(__dirname, '../data/shows.json'), 'utf8')); return Object.fromEntries((j.shows || j).map((x) => [x.id, x])); } catch { return {}; }
})();

// --- Known outlet pairs (derived from KNOWN_SYNDICATION) ---
// Maps "outletA|outletB" (sorted) → { primary, secondary, critic }
// Used to detect syndication when critic is "Unknown" — we match by outlet pair instead.
const KNOWN_OUTLET_PAIRS = {};
for (const [critic, config] of Object.entries(KNOWN_SYNDICATION)) {
  for (const sec of config.secondary) {
    const pair = [config.primary, sec].sort().join('|');
    if (!KNOWN_OUTLET_PAIRS[pair]) {
      KNOWN_OUTLET_PAIRS[pair] = { primary: config.primary, secondary: sec, critics: [critic] };
    } else {
      KNOWN_OUTLET_PAIRS[pair].critics.push(critic);
    }
  }
}

// --- AP wire syndication signals ---
// STRICT: requires strong signals that this IS an AP article, not just quoting one.
// AP wire detection (signals, partner-site AP ids): scripts/lib/ap-wire-detect.js
const { markRescoreNeeded } = require('./lib/rescore-flagging');
const { detectAPContent, isStaleApMark } = require('./lib/ap-wire-detect');

// Outlet tier lookup — reads from outlet-registry.json (source of truth)
const { getTier } = require('./lib/outlet-tiers');

const { hasHelpFlag } = require('./lib/cli-help.js');

const USAGE = `detect-syndicated-duplicates.js — Detect Syndicated Duplicate Reviews.

Usage:
  node scripts/detect-syndicated-duplicates.js [options]
  node scripts/detect-syndicated-duplicates.js --help, -h    print this usage and exit
`;

// --help/-h checked before any real work (cousin of #260/#263/#264/#266 — see scripts/lib/cli-help.js).
if (hasHelpFlag(process.argv.slice(2))) { console.log(USAGE); process.exit(0); }
// --- Text similarity (word trigram Jaccard): scripts/lib/trigram-similarity.js (BRO-7957 extraction) ---
const { trigramSimilarity, containmentSyndication } = require('./lib/trigram-similarity');
const { isIncludableForRebuild, hasValidScore } = require('./lib/review-guards');
// BRO-7391: a truncated syndicated copy (one outlet ran a prefix of the other's
// review) is invisible to Jaccard. Rules: containmentSyndication() in the lib.
// Flags it writes carry syndicationMethod 'trigram-containment' (reversible by grep).
const CONTAINMENT_THRESHOLD = parseInt((args.find(a => a.startsWith('--containment-threshold=')) || '').split('=')[1]) || 90;
const NO_CONTAINMENT = args.includes('--no-containment');
// A primary that is itself not counted cannot absorb the copy (the review would count nowhere).
const primaryNotCounted = (file, show) => !hasValidScore(file.data) || !isIncludableForRebuild(file.data, show, file.path);

// --- Main ---
async function main() {
console.log('=== Detect Syndicated Duplicate Reviews ===');
console.log(`Mode: ${DRY_RUN ? 'DRY RUN' : 'LIVE'} | Threshold: ${THRESHOLD}%`);
if (SHOW_FILTER) console.log(`Show filter: ${SHOW_FILTER}`);
console.log('');

// Load reviews.json for critic+outlet+show mapping
const reviewsData = JSON.parse(fs.readFileSync(path.join(__dirname, '../data/reviews.json'), 'utf8'));
let reviews = reviewsData.reviews;

/** Files of a show the site counts, as { file, outletId, data }. */
function countedFiles(showId) {
  const showDir = path.join(REVIEW_TEXTS_DIR, showId);
  const out = [];
  for (const file of fs.existsSync(showDir) ? fs.readdirSync(showDir).filter((f) => isReviewTextFile(f)) : []) {
    const filePath = path.join(showDir, file);
    try {
      const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (!primaryNotCounted({ data, path: filePath }, showById[showId])) out.push({ file, outletId: data.outletId || file.split('--')[0], data });
    } catch { /* skip corrupt files */ }
  }
  return out;
}

// A --show run follows a job that just named a critic there; the published list does not know that name yet (BRO-9183).
if (SHOW_SET.size) {
  const { rowsAsFiledNow } = require('./lib/same-text-across-outlets');
  reviews = [...SHOW_SET].flatMap((id) => rowsAsFiledNow(countedFiles(id), reviews.filter((r) => r.showId === id)));
}

// Group reviews by critic+show (excluding Unknown)
const criticShowGroups = {};
reviews.forEach(r => {
  if (!r.criticName || r.criticName === 'Unknown') return;
  if (outsideFilter(r.showId)) return;
  const key = `${r.criticName.toLowerCase()}|${r.showId}`;
  if (!criticShowGroups[key]) criticShowGroups[key] = [];
  criticShowGroups[key].push(r);
});

// Filter to multi-outlet only
const multiOutlet = Object.entries(criticShowGroups).filter(([, revs]) => {
  const outlets = new Set(revs.map(r => r.outletId));
  return outlets.size >= 2;
});

console.log(`Found ${multiOutlet.length} critic+show combos with 2+ outlets\n`);

// Find source files for each review
function findSourceFile(showId, outletId, criticName) {
  const showDir = path.join(REVIEW_TEXTS_DIR, showId);
  if (!fs.existsSync(showDir)) return null;

  try {
    const files = fs.readdirSync(showDir).filter(f => isReviewTextFile(f));
    for (const file of files) {
      if (!file.startsWith(outletId + '--')) continue;
      const filePath = path.join(showDir, file);
      try {
        const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (data.criticName && data.criticName.toLowerCase() === criticName.toLowerCase()) {
          // Card #190: rebuild-all-reviews.js can now display a same-URL
          // sibling's recovered name for a review whose SCORED source file is
          // still "Unknown" on disk (never written back — see byline-recovery.js).
          // A flagged sibling file can therefore carry the exact on-disk
          // criticName this lookup is searching for, even though it is NOT the
          // file that was actually scored under that name. Using its fullText
          // here would compare the wrong article and could get a genuinely
          // scored review at another outlet wrongly marked isSyndicatedDuplicate
          // (a silent review-loss on the next rebuild — the same failure class
          // this whole recovery feature exists to fix). Skip flagged matches;
          // a missed syndication detection is far safer than a wrong one.
          // Mirrors review-guards.js explainExclusion's exclusion signals for
          // this file (not the full predicate — that needs show context this
          // lookup doesn't have). isNotReview added after adversarial review
          // found this list incomplete (card #190). isSyndicatedDuplicate is
          // deliberately NOT here: unlike the others, it doesn't mean "unreliable
          // content" — it means "already-detected duplicate," and the caller's
          // own already-flagged check (below) needs to be able to find these
          // files to report them, or every re-run silently undercounts its own
          // "already flagged" summary (code-review finding, card #190 follow-up).
          if (data.wrongProduction || data.wrongShow || data.isNonReview || data.isNotReview ||
              data.contentTier === 'invalid') continue;
          return { path: filePath, filename: file, data };
        }
      } catch { /* skip corrupt files */ }
    }
  } catch { /* show dir issues */ }
  return null;
}

// Determine which outlet to keep for a given pair
function choosePrimary(critic, outlet1, outlet2, show) {
  const normCritic = critic.toLowerCase();
  // BRO-7957: market-aware primacy (Chris Jones on a NYC show: the Daily News copy is the original). Must agree with
  // the rebuild, or the detector flags the copy the rebuild keeps.
  const { getSyndicationPrimaries } = require('./lib/syndication-pairs');
  if (getSyndicationPrimaries(critic, outlet1, { show }).includes(outlet2)) return outlet2;
  if (getSyndicationPrimaries(critic, outlet2, { show }).includes(outlet1)) return outlet1;
  const known = KNOWN_SYNDICATION[normCritic];
  if (known) {
    if (known.secondary.includes(outlet1)) return outlet2;
    if (known.secondary.includes(outlet2)) return outlet1;
  }
  // Publishing group order (BRO-2406): must agree with the rebuild's group rule,
  // or the detector flags one copy while rebuild skips the other (both lost).
  const { PUBLISHING_GROUPS } = require('./lib/syndication-pairs');
  for (const g of PUBLISHING_GROUPS) {
    const i1 = g.indexOf(outlet1), i2 = g.indexOf(outlet2);
    if (i1 >= 0 && i2 >= 0) return i1 < i2 ? outlet1 : outlet2;
  }
  // Fallback: higher tier wins, then alphabetical
  const t1 = getTier(outlet1);
  const t2 = getTier(outlet2);
  if (t1 !== t2) return t1 < t2 ? outlet1 : outlet2;
  return outlet1 < outlet2 ? outlet1 : outlet2;
}

const flagged = [];
const alreadyFlagged = [];
let filesWritten = 0;

for (const [key, revs] of multiOutlet) {
  const outlets = [...new Set(revs.map(r => r.outletId))];
  const critic = revs[0].criticName;

  // Compare all outlet pairs
  for (let i = 0; i < outlets.length; i++) {
    for (let j = i + 1; j < outlets.length; j++) {
      const o1 = outlets[i];
      const o2 = outlets[j];

      const f1 = findSourceFile(revs[0].showId, o1, critic);
      const f2 = findSourceFile(revs[0].showId, o2, critic);
      if (!f1 || !f2) continue;

      const t1 = f1.data.fullText;
      const t2 = f2.data.fullText;
      const sim = trigramSimilarity(t1, t2);

      // This is syndication (Jaccard) or a truncated copy (containment)
      const primaryOutlet = choosePrimary(critic, o1, o2, showById[revs[0].showId]);
      const secondaryOutlet = primaryOutlet === o1 ? o2 : o1;
      const primaryFile = primaryOutlet === o1 ? f1 : f2;
      const secondaryFile = primaryOutlet === o1 ? f2 : f1;
      let byContainment = null;
      if (sim < THRESHOLD) {
        if (NO_CONTAINMENT) continue;
        byContainment = containmentSyndication({
          text1: t1, text2: t2, secondaryIs: secondaryFile === f1 ? 1 : 2,
          primaryExcluded: primaryNotCounted(primaryFile, showById[revs[0].showId]), threshold: CONTAINMENT_THRESHOLD,
        });
        if (!byContainment) continue;
      }

      // Check if already flagged
      if (secondaryFile.data.isSyndicatedDuplicate) {
        alreadyFlagged.push({
          critic, showId: revs[0].showId, primaryOutlet, secondaryOutlet, similarity: sim
        });
        continue;
      }

      const r1 = revs.find(r => r.outletId === primaryOutlet);
      const r2 = revs.find(r => r.outletId === secondaryOutlet);

      flagged.push({
        critic: r1 ? r1.criticName : critic,
        showId: revs[0].showId,
        primaryOutlet,
        secondaryOutlet,
        primaryFile: primaryFile.filename,
        secondaryFile: secondaryFile.filename,
        similarity: sim,
        method: byContainment ? 'containment' : 'jaccard',
        containment: byContainment ? byContainment.containment : null,
        primaryScore: r1 ? r1.assignedScore : null,
        secondaryScore: r2 ? r2.assignedScore : null,
        scoreDiff: Math.abs((r1?.assignedScore || 0) - (r2?.assignedScore || 0)),
      });

      console.log(`  ${revs[0].showId}: ${secondaryFile.filename} is a copy of ${primaryFile.filename} (${sim}%, same critic)`);

      // Write the flag to the secondary file
      if (!DRY_RUN) {
        const skip = shouldSkipLockedEnrichment(secondaryFile.data);
        if (skip.skip) {
          lockedSkipCount++;
        } else {
          secondaryFile.data.isSyndicatedDuplicate = true;
          secondaryFile.data.syndicatedPrimaryFile = `${primaryFile.data.showId || revs[0].showId}/${primaryFile.filename}`;
          secondaryFile.data.syndicationSimilarity = sim;
          if (byContainment) {
            secondaryFile.data.syndicationMethod = 'trigram-containment';
            secondaryFile.data.syndicationContainment = byContainment.containment;
          }
          const r = safeWriteReview(secondaryFile.path, secondaryFile.data);
          if (r.lockedSkipped) lockedSkipCount++;
          filesWritten++;
        }
      }
    }
  }
}

// --- Unknown-critic outlet-pair scan ---
// When critic is "Unknown", match by known outlet pairs within the same show.
console.log('\n--- Unknown-Critic Outlet-Pair Scan ---');
const unknownByShow = {};
reviews.forEach(r => {
  if (r.criticName !== 'Unknown') return;
  if (outsideFilter(r.showId)) return;
  if (!unknownByShow[r.showId]) unknownByShow[r.showId] = [];
  unknownByShow[r.showId].push(r);
});

let unknownPairsFlagged = 0;
for (const [showId, showRevs] of Object.entries(unknownByShow)) {
  const outlets = [...new Set(showRevs.map(r => r.outletId))];
  // Check all outlet pairs against KNOWN_OUTLET_PAIRS
  for (let i = 0; i < outlets.length; i++) {
    for (let j = i + 1; j < outlets.length; j++) {
      const pair = [outlets[i], outlets[j]].sort().join('|');
      const known = KNOWN_OUTLET_PAIRS[pair];
      if (!known) continue;

      // Find source files for both outlets (critic = Unknown)
      const f1 = findSourceFile(showId, outlets[i], 'Unknown');
      const f2 = findSourceFile(showId, outlets[j], 'Unknown');
      if (!f1 || !f2) continue;

      const sim = trigramSimilarity(f1.data.fullText, f2.data.fullText);
      if (sim < THRESHOLD) continue;

      // Determine primary/secondary from the known pair
      const primaryOutlet = known.primary;
      const secondaryOutlet = known.secondary;
      const primaryFile = outlets[i] === primaryOutlet ? f1 : f2;
      const secondaryFile = outlets[i] === primaryOutlet ? f2 : f1;

      // Skip if already flagged
      if (secondaryFile.data.isSyndicatedDuplicate) {
        alreadyFlagged.push({
          critic: `Unknown (likely ${known.critics.join(' or ')})`, showId, primaryOutlet, secondaryOutlet, similarity: sim
        });
        continue;
      }

      flagged.push({
        critic: `Unknown (likely ${known.critics.join(' or ')})`,
        showId,
        primaryOutlet,
        secondaryOutlet,
        primaryFile: primaryFile.filename,
        secondaryFile: secondaryFile.filename,
        similarity: sim,
        primaryScore: null,
        secondaryScore: null,
        scoreDiff: 0,
      });

      if (!DRY_RUN) {
        const skip = shouldSkipLockedEnrichment(secondaryFile.data);
        if (skip.skip) {
          lockedSkipCount++;
        } else {
          secondaryFile.data.isSyndicatedDuplicate = true;
          secondaryFile.data.syndicatedPrimaryFile = `${showId}/${primaryFile.filename}`;
          secondaryFile.data.syndicationSimilarity = sim;
          secondaryFile.data._matchedByOutletPair = true;
          const r = safeWriteReview(secondaryFile.path, secondaryFile.data);
          if (r.lockedSkipped) lockedSkipCount++;
          filesWritten++;
        }
      }
      unknownPairsFlagged++;
    }
  }
}
console.log(`Unknown-critic outlet-pair matches: ${unknownPairsFlagged}`);

// --- Same text at two outlets (BRO-10367) ---
// Reads every counted file of a show, so it also sees copies inside page clutter, cut-down copies and copies with no
// byline, which the same-critic pass above cannot. The rule itself: scripts/lib/same-text-across-outlets.js.
console.log('\n--- Same-Text Scan ---');
const { findSameTextCopies, matchPublishedFiles } = require('./lib/same-text-across-outlets');
// A page made of colleagues' lines filed as one critic's review (BRO-10449). Same records, so it runs in the same loop.
const { findRoundupPages } = require('./lib/round-up-by-text');
const { shouldSkipRoundupAudit } = require('./lib/review-guards');
const { canChangeApprovedField } = require('./lib/approved-fix-writer-guards');
const { laneBypasses } = require('./lib/opening-night-lane/trust-model');
let roundupPages = 0;
// Only files the site publishes today: the rebuild already settles many pairs itself (The Times and The Sunday Times),
// and hiding the copy it would have kept changes which outlet gets the credit.
const rowsByShow = new Map();
for (const r of reviews) { if (!rowsByShow.has(r.showId)) rowsByShow.set(r.showId, []); rowsByShow.get(r.showId).push(r); }
const flaggedAbove = new Set(flagged.map((f) => `${f.showId}/${f.secondaryFile}`)); // a dry run leaves them unmarked on disk
let sameTextFlagged = 0;
for (const showId of listShowDirs(REVIEW_TEXTS_DIR, { skipHolding: true })) {
  if (outsideFilter(showId)) continue;
  if ((rowsByShow.get(showId) || []).length < 2) continue;
  const showDir = path.join(REVIEW_TEXTS_DIR, showId);
  const counted = countedFiles(showId).filter((f) => !flaggedAbove.has(`${showId}/${f.file}`));
  const rowOf = matchPublishedFiles(counted, rowsByShow.get(showId));
  const live = new Map(counted.filter((f) => rowOf.has(f.file)).map((f) => [f.file, { ...f, row: rowOf.get(f.file) }]));
  for (const { copy, keep, overlap, reason } of findSameTextCopies([...live.values()], { show: showById[showId], getTier })) {
    const c = live.get(copy), k = live.get(keep);
    const similarity = Math.round(overlap * 100);
    console.log(`  ${showId}: ${copy} is a copy of ${keep} (${similarity}%, ${reason})`);
    if (!DRY_RUN) {
      if (shouldSkipLockedEnrichment(c.data).skip) { lockedSkipCount++; continue; }
      Object.assign(c.data, { isSyndicatedDuplicate: true, syndicatedPrimaryFile: `${showId}/${keep}`, syndicationSimilarity: similarity, syndicationMethod: 'same-text' });
      const r = safeWriteReview(path.join(showDir, copy), c.data);
      if (r.lockedSkipped) lockedSkipCount++;
      filesWritten++;
    }
    flagged.push({
      critic: c.data.criticName || k.data.criticName || 'Unknown', showId, primaryOutlet: k.outletId, secondaryOutlet: c.outletId,
      primaryFile: keep, secondaryFile: copy, similarity, method: 'same-text', reason,
      primaryScore: k.row.assignedScore, secondaryScore: c.row.assignedScore,
      scoreDiff: Math.abs(k.row.assignedScore - c.row.assignedScore),
    });
    sameTextFlagged++;
  }
  const copies = new Set(flagged.filter((f) => f.showId === showId).map((f) => f.secondaryFile));
  for (const { file, colleagues, share } of findRoundupPages([...live.values()].filter((f) => !copies.has(f.file)))) {
    const { data } = live.get(file);
    const what = `${Math.round(share * 100)}% of the text is ${colleagues} other critics' lines`;
    // Cleared by hand, or vouched for on its opening night: the review is real and only the stored text is the wrong page,
    // so hiding it would lose the review.
    if (shouldSkipRoundupAudit(data) || !canChangeApprovedField(data, 'isRoundupArticle', true) || laneBypasses(data, 'nonReview')) { console.log(`  ::warning::${showId}: ${file} holds a round-up page's text (${what}); re-collect the review's own page`); continue; }
    console.log(`  ${showId}: ${file} is a round-up of other critics (${what})`);
    roundupPages++;
    if (DRY_RUN) continue;
    if (shouldSkipLockedEnrichment(data).skip) { lockedSkipCount++; continue; }
    Object.assign(data, { isRoundupArticle: true, roundupNote: `detect-syndicated-duplicates: ${what} (BRO-10449)` });
    const r = safeWriteReview(path.join(showDir, file), data);
    if (r.lockedSkipped) lockedSkipCount++;
    filesWritten++;
  }
}
console.log(`Same-text copies: ${sameTextFlagged}`);
console.log(`Round-up pages filed as a review: ${roundupPages}`);

// BRO-10455: same-outlet twins need attribution evidence, including rows inherited from an earlier run.
console.log('\n--- Same-Outlet Twin Scan ---');
const { scanSameOutletTwins, readTwinPageAuthor } = require('./lib/same-outlet-twin-scan');
const twinScan = await scanSameOutletTwins({
  rows: reviewsData.reviews.filter((r) => !outsideFilter(r.showId)), loadFiles: countedFiles, dryRun: DRY_RUN,
  readPageAuthor: readTwinPageAuthor,
  canFlag: (data) => !shouldSkipLockedEnrichment(data).skip && !data.wrongArticleManualClear &&
    data.humanReviewedWrongArticle !== false && canChangeApprovedField(data, 'wrongAttribution', true),
  writeReview: (file, data) => {
    const result = safeWriteReview(path.join(REVIEW_TEXTS_DIR, file), data);
    if (result.lockedSkipped) { lockedSkipCount++; return false; }
    return JSON.parse(fs.readFileSync(path.join(REVIEW_TEXTS_DIR, file), 'utf8')).wrongAttribution === true;
  },
});
filesWritten += twinScan.written;
for (const twin of twinScan.findings) console.log(`  ${twin.showId}: ${twin.a} / ${twin.b}: ${twin.copy ? `wrongAttribution on ${twin.copy}` : 'reported, both visible'} (${twin.signal}, ${twin.reason})`);
console.log(`Same-outlet twins: ${twinScan.findings.length}; flagged: ${twinScan.findings.filter((p) => p.copy).length}; unresolved: ${twinScan.findings.filter((p) => !p.copy).length}; page reads: ${twinScan.pageReads}`);

// --- AP content scan (catches misattributed AP wire stories) ---
console.log('\n--- AP Content Scan ---');
let apFlagged = 0;
let apMarksCleared = 0;
function readPrimary(ref) {
  try { return JSON.parse(fs.readFileSync(path.join(REVIEW_TEXTS_DIR, ref), 'utf8')); } catch { return null; }
}
const apWithoutPrimary = [];
function isLiveApPrimary(showDir, f) {
  try {
    const d = JSON.parse(fs.readFileSync(path.join(showDir, f), 'utf8'));
    return !(d.isSyndicatedDuplicate || d.duplicateOf || d.wrongShow || d.wrongProduction || d.isNonReview || d.wrongAttribution);
  } catch { return false; }
}
const showDirs = listShowDirs(REVIEW_TEXTS_DIR, { skipHolding: true }).filter(d => {
  if (outsideFilter(d)) return false;
  return true;
});

for (const showId of showDirs) {
  const showDir = path.join(REVIEW_TEXTS_DIR, showId);
  const files = fs.readdirSync(showDir).filter(f => isReviewTextFile(f));

  for (const file of files) {
    // Skip AP's own files — we only want to catch non-AP outlets with AP content
    if (file.startsWith('ap--')) continue;
    // Skip already-flagged files
    const filePath = path.join(showDir, file);
    try {
      const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (data._apContentDetected === true && isStaleApMark(data, readPrimary(data.syndicatedPrimaryFile))) {
        console.log(`  AP mark is stale (the outlet's own review is stored now): ${showId}/${file}`);
        if (shouldSkipLockedEnrichment(data).skip) { lockedSkipCount++; continue; }
        apMarksCleared++;
        if (!DRY_RUN) {
          // false/null, not delete: the write guard puts back any key a write leaves out.
          Object.assign(data, { isSyndicatedDuplicate: false, syndicatedPrimaryFile: null, _apContentDetected: false });
          const scoredAt = Date.parse((data.llmMetadata || {}).scoredAt || '');
          if (!(scoredAt > Date.parse(data.textFetchedAt || ''))) markRescoreNeeded(data, 'scored while the file held AP text');
          const r = safeWriteReview(filePath, data);
          if (r.lockedSkipped) lockedSkipCount++;
          filesWritten++;
        }
        continue;
      }
      if (data.isSyndicatedDuplicate || data.duplicateOf || data.crossOutletDuplicate) continue;
      if (data.wrongShow || data.wrongProduction) continue;

      if (detectAPContent(data.fullText, data.url)) {
        // The AP row that carries this review for the show: a live one only (a
        // flagged ap-- file is not a primary). With none, the copy is still
        // excluded (AP's verdict under another outlet's name is the worse
        // error) and listed, so the missing AP row gets filed (BRO-5261).
        const apFile = files.find((f) => f.startsWith('ap--') && isLiveApPrimary(showDir, f));
        const apRef = apFile ? `${showId}/${apFile}` : null;
        if (!apRef) apWithoutPrimary.push(`${showId}/${file}`);

        console.log(`  AP content in non-AP file: ${showId}/${file}${apRef ? ' → primary: ' + apRef : ''}`);

        if (!DRY_RUN) {
          const skip = shouldSkipLockedEnrichment(data);
          if (skip.skip) {
            lockedSkipCount++;
          } else {
            data.isSyndicatedDuplicate = true;
            data.syndicatedPrimaryFile = apRef;
            data._apContentDetected = true;
            const r = safeWriteReview(filePath, data);
            if (r.lockedSkipped) lockedSkipCount++;
            filesWritten++;
          }
        }

        flagged.push({
          critic: 'AP wire',
          showId,
          primaryOutlet: 'ap',
          secondaryOutlet: file.split('--')[0],
          primaryFile: apFile || 'unknown',
          secondaryFile: file,
          similarity: 100,
          primaryScore: null,
          secondaryScore: null,
          scoreDiff: 0,
        });
        apFlagged++;
      }
    } catch { /* skip corrupt files */ }
  }
}
console.log(`AP content detected in ${apFlagged} non-AP files; ${apMarksCleared} stale AP mark(s) cleared`);
if (apWithoutPrimary.length) {
  console.log(`  ${apWithoutPrimary.length} AP cop${apWithoutPrimary.length === 1 ? 'y has' : 'ies have'} no live ap-- row on its show (excluded; file the AP review under the show to bring AP's verdict back):`);
  for (const f of apWithoutPrimary) console.log(`    - ${f}`);
}

// --- Results ---
console.log(`\n=== RESULTS ===`);
console.log(`New syndicated duplicates found: ${flagged.length}`);
console.log(`Already flagged: ${alreadyFlagged.length}`);
if (!DRY_RUN) console.log(`Files written: ${filesWritten}`);

if (flagged.length > 0) {
  console.log('\n--- Flagged ---');
  const byCritic = {};
  flagged.forEach(f => {
    if (!byCritic[f.critic]) byCritic[f.critic] = [];
    byCritic[f.critic].push(f);
  });

  for (const [critic, items] of Object.entries(byCritic).sort((a, b) => b[1].length - a[1].length)) {
    console.log(`\n  ${critic} (${items.length} syndicated):`);
    console.log(`    Pattern: keep ${items[0].primaryOutlet}, flag ${items[0].secondaryOutlet}`);
    if (VERBOSE) {
      items.forEach(f => {
        console.log(`    ${f.showId}: sim=${f.similarity}% scores=${f.primaryScore}/${f.secondaryScore} (diff=${f.scoreDiff})`);
      });
    } else {
      const avgSim = Math.round(items.reduce((s, f) => s + f.similarity, 0) / items.length);
      const avgDiff = (items.reduce((s, f) => s + f.scoreDiff, 0) / items.length).toFixed(1);
      console.log(`    Avg similarity: ${avgSim}% | Avg score diff: ${avgDiff} pts`);
    }
  }
}

// --- Score impact summary ---
if (flagged.length > 0) {
  const totalScoreDiff = flagged.reduce((s, f) => s + f.scoreDiff, 0);
  console.log('\n--- Score Impact ---');
  console.log(`Total pairs: ${flagged.length}`);
  console.log(`Avg score diff: ${(totalScoreDiff / flagged.length).toFixed(1)} pts`);
  console.log(`Same score: ${flagged.filter(f => f.scoreDiff === 0).length}`);
  console.log(`>5 pt diff: ${flagged.filter(f => f.scoreDiff > 5).length}`);
  console.log(`>10 pt diff: ${flagged.filter(f => f.scoreDiff > 10).length}`);
}

// --- Author mismatch scan ---
console.log('\n--- Author Mismatch Scan ---');
const BYLINE_PATTERNS = [
  // "By Name" as standalone line near start (not mid-sentence "by Name")
  { regex: /(?:^|\n)\s*(?:review )?by\s+([A-Z][a-z]{2,} [A-Z][a-z]{2,}(?:\s+[A-Z][a-z]{2,})?)\s*(?:\n|$|,|\|)/m, where: 'head' },
  // "Name is a critic/writer/editor/theater correspondent" at end
  { regex: /([A-Z][a-z]{2,} [A-Z][a-z]{2,}(?:\s+[A-Z][a-z]{2,})?)\s+is (?:a |an |the )?(?:theater |theatre |drama |entertainment )?(?:critic|writer|editor|reviewer|correspondent|columnist|contributor)\b/i, where: 'tail' },
  // "Reviewed by Name" as standalone pattern
  { regex: /\breviewed by\s+([A-Z][a-z]{2,} [A-Z][a-z]{2,}(?:\s+[A-Z][a-z]{2,})?)\s*(?:\n|$|\.)/i, where: 'tail' },
];

let mismatchCount = 0;
const mismatches = [];

for (const showId of showDirs) {
  const showDir = path.join(REVIEW_TEXTS_DIR, showId);
  const files = fs.readdirSync(showDir).filter(f => isReviewTextFile(f));

  for (const file of files) {
    const filePath = path.join(showDir, file);
    try {
      const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (!data.fullText || data.fullText.length < 100) continue;
      if (data.isSyndicatedDuplicate || data.duplicateOf || data.crossOutletDuplicate) continue;
      if (data.wrongShow || data.wrongProduction || data.isRoundupArticle) continue;

      // Extract critic name from filename
      const parts = file.replace('.json', '').split('--');
      if (parts.length < 2) continue;
      const fileCritic = parts[1].replace(/-/g, ' ').toLowerCase();
      if (fileCritic === 'unknown') continue;

      const head = data.fullText.slice(0, 300);
      const tail = data.fullText.slice(-500);

      for (const pattern of BYLINE_PATTERNS) {
        const textToCheck = pattern.where === 'head' ? head : pattern.where === 'tail' ? tail : data.fullText;
        const match = textToCheck.match(pattern.regex);
        if (!match) continue;

        const detectedAuthor = match[1].toLowerCase().trim();
        // Check if detected author matches file critic (fuzzy — first+last name, nickname tolerance)
        const detectedParts = detectedAuthor.split(/\s+/);
        const fileParts = fileCritic.split(/\s+/);
        const lastNameMatch = detectedParts[detectedParts.length - 1] === fileParts[fileParts.length - 1];
        const firstNameMatch = detectedParts[0] === fileParts[0];
        // Nickname tolerance: "steve" matches "steven", "vicki" matches "victoria", etc.
        const firstNameStartMatch = detectedParts[0].slice(0, 3) === fileParts[0].slice(0, 3);

        // Skip if any name part matches (exact or nickname prefix)
        if (lastNameMatch || firstNameMatch || (firstNameStartMatch && detectedParts[detectedParts.length - 1] === fileParts[fileParts.length - 1])) {
          continue; // Names match — not a mismatch
        }
        {
          mismatchCount++;
          mismatches.push({
            showId, file,
            fileCritic: parts[1],
            detectedAuthor: match[1],
            pattern: pattern.where,
          });
          if (VERBOSE) {
            console.log(`  MISMATCH: ${showId}/${file} — file says "${parts[1]}", text says "${match[1]}"`);
          }
          break; // One mismatch per file is enough
        }
      }
    } catch { /* skip */ }
  }
}

console.log(`Author mismatches found: ${mismatchCount}`);
if (mismatchCount > 0 && !VERBOSE) {
  console.log('  (run with --verbose to see details)');
  // Show first 10
  for (const m of mismatches.slice(0, 10)) {
    console.log(`  ${m.showId}/${m.file}: file="${m.fileCritic}" text="${m.detectedAuthor}"`);
  }
  if (mismatches.length > 10) console.log(`  ... and ${mismatches.length - 10} more`);
}

// --- Write audit report ---
const report = {
  generatedAt: new Date().toISOString(),
  runId: process.env.GITHUB_RUN_ID || null,
  runAttempt: process.env.GITHUB_RUN_ATTEMPT || null,
  fullScan: !SHOW_FILTER,
  dryRun: DRY_RUN,
  threshold: THRESHOLD,
  summary: {
    totalSyndicatedPairs: flagged.length + alreadyFlagged.length,
    newlyFlagged: flagged.length,
    alreadyFlagged: alreadyFlagged.length,
    criticsAffected: [...new Set(flagged.map(f => f.critic))].length,
    showsAffected: [...new Set(flagged.map(f => f.showId))].length,
    avgSimilarity: flagged.length ? Math.round(flagged.reduce((s, f) => s + f.similarity, 0) / flagged.length) : 0,
    avgScoreDiff: flagged.length ? parseFloat((flagged.reduce((s, f) => s + f.scoreDiff, 0) / flagged.length).toFixed(1)) : 0,
  },
  syndicationPairs: Object.entries(KNOWN_SYNDICATION).map(([critic, config]) => ({
    critic,
    primaryOutlet: config.primary,
    secondaryOutlets: config.secondary,
    count: flagged.filter(f => f.critic.toLowerCase() === critic || f.critic.toLowerCase() === `unknown (likely ${critic})`).length,
  })),
  flagged: flagged.sort((a, b) => a.critic.localeCompare(b.critic) || a.showId.localeCompare(b.showId)),
  authorMismatches: mismatches,
  sameOutletTwins: twinScan.findings,
};

if (!fs.existsSync(AUDIT_DIR)) fs.mkdirSync(AUDIT_DIR, { recursive: true });
const reportPath = path.join(AUDIT_DIR, 'syndicated-duplicates.json');
// A one-show run must not replace the whole-site report that apply-audit-flags reads.
if (!SHOW_FILTER) {
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');
  console.log(`\nAudit report: ${reportPath}`);
}
console.log(`[LOCKED-SKIP-COUNT] detect-syndicated-duplicates: ${lockedSkipCount}`);
console.log('\nDone.');
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
