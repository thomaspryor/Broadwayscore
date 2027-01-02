#!/usr/bin/env node
/**
 * audit-pull-quotes.js
 *
 * Two checks over the live corpus, both aimed at the class the owner reported
 * on 2026-08-01 (bad + missing pull quotes on new Broadway / West End shows):
 *
 *   1. QUALITY — every shipped pullQuote in reviews.json is run back through
 *      the hard guards in scripts/lib/pull-quote-guards.js. A hit means a bad
 *      quote is live right now: listing/credits chrome, a tag cloud, copyright
 *      furniture, a promo teaser, or a quote cut mid-word.
 *
 *   2. PARITY — re-runs the rebuild's finalizePullQuote() (via recoverableQuote)
 *      over each review-texts file and diffs the result against the shipped
 *      pullQuote. Shows what the NEXT rebuild will change, before it runs.
 *      (rebuild-all-reviews.js exports its pure helpers and executes nothing
 *      when required, so this reads only — it never writes reviews.json.)
 *
 * This is a read-only audit. It writes nothing except an optional report file.
 *
 * Run:
 *   node scripts/audit-pull-quotes.js                    # quality check, whole corpus
 *   node scripts/audit-pull-quotes.js --since=2026-01-01 # limit to recent shows
 *   node scripts/audit-pull-quotes.js --parity           # + re-run selection and diff
 *   node scripts/audit-pull-quotes.js --show=<id>        # single show
 *   node scripts/audit-pull-quotes.js --fail-on-hit      # exit 1 if quality hits
 *   node scripts/audit-pull-quotes.js --json=<path>      # write a report file
 */

'use strict';

require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
const fs = require('fs');
const { assertReviewTextCorpus, exitIfCorpusNotScanned } = require('./lib/corpus-scan-guard');
const path = require('path');

// --help must be handled before anything reads data (CLAUDE.md / task #498).
function hasHelpFlag(argv) {
  return argv.includes('--help') || argv.includes('-h');
}
if (hasHelpFlag(process.argv.slice(2))) {
  console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(2, 27).join('\n').replace(/^ \* ?/gm, ''));
  process.exit(0);
}

const {
  hasListingChrome,
  CREDITS_HEADER_RE,
  isTagCloudExcerpt,
  isMidWordTruncation,
  hasCopyrightChrome,
  isPromoTeaser,
  isInternalNote,
  PUNCT_FRAGMENT_START_RE,
  PAREN_ASIDE_START_RE,
} = require('./lib/pull-quote-guards');

// audit-chrome-pullquotes.js shipped its CHROME_PREFIX_PATTERNS as a "CI guard"
// but nothing ever invoked it — `grep -rn audit-chrome-pullquotes .github scripts`
// finds only its own file. Its patterns (leading "Review:", "By Firstname
// Lastname", "Photo:", venue+address) are good and tested, so consume them here
// rather than leave a second detector rotting unrun.
const { isChromePrefix } = require('./audit-chrome-pullquotes');
const { generateReviewFilename, normalizeOutlet, areCriticsSimilar } = require('./lib/review-normalization');
const { canonicalReviewUrl } = require('./lib/review-url-clusters');

const ROOT = path.join(__dirname, '..');
const REVIEWS_FILE = process.env.REVIEWS_FILE || path.join(ROOT, 'data', 'reviews.json');
const SHOWS_FILE = process.env.SHOWS_FILE || path.join(ROOT, 'data', 'shows.json');
const REVIEW_TEXTS_DIR = process.env.REVIEW_TEXTS_DIR || path.join(ROOT, 'data', 'review-texts');

function arg(name) {
  const hit = process.argv.slice(2).find(a => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
}

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

/**
 * Which hard guard, if any, does this shipped quote trip?
 * `sources` are the texts available for the mid-word-truncation evidence check.
 */
function classifyBadQuote(quote, sources) {
  if (typeof quote !== 'string' || !quote.trim()) return null;
  if (isInternalNote(quote)) return 'internal-note';
  if (hasCopyrightChrome(quote)) return 'copyright-chrome';
  if (isPromoTeaser(quote)) return 'promo-teaser';
  if (isChromePrefix(quote)) return 'chrome-prefix';
  if (hasListingChrome(quote)) return 'listing-chrome';
  if (CREDITS_HEADER_RE.test(String(quote).trim())) return 'credits-header';
  if (isTagCloudExcerpt(quote)) return 'tag-cloud';
  if (isMidWordTruncation(quote, sources)) return 'mid-word-truncation';
  // A quote that opens on a stray , ; or : (split at a "!" inside a title).
  if (PUNCT_FRAGMENT_START_RE.test(quote)) return 'punctuation-start-fragment';
  // A quote that opens on a parenthetical aside or photo credit.
  if (PAREN_ASIDE_START_RE.test(quote)) return 'parenthetical-start';
  // A quote whose first quote mark is a closing \u201d: it opens inside a quotation, or lost the opening mark of a
  // title (\u201c13\u201d ... shipped as 13\u201d ..., 2026-12-09). A straight " first (mixed typography) is not flagged.
  if (/^[^"\u201c\u201d]*\u201d/.test(quote)) return 'starts-inside-quotation';
  // BRO-9060: a short sentence that ends on a bare "that" points at a sentence the quote does not carry
  // ("The Conversation does not entirely avoid that." shipped as the NYT quote). "than that" / "like that" are verdicts.
  if (isDanglingReference(quote)) return 'dangling-reference';
  return null;
}

function isDanglingReference(quote) {
  const t = String(quote).trim().replace(/[\u201d"']+$/, '');
  if (!/[.!]$/.test(t) || t.split(/\s+/).length > 9) return false;
  // more than one sentence: not a lone pointer (title abbreviations like "Mr. Baker" do not end a sentence)
  if (/[.!?]\s+\S/.test(t.slice(0, -1).replace(/\b(Mr|Mrs|Ms|Dr|St|Jr|Sr)\./g, '$1'))) return false;
  // endorsement idioms read as a complete verdict ("Hard to argue with that.", "I'd pay for that.")
  if (/\b(argue with|pay for|drink to|bet on|say about|agree with)\s+that[.!]$/i.test(t)) return false;
  const m = /(?:^|\s)(\S+)\s+that[.!]$/i.exec(t);
  return Boolean(m) && !/^(than|like|as|all|just)$/i.test(m[1]);
}

function sourcesForReview(data) {
  if (!data) return [];
  return [
    data.fullText,
    ...((data.llmScore && data.llmScore.keyPhrases) || []).map(p => p && p.quote).filter(Boolean),
    data.llmScore && data.llmScore.keyQuote,
    data.llmPullQuote,
    data.showScoreExcerpt,
    data.bwwExcerpt,
    data.nycTheatreExcerpt,
    data.stagedoorExcerpt,
    data.dtliExcerpt,
    data.theatreReviewsExcerpt,
    data.westEndTheatreExcerpt,
    data.lboRoundupExcerpt,
  ].filter(t => typeof t === 'string' && t);
}

/**
 * Which review-texts file did this reviews.json record come from?
 *
 * A show directory can hold several files for the same outlet (a critic
 * reviewed a return/transfer production, or a byline was later corrected).
 * Their `data.criticName` fields can end up identical even though the files
 * are for different reviews — a later correction rewrites the JSON's
 * criticName but not the filename it was originally written under (BRO-180:
 * hamlet-off-broadway-2026/nytg had two files both stamped "Austin Fimmano",
 * one of them for a different Hamlet production entirely). Loosely scanning
 * by `data.criticName` then picks whichever file sorts first, at random with
 * respect to which review it's actually for.
 *
 * Borrows findExistingReviewFile()'s identity signals from
 * scripts/lib/review-normalization.js (the write-time resolver this audit
 * should agree with) rather than inventing unrelated ones, in an order
 * tuned for THIS question — "which file is record r's own source" — which
 * findExistingReviewFile doesn't answer (its question is "does an existing
 * file already represent this INCOMING scrape", so on a shared-URL cluster
 * it picks a merge target; here we know r's criticName and need the file
 * that specific value came from). URL first, but ONLY when unambiguous: a
 * URL identifies one page, but pride-west-end-2026/standard has three
 * files sharing one identical URL (a stale mis-scrape sitting next to its
 * later correction, never cleaned up) — there it's the exact-FILENAME
 * match, not the URL, that lands on the file whose name matches r's
 * criticName. Exact filename is next (BRO-180's own case: the file this
 * record would be written to today). Fuzzy same-outlet criticName match
 * (areCriticsSimilar, the resolver's own aliasing) comes after — it
 * tolerates a critic-name normalization table that changes over time in a
 * way an exact-filename recomputation can't. Every pass above skips
 * wrongProduction/duplicateOf files, like the resolver does. Only the
 * original loose outletId+criticName scan remains as a last resort, so a
 * show whose only candidate is itself exclusion-flagged still returns
 * something rather than nothing (matching this function's pre-BRO-180
 * behavior).
 */
function fileForReview(texts, r) {
  const normalizedOutlet = normalizeOutlet(r.outletId);
  const notExcluded = (data) => data && !data.wrongProduction && !data.duplicateOf;
  const sameOutlet = (file, data) => normalizeOutlet(data.outletId || file.split('--')[0]) === normalizedOutlet;

  if (r.url) {
    const canonUrl = canonicalReviewUrl(r.url);
    if (canonUrl) {
      const urlMatches = texts.filter(({ file, data }) => notExcluded(data) && data.url
        && sameOutlet(file, data) && canonicalReviewUrl(data.url) === canonUrl);
      if (urlMatches.length === 1) return urlMatches[0];
    }
  }

  const expectedFile = generateReviewFilename(r.outletId, r.criticName);
  const exact = texts.find(({ file, data }) => file === expectedFile && notExcluded(data));
  if (exact) return exact;

  const byCritic = texts.find(({ file, data }) => notExcluded(data) && sameOutlet(file, data)
    && (!r.criticName || !data.criticName || data.criticName === r.criticName || areCriticsSimilar(r.criticName, data.criticName)));
  if (byCritic) return byCritic;

  return texts.find(({ data }) => data.outletId === r.outletId
    && (!r.criticName || !data.criticName || data.criticName === r.criticName));
}

/** Load every review-texts JSON for a show, keyed by outletId. */
function loadShowTexts(showId, reviewTextsDir) {
  const dir = path.join(reviewTextsDir || REVIEW_TEXTS_DIR, showId);
  const out = [];
  let files;
  try {
    files = fs.readdirSync(dir).filter(f => f.endsWith('.json'));
  } catch {
    return out;
  }
  for (const f of files) {
    try {
      const d = readJson(path.join(dir, f));
      if (d && typeof d === 'object') out.push({ file: f, data: d });
    } catch { /* unreadable file — the rebuild reports these separately */ }
  }
  return out;
}

/**
 * The corpus-wide quality scan, extracted so a test can require() it
 * directly instead of re-implementing the guard-check loop (CLAUDE.md
 * rule 15). Same logic main() runs; main() below is a thin CLI wrapper.
 *
 * `textsByShow` is an optional shared cache (showId -> loadShowTexts result).
 * main()'s --parity path needs the same per-show file listing this function
 * does; passing its map in means a show's review-texts directory is only
 * read from disk once per run, not once for quality and again for parity.
 */
function findBadPullQuotes(reviews, reviewTextsDir, textsByShow = new Map()) {
  function textsFor(showId) {
    if (!textsByShow.has(showId)) textsByShow.set(showId, loadShowTexts(showId, reviewTextsDir));
    return textsByShow.get(showId);
  }
  const badQuotes = [];
  for (const r of reviews) {
    if (!r.pullQuote) continue;
    const entry = fileForReview(textsFor(r.showId), r);
    const reason = classifyBadQuote(r.pullQuote, sourcesForReview(entry && entry.data));
    if (reason) {
      badQuotes.push({
        showId: r.showId, outletId: r.outletId, criticName: r.criticName,
        reason, url: r.url, pullQuote: r.pullQuote.slice(0, 200),
      });
    }
  }
  return badQuotes;
}

function main() {
  try { assertReviewTextCorpus(REVIEW_TEXTS_DIR); } catch (err) { exitIfCorpusNotScanned(err); }

  const since = arg('since');
  const onlyShow = arg('show');
  const doParity = process.argv.includes('--parity');
  const failOnHit = process.argv.includes('--fail-on-hit');
  const jsonOut = arg('json');

  const shows = readJson(SHOWS_FILE).shows || [];
  const reviews = readJson(REVIEWS_FILE).reviews || [];

  let inScope = new Set(shows.map(s => s.id));
  if (since) {
    inScope = new Set(shows.filter(s => {
      const d = s.openingDate || s.previewsStartDate;
      return d && d >= since;
    }).map(s => s.id));
  }
  if (onlyShow) inScope = new Set([onlyShow]);

  const scoped = reviews.filter(r => inScope.has(r.showId));
  console.log(`audit-pull-quotes: ${scoped.length} reviews across ${inScope.size} show(s)${since ? ` (opened >= ${since})` : ''}`);

  // Index review-texts per show once — shared between the quality scan below
  // and the parity loop further down, so each show's directory is only read
  // from disk once per run.
  const textsByShow = new Map();
  function textsFor(showId) {
    if (!textsByShow.has(showId)) textsByShow.set(showId, loadShowTexts(showId));
    return textsByShow.get(showId);
  }
  // --- 1. QUALITY ---------------------------------------------------------
  const badQuotes = findBadPullQuotes(scoped, REVIEW_TEXTS_DIR, textsByShow);

  console.log(`\n[quality] ${badQuotes.length} shipped pull quote(s) trip a hard guard`);
  const byReason = {};
  for (const b of badQuotes) (byReason[b.reason] = byReason[b.reason] || []).push(b);
  for (const [reason, list] of Object.entries(byReason).sort((a, b) => b[1].length - a[1].length)) {
    console.log(`  ${String(list.length).padStart(4)} ${reason}`);
    for (const b of list.slice(0, 5)) {
      console.log(`       ${b.showId} / ${b.outletId}: ${JSON.stringify(b.pullQuote.slice(0, 110))}`);
    }
    if (list.length > 5) console.log(`       ... and ${list.length - 5} more`);
  }

  // --- 2. PARITY ----------------------------------------------------------
  let parity = null;
  if (doParity) {
    // Requiring rebuild-all-reviews.js runs NOTHING (top-level return guard);
    // it only hands back the pure excerpt helpers.
    const { recoverableQuote } = require('./backfill-missing-pullquotes.js');
    const titleById = new Map(shows.map(s => [s.id, s.title]));
    const statusById = new Map(shows.map(s => [s.id, s.status]));
    const showById = new Map(shows.map(s => [s.id, s]));

    const changes = { filled: [], cleared: [], changed: [], same: 0, skipped: 0 };
    for (const r of scoped) {
      const entry = fileForReview(textsFor(r.showId), r);
      if (!entry) { changes.skipped++; continue; }
      let next;
      try {
        next = recoverableQuote(entry.data, titleById.get(r.showId), statusById.get(r.showId), { show: showById.get(r.showId), filePath: path.join(REVIEW_TEXTS_DIR, r.showId, entry.file) }, r.assignedScore);
      } catch (e) {
        changes.skipped++;
        continue;
      }
      const before = r.pullQuote || null;
      const after = next || null;
      if (before === after) { changes.same++; continue; }
      const rec = {
        showId: r.showId, outletId: r.outletId, criticName: r.criticName,
        before: before && before.slice(0, 200),
        after: after && after.slice(0, 200),
      };
      if (!before && after) changes.filled.push(rec);
      else if (before && !after) changes.cleared.push(rec);
      else changes.changed.push(rec);
    }

    parity = changes;
    console.log(`\n[parity] next rebuild would: fill ${changes.filled.length}, clear ${changes.cleared.length}, change ${changes.changed.length} (unchanged ${changes.same}, no-file ${changes.skipped})`);
    for (const [label, list] of [['FILLED', changes.filled], ['CLEARED', changes.cleared], ['CHANGED', changes.changed]]) {
      if (!list.length) continue;
      console.log(`\n  --- ${label} (${list.length}) ---`);
      for (const c of list.slice(0, 25)) {
        console.log(`  ${c.showId} / ${c.outletId}`);
        console.log(`    before: ${JSON.stringify(c.before)}`);
        console.log(`    after:  ${JSON.stringify(c.after)}`);
      }
      if (list.length > 25) console.log(`  ... and ${list.length - 25} more`);
    }
  }

  if (jsonOut) {
    fs.writeFileSync(jsonOut, JSON.stringify({
      scannedReviews: scoped.length,
      scannedShows: inScope.size,
      since: since || null,
      badQuotes,
      parity,
    }, null, 2));
    console.log(`\nreport → ${jsonOut}`);
  }

  return failOnHit && badQuotes.length ? 1 : 0;
}

if (require.main === module) {
  process.exit(main());
}

module.exports = { classifyBadQuote, sourcesForReview, findBadPullQuotes, loadShowTexts, fileForReview, hasHelpFlag };
