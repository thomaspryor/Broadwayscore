#!/usr/bin/env node
/**
 * fix-circular-duplicate-pairs.js
 *
 * Repairs the circular-duplicateOf class: fileA.duplicateOf=fileB AND
 * fileB.duplicateOf=fileA in the same show dir. A 2-cycle makes the rebuild
 * exclude BOTH files (each is "a duplicate of the other"), so the review
 * vanishes from the site with no alarm. A repo-wide sweep on 2026-07-11 found
 * 242 such pairs (~150 shows) — including open shows (proof-2026 ×8,
 * war-horse-west-end-2026 ×7, cats-the-jellicle-ball-2026 ×7).
 *
 * Typical shape: a real-byline file + a scraper-invented "unknown"/misspelled
 * sibling for the SAME url, cross-marked at write time by review-write-guard's
 * URL-collision detector (duplicateReason "url-collision-detected-at-write").
 * Root cause: the write-guard auto-clears SELF-referential duplicateOf but had
 * no A↔B cycle detection (now added — see review-write-guard.js
 * wouldFormDuplicateCycle).
 *
 * Repair: pick ONE canonical per pair, clear ONLY the canonical's
 * duplicateOf + duplicateReason (and stamp duplicateClearReason — the
 * push-restore breadcrumb exception, review-write-guard.js:251, without which
 * the CI push action reverts the clear). The loser keeps pointing at the
 * canonical (already true in a 2-cycle); if it points elsewhere we repoint it.
 *
 * Canonical choice — INCLUDABILITY-FIRST (chooseCanonicalForRebuild):
 *  -1. CROSS-MARKET EXCLUSION (dominant, above rebuild-truth) — a member whose
 *      publishDate clusters with a same-title SIBLING production's opening (≤30d)
 *      but is far (>180d) from its OWN show's opening is class-A contaminated
 *      (the exact audit-review-contamination.js strict-A predicate, shared via
 *      scripts/lib/cross-market-contamination.js). Such a member LOOKS includable
 *      but belongs to the sibling run, so it must NEVER be canonicalized. Mutual
 *      pairs share a URL + publishDate, so this is usually symmetric: BOTH class-A
 *      → the pair is skipped (2-cycle left intact, both stay suppressed — the safe
 *      outcome, and audit-review-contamination --gate stays green because a set
 *      duplicateOf counts as alreadyFlagged). One-sided → the clean member wins.
 *      Without this, fix-circular canonicalized a Stagedoor excerpt dated on a
 *      Broadway sibling's opening and reddened main on 2026-07-12.
 *   0. REBUILD TRUTH — if, with duplicateOf cleared, exactly ONE member would be
 *      includable-for-rebuild (isIncludableForRebuild + scoreable), that member
 *      is canonical. This is dominant and non-negotiable: it is the ONLY choice
 *      that never removes a currently-live review. A pure byline-first rule
 *      regresses 21/242 pairs because scraper-invented "named" bylines
 *      (paul-raven, sarah-crompton, nick-curtis — recurring across unrelated
 *      shows as wrongProduction junk) are NOT includable, so preferring them
 *      kills the real live "unknown" review. Measured on the 2026-07-11 corpus:
 *      includability-first → 0 regressions, +13 recovered, 52 double-counts
 *      collapsed; byline-first → 21 regressions.
 *   When both-or-neither member would be live, fall back to chooseCanonical:
 *   1. BYLINE — a named human beats "unknown"/staff/outlet-name/empty, and a
 *      correctly-spelled byline beats a near-misspelling sibling (Levenshtein ≤ 2),
 *      then byline ATTESTATION — is the name actually printed in its own text.
 *   2. TEXT QUALITY (BRO-3570) — empty fullText loses to a non-empty sibling;
 *      a fullText that visibly cuts off ("...") right where a decent-length
 *      chunk it shares VERBATIM with the sibling ends, while the sibling
 *      continues past that point, is a truncated preview of the sibling's
 *      fuller capture and loses. Ranked above score richness/age for the same
 *      reason attestation is: those measure how much PROCESSING a record
 *      received, not whether it is a complete, real capture — a paywall
 *      preview can carry its own (wrong) score. king-kong-2018's WSJ pair had
 *      a misattributed byline on a soft-paywall preview that beat the real,
 *      fuller review purely on the AGE tiebreak because byline/score both
 *      tied and nothing checked whether either side was actually complete.
 *   3. SCORE RICHNESS — more score signals (llm/assigned/human/…) wins.
 *   4. AGE — older publishDate wins.
 *   5. Filename — deterministic final tiebreak.
 *
 * NOTE: the rebuild already has circular-duplicate recovery (review-guards.js
 * BUG F, 2026-05-27) that surfaces one side of MOST pairs — so the true corpus
 * shape is NOT "242 suppressed reviews" but ~52 DOUBLE-COUNTED (both sides live
 * with the same url — distorting composite scores), ~68 wrongProduction/stub
 * noise correctly excluded, ~122 already single-live, and ~13 genuinely
 * suppressed. This repair collapses every pair to exactly one canonical: it
 * de-duplicates the 52, recovers the 13, and leaves the rest correct.
 *
 * CRITICAL: these pairs share an IDENTICAL url, so a plain safeWriteReview()
 * would re-fire the URL-collision detector and immediately re-mark the cleared
 * canonical as a duplicate. The canonical MUST be written with force:true to
 * bypass that block. LOAD-MODIFY-SAVE the full object — never copy one file's
 * fields onto another (a copy-over destroyed ensemble scores on JCS 2026-07-11).
 *
 * Usage:
 *   node scripts/fix-circular-duplicate-pairs.js            # report (exit 1 if any)
 *   node scripts/fix-circular-duplicate-pairs.js --json     # JSON report
 *   node scripts/fix-circular-duplicate-pairs.js --fix      # repair in place
 *   REVIEW_TEXTS_DIR=/path node scripts/... --fix           # target a clone
 *
 * Exit codes: 0 = no pairs (report) / repaired (--fix); 1 = pairs found (report).
 */

const { isReviewTextFile } = require('./lib/review-text-sidecars');
const fs = require('fs');
const path = require('path');
const { safeWriteReview } = require('./lib/review-write-guard');
const { isIncludableForRebuild } = require('./lib/review-guards');
const { parseDate } = require('./lib/date-utils');
const { classifyClassAContamination, buildSiblingOpeningsMap } = require('./lib/cross-market-contamination');
const { isPlaceholderRecord } = require('./lib/placeholder-byline');
const { loadOutletRegistry } = require('./lib/review-normalization');
const { foldDiacritics } = require('./lib/title-match');
const { canRepairCircularPair } = require('./lib/approved-fix-writer-guards');

/**
 * outlet-registry.json's outlets[outletId].defaultCritic, or null. Some solo
 * review sites are named after their one real critic (carole-di-tosti,
 * carey-purcell, oscar-e-moore — displayName === defaultCritic), so this is
 * the authoritative override isPlaceholderByline needs to NOT flag those as
 * placeholders. loadOutletRegistry() already fails soft (returns null, warns)
 * when the registry file is unavailable — this stays consistent with that.
 */
function _defaultCriticFor(outletId) {
  if (!outletId) return null;
  const registry = loadOutletRegistry();
  return (registry && registry.outlets && registry.outlets[outletId] && registry.outlets[outletId].defaultCritic) || null;
}

const { hasHelpFlag } = require('./lib/cli-help.js');
const { isBylineAttestedInText, normalizeForAttestation } = require('./lib/byline-attestation');

const USAGE = `fix-circular-duplicate-pairs.js — Repairs the circular-duplicateOf class: fileA.duplicateOf=fileB AND.

Usage:
  node scripts/fix-circular-duplicate-pairs.js [options]
  node scripts/fix-circular-duplicate-pairs.js --help, -h    print this usage and exit
`;
const REVIEW_TEXTS_DIR = process.env.REVIEW_TEXTS_DIR || path.join(__dirname, '..', 'data', 'review-texts');

const args = process.argv.slice(2);
const FIX = args.includes('--fix');
const JSON_OUT = args.includes('--json');
const GATE = args.includes('--gate');

// CI floor: the write-guard now refuses to form new 2-cycles (review-write-guard.js
// wouldFormDuplicateCycle), so steady state is 0. But review-texts is a separate
// private repo that data bots mutate every ~2min, and a legacy pointer can appear
// in the window before the daily self-heal (fix-circular-duplicate-pairs.yml --fix)
// clears it. Mirroring audit-duplicate-of-url-mismatch.js's --gate: single-pair
// drift is auto-healable and must NOT red an unrelated code push; only a SPIKE
// (producer regression re-forming cycles at scale) blocks the trunk.
const GATE_FLOOR = 10;

// Bylines that carry no human identity — an "unknown" for canonical-choice
// purposes. Kept lowercase; compared against the slug after `outlet--`.
const UNKNOWN_SLUGS = new Set([
  'unknown', 'staff', 'editor', 'editors', 'news-desk', 'newsdesk',
  'bww-news-desk', 'admin', 'contributor', 'guest', 'anonymous', 'team',
]);

/** The byline slug from a review filename: `outlet--first-last.json` -> `first-last`. */
function bylineSlug(name) {
  const base = name.replace(/\.json$/i, '');
  const idx = base.indexOf('--');
  return idx === -1 ? '' : base.slice(idx + 2);
}

/** The outlet slug from a review filename: `outlet--first-last.json` -> `outlet`. */
function outletSlug(name) {
  const base = name.replace(/\.json$/i, '');
  const idx = base.indexOf('--');
  return idx === -1 ? base : base.slice(0, idx);
}

/**
 * True when a byline slug carries no human identity: empty, a known
 * placeholder, purely numeric, or identical to the outlet name
 * (broadwayworld--broadwayworld).
 */
function isUnknownByline(slug, outlet) {
  if (!slug) return true;
  const s = slug.toLowerCase();
  if (UNKNOWN_SLUGS.has(s)) return true;
  if (/^\d+$/.test(s)) return true;
  if (outlet && s === outlet.toLowerCase()) return true;
  return false;
}

/** Classic Levenshtein edit distance (small strings; iterative DP). */
function levenshtein(a, b) {
  a = a || ''; b = b || '';
  if (a === b) return 0;
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    let cur = [i];
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    prev = cur;
  }
  return prev[n];
}

/**
 * True when `text` visibly cuts off mid-capture ("..."/"…") right after a
 * decent-length chunk that also appears VERBATIM inside `otherText`, with
 * `otherText` continuing past that same point — i.e. `text` is a truncated
 * preview of the same article `otherText` captured more completely (BRO-3570:
 * WSJ's soft-paywall preview truncates the review mid-sentence while a fuller
 * capture at the same URL continues past the exact cutoff).
 *
 * Deliberately narrow, PURE text comparison — no keyword/outlet matching, so
 * it never touches the general-purpose paywall/garbage classifiers in
 * content-quality.js (those flagged real, complete WSJ captures as garbage in
 * testing here, because WSJ's browser-update/nav chrome is identical on real
 * and truncated captures alike — the chrome doesn't distinguish them, only
 * completeness of the ARTICLE does). A verbatim 60+ char run immediately
 * before a real cutoff, with enough distinct words to rule out a repeated
 * nav-chrome fragment ("Most Popular Videos" blocks repeat 2-3 short phrases
 * over and over — see king-kong-2018/wsj--charles-isherwood.json), is strong,
 * low-false-positive evidence: two independently-written reviews at the same
 * URL essentially never share a run this long and this varied, so this only
 * fires on two captures of the SAME article.
 *
 * Residual false-positive risk this does NOT fully close (Codex adversarial
 * review, 2026-09-16): two captures could each independently quote the same
 * long dialogue/pull-quote ending in an ellipsis with real continuation on
 * both sides. The caller (chooseCanonical) is what makes that safe — it only
 * demotes when EXACTLY ONE direction trips this function, so a mutual match
 * is inconclusive and falls through rather than always demoting one side.
 */
function isTruncatedPreviewOf(text, otherText) {
  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const t = norm(text);
  const other = norm(otherText);
  if (!t || !other) return false;
  const MIN_CHUNK = 60;
  const MAX_CHUNK = 500;
  const MIN_DISTINCT_WORDS = 8;
  const distinctWordCount = (s) => new Set(
    foldDiacritics(s.toLowerCase()).replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w.length > 3),
  ).size;
  const cutoffRe = /\.{2,}|…+/g;
  let m;
  while ((m = cutoffRe.exec(t))) {
    // Shrink the window from the front (anchored at the cutoff) until it
    // matches — a fixed-size window would fail whenever the preamble before
    // the shared review text is a different length than in `otherText` (a
    // different chrome/masthead/photo-caption block precedes the same
    // article on each capture).
    for (let len = Math.min(MAX_CHUNK, m.index); len >= MIN_CHUNK; len -= 20) {
      const chunk = t.slice(m.index - len, m.index).trim();
      if (chunk.length < MIN_CHUNK) continue;
      if (distinctWordCount(chunk) < MIN_DISTINCT_WORDS) continue;
      const idx = other.indexOf(chunk);
      if (idx !== -1 && (other.length - (idx + chunk.length)) > 40) return true;
    }
  }
  return false;
}

/**
 * Was this record's byline set by the legacy LLM web-search step? Its creating
 * `source` is 'web-search' (aggregator sources merged in later do not vouch for
 * the name it chose). Deliberately not the SERP sources: those read the byline
 * off the page, and the 355/896 evidence is about web-search alone. Pure.
 */
function isWebSearchByline(d) {
  return !!d && d.source === 'web-search';
}

/** Count the distinct score signals present on a review record. */
function scoreSignals(d) {
  if (!d) return [];
  const sig = [];
  if (d.assignedScore != null) sig.push('assignedScore');
  if (d.llmScore) sig.push('llmScore');
  if (d.humanReviewScore != null) sig.push('humanReviewScore');
  if (d.adjudicatedScore != null) sig.push('adjudicatedScore');
  if (d.originalScore != null) sig.push('originalScore');
  if (d.aggregatorStars != null) sig.push('aggregatorStars');
  return sig;
}

/** A record is "scoreable" (recovery-relevant) if it carries any score signal. */
function isScoreable(d) {
  return scoreSignals(d).length > 0;
}

/** Parse a publishDate/parsedDate into a comparable epoch, or +Infinity if absent/unparseable. */
function dateEpoch(d) {
  const raw = d && (d.publishDate || d.parsedDate);
  if (!raw) return Infinity;
  const t = Date.parse(raw);
  return Number.isFinite(t) ? t : Infinity;
}

/**
 * Year of a dated url PATH (/2024/dec/17/, /2013/01/31/), else null. Year,
 * month and day segments are all required, so a bare /2024/ or /2024/10/ (an
 * id, an archive bucket) is not a date; the query string and fragment are
 * never read.
 */
function datedPathUrlYear(url) {
  let pathname;
  try { pathname = new URL(String(url || '')).pathname; } catch { return null; }
  const m = /\/((?:19|20)\d{2})\/(?:0?[1-9]|1[0-2]|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\/(?:0?[1-9]|[12]\d|3[01])(?:\/|$)/i.exec(pathname);
  return m ? parseInt(m[1], 10) : null;
}

/**
 * |publishDate year - urlYear|, or null. The year is read as the 4-digit year
 * written in publishDate itself: Date.parse would invent one for "December 17"
 * (2001) and shifts "January 1, 2021" into 2020 east of UTC.
 */
function publishYearOffset(d, urlYear) {
  const m = /\b((?:19|20)\d{2})\b/.exec(String((d && d.publishDate) || ''));
  return m ? Math.abs(parseInt(m[1], 10) - urlYear) : null;
}

/**
 * Choose the canonical member of a mutual duplicateOf pair. PURE — no I/O.
 * Returns { canonical, loser, reason } where canonical/loser are filenames.
 *
 * @param {string} aName filename A
 * @param {object} aData parsed record A
 * @param {string} bName filename B
 * @param {object} bData parsed record B
 */
function chooseCanonical(aName, aData, bName, bData) {
  const aScoreable = isScoreable(aData);
  const bScoreable = isScoreable(bData);

  // 1. Recovery guard: an unscoreable canonical recovers nothing.
  if (aScoreable && !bScoreable) return pick(aName, bName, 'recovery: only this member is scoreable');
  if (bScoreable && !aScoreable) return pick(bName, aName, 'recovery: only this member is scoreable');

  // 2. Byline quality. Two independent checks, either one enough to flag a
  // placeholder: the filename-slug comparison (isUnknownByline, outletId vs
  // filename byline slug) and the data-field comparison (isPlaceholderByline,
  // criticName vs outlet DISPLAY name). The two can disagree — a file named
  // `times-uk--the-times.json` has slug "the-times" vs outletSlug "times-uk"
  // (never equal), while its criticName "The Times" equals its outlet display
  // name "The Times (UK)" (placeholder). Card #1907: relying on the slug check
  // alone let that exact shape survive as canonical.
  //
  // The data-field check (isPlaceholderRecord, scripts/lib/placeholder-byline.js)
  // only fires when criticName is ACTUALLY PRESENT on the record — a record
  // with no criticName field at all (byline identity conveyed only by the
  // filename, e.g. every real corpus review) falls back to the slug check
  // alone. It also honors outlet-registry.json's defaultCritic override, so a
  // self-branded solo critic (carole-di-tosti, carey-purcell, oscar-e-moore —
  // outlet displayName === defaultCritic) is never wrongly flagged just
  // because their real name happens to equal their outlet's name.
  const aOutlet = outletSlug(aName), bOutlet = outletSlug(bName);
  const aSlug = bylineSlug(aName), bSlug = bylineSlug(bName);
  const aUnknown = isUnknownByline(aSlug, aOutlet) || isPlaceholderRecord(aData, { defaultCritic: _defaultCriticFor(aData && aData.outletId) });
  const bUnknown = isUnknownByline(bSlug, bOutlet) || isPlaceholderRecord(bData, { defaultCritic: _defaultCriticFor(bData && bData.outletId) });
  if (!aUnknown && bUnknown) return pick(aName, bName, 'byline: named human beats unknown/placeholder');
  if (!bUnknown && aUnknown) return pick(bName, aName, 'byline: named human beats unknown/placeholder');

  // 2b. Both named: a near-misspelling of the sibling loses to the correct
  // spelling. We can't consult a dictionary, so the more-substantive spelling
  // (richer score, else longer, else older) is treated as correct. Only engages
  // when the two slugs are close (edit distance ≤ 2) — genuinely different
  // critics on one URL fall through to the score/age tiebreak below.
  if (!aUnknown && !bUnknown && aSlug !== bSlug && levenshtein(aSlug, bSlug) <= 2) {
    const aRich = scoreSignals(aData).length, bRich = scoreSignals(bData).length;
    if (aRich !== bRich) {
      return aRich > bRich
        ? pick(aName, bName, 'byline: near-misspelling sibling, richer-scored spelling wins')
        : pick(bName, aName, 'byline: near-misspelling sibling, richer-scored spelling wins');
    }
    if (aSlug.length !== bSlug.length) {
      return aSlug.length > bSlug.length
        ? pick(aName, bName, 'byline: near-misspelling sibling, longer spelling wins')
        : pick(bName, aName, 'byline: near-misspelling sibling, longer spelling wins');
    }
  }

  // 2c. Byline attestation — is the name actually printed as a byline?
  // Two genuinely-different named bylines on ONE url means at least one was
  // invented by a scraper, and the article itself says which. Ranked above
  // score richness and age because those measure how much PROCESSING a record
  // received, not whether its byline is real: on Safe House the phantom
  // "Scott Bennett" record was scored just as richly as the true "Victor Gluck"
  // one, so everything below tied and filename order crowned the phantom
  // (BRO-3247).
  //
  // TWO CONDITIONS, deliberately asymmetric — the loser here gets duplicateOf
  // written on it by dedupe-same-url-bylines.js and DISAPPEARS from the site,
  // so the bar to demote is higher than the bar to promote:
  //   WIN:  the winner's byline is printed in its OWN text.
  //   LOSE: the loser's byline appears in NEITHER text, not even as a bare
  //         mention.
  // The second condition is what makes a truncated real review safe (Codex
  // adversarial review, 2026-09-15). Extraction regularly drops the header of
  // one copy while the sibling keeps the full article — dedupe accepts such
  // truncated subsets as cohesive (dedupe-same-url-bylines.js:188). Without it,
  // a real critic whose own copy lost its byline line would be demoted in
  // favour of a site-wide editor credit ("by <Editor>, Editor-in-Chief") that
  // theaterscene.net and others print on pages someone else wrote. Requiring
  // the loser to be absent from BOTH texts means a byline that is real — and
  // therefore printed in the fuller copy — can never be suppressed this way.
  // Absent from both copies of the same article is the only state that
  // actually evidences invention.
  const _aText = (aData && aData.fullText) || '';
  const _bText = (bData && bData.fullText) || '';
  const _bothTexts = `${_aText}\n${_bText}`;
  // Promotion evidence: judged per-file. A shared blob would let one file's
  // editor credit attest the OTHER file's invented byline. This does NOT make
  // the comparator transitive (attestation, score richness and the
  // near-misspelling rule can still cycle A>B>C>A), so group callers must use
  // scripts/lib/group-canonical.js pickGroupCanonical, never a running fold
  // (BRO-3402).
  const aAttested = isBylineAttestedInText(aData && aData.criticName, _aText);
  const bAttested = isBylineAttestedInText(bData && bData.criticName, _bText);
  // Demotion evidence: a plain mention anywhere in either copy is enough to
  // spare a record, so this uses raw containment, NOT the byline-marker test.
  const aNameSeen = _nameAppearsAnywhere(aData && aData.criticName, _bothTexts);
  const bNameSeen = _nameAppearsAnywhere(bData && bData.criticName, _bothTexts);
  if (aAttested && !bAttested && !bNameSeen) {
    return pick(aName, bName, 'byline: only this byline is printed in the article text');
  }
  if (bAttested && !aAttested && !aNameSeen) {
    return pick(bName, aName, 'byline: only this byline is printed in the article text');
  }

  // 2c'. Byline provenance (BRO-5081). Two different named critics on one url,
  // and the article text settled nothing: the record whose byline was written
  // by the legacy LLM web-search step loses to one created by any other source
  // (an aggregator listing, Theatre Record, the outlet's own page). That step
  // invented names: 355 of 896 checked live pages name someone else (Variety
  // "Charles Isherwood" on David Rooney's reviews, Time Out "Adam Feldman" on
  // Helen Shaw's), against 6 of 262 sampled rows from every other source.
  // Ranked above text quality and score richness for the same reason as 2c:
  // those measure processing, not whether the byline is real.
  if (!aUnknown && !bUnknown && aSlug !== bSlug) {
    // Same demotion bar as 2c: the loser's name must appear in NEITHER copy,
    // so a real web-search byline the text prints is never suppressed.
    const aWeb = isWebSearchByline(aData), bWeb = isWebSearchByline(bData);
    if (aWeb && !bWeb && !aNameSeen) return pick(bName, aName, 'byline: web-search-invented byline loses to an independently sourced one');
    if (bWeb && !aWeb && !bNameSeen) return pick(aName, bName, 'byline: web-search-invented byline loses to an independently sourced one');
  }

  // 2d. Text quality (BRO-3570) — empty fullText loses outright, and a
  // record that visibly cuts off exactly where the sibling's fuller capture
  // continues is a truncated preview and loses too. Ranked above score
  // richness/age: see module header for why (paywall previews carry their
  // own score, so a richness/age-first check would never reach this rule).
  const aEmpty = !_aText;
  const bEmpty = !_bText;
  if (aEmpty && !bEmpty) return pick(bName, aName, 'text quality: this member has no fullText');
  if (bEmpty && !aEmpty) return pick(aName, bName, 'text quality: this member has no fullText');
  // Deliberately ASYMMETRIC, same shape as the byline-attestation check above:
  // a shared quoted line (dialogue, a review-of-record's pull-quote, a wire
  // lede) can independently end in "..." with real continuation on BOTH
  // sides, so isTruncatedPreviewOf can return true in both directions (Codex
  // adversarial review, 2026-09-16). Only demoting when EXACTLY ONE side
  // trips it means a mutual/ambiguous match is inconclusive and falls
  // through, instead of always demoting whichever side happens to be
  // checked first.
  const aIsPreview = isTruncatedPreviewOf(_aText, _bText);
  const bIsPreview = isTruncatedPreviewOf(_bText, _aText);
  if (aIsPreview && !bIsPreview) {
    return pick(bName, aName, 'text quality: this member is a truncated preview of the sibling capture');
  }
  if (bIsPreview && !aIsPreview) {
    return pick(aName, bName, 'text quality: this member is a truncated preview of the sibling capture');
  }

  // 2e. Date attestation (BRO-8648). Two different named critics on one
  // dated-path url (/stage/2024/dec/17/...): the record whose publishDate
  // year is the url's own year beats one dated 2+ years away. The far-dated
  // record is a stub from another article that url rediscovery grafted onto
  // this url (Great Comet: a 2016 "Jesse Green" stub carrying the 2024 Donmar
  // Guardian url; Back to the Future: a "Paul Raven" 2026-dated copy of Arifa
  // Akbar's 2021 Guardian review). Score richness then crowned the stub and
  // the real byline went duplicateOf it. Below text quality, so an empty or
  // truncated in-year copy never beats the full article; same demotion bar as
  // 2c, so a loser whose name either copy prints is never suppressed here.
  if (!aUnknown && !bUnknown && aSlug !== bSlug && aData && bData && aData.url && aData.url === bData.url) {
    const urlYear = datedPathUrlYear(aData.url);
    if (urlYear) {
      const aOff = publishYearOffset(aData, urlYear), bOff = publishYearOffset(bData, urlYear);
      if (aOff === 0 && bOff !== null && bOff >= 2 && !bNameSeen) return pick(aName, bName, 'date: only this publishDate matches the url\'s dated path');
      if (bOff === 0 && aOff !== null && aOff >= 2 && !aNameSeen) return pick(bName, aName, 'date: only this publishDate matches the url\'s dated path');
    }
  }

  // 3. Score richness.
  const aRich = scoreSignals(aData).length, bRich = scoreSignals(bData).length;
  if (aRich !== bRich) {
    return aRich > bRich
      ? pick(aName, bName, 'score: richer score signal')
      : pick(bName, aName, 'score: richer score signal');
  }

  // 4. Age — older wins.
  const aEpoch = dateEpoch(aData), bEpoch = dateEpoch(bData);
  if (aEpoch !== bEpoch) {
    return aEpoch < bEpoch
      ? pick(aName, bName, 'age: older publishDate')
      : pick(bName, aName, 'age: older publishDate');
  }

  // 5. Deterministic filename tiebreak.
  return aName < bName
    ? pick(aName, bName, 'tiebreak: filename order')
    : pick(bName, aName, 'tiebreak: filename order');
}

/**
 * Loose containment used ONLY as a reprieve: does this name appear anywhere in
 * the supplied text at all? Token-boundary aware (so "John Mackin" does not
 * match inside "Joshua John Mackin") but, unlike isBylineAttestedInText, it
 * does NOT require a byline marker — any mention is enough to spare a record
 * from attestation-based demotion. Single-token names always count as seen,
 * which keeps them out of the demotion path entirely.
 */
function _nameAppearsAnywhere(criticName, text) {
  const n = normalizeForAttestation(criticName);
  if (!n) return true;                       // unknown -> never demote on this basis
  if (n.split(' ').length < 2) return true;  // single token -> too weak either way
  const body = normalizeForAttestation(text);
  if (!body) return true;
  return ` ${body} `.includes(` ${n} `);
}

function pick(canonical, loser, reason) {
  return { canonical, loser, reason };
}

// Show lookup by id, memoized. The rebuild passes showById[showId] to
// isIncludableForRebuild (scripts/rebuild-all-reviews.js ~1870); the show-aware
// guards (wrongShow stale-recovery review-guards.js:2389, revival/date checks)
// diverge when show is undefined, so passing it keeps this sim faithful to the
// real keep-side (ship-check Codex finding, 2026-07-12). Best-effort: falls back
// to undefined (prior behavior) when shows.json can't be located — the script
// then still runs, just without show-context fidelity.
let _showByIdCache; // undefined = not loaded; Map (possibly empty) once attempted
function _showById(showId) {
  if (_showByIdCache === undefined) {
    _showByIdCache = new Map();
    // SHOWS_JSON is authoritative when set (operator/CI points it explicitly);
    // otherwise the repo default. No silent fallback between them — an explicit
    // but empty/missing SHOWS_JSON must NOT resolve to the default, so a caller
    // that intends "no shows data" gets fail-closed behavior downstream.
    const candidates = process.env.SHOWS_JSON
      ? [process.env.SHOWS_JSON]
      : [path.join(__dirname, '..', 'data', 'shows.json')];
    for (const p of candidates) {
      try {
        const arr = JSON.parse(fs.readFileSync(p, 'utf-8'));
        const shows = Array.isArray(arr) ? arr : (arr.shows || []);
        for (const s of shows) if (s && s.id) _showByIdCache.set(s.id, s);
        if (_showByIdCache.size) break;
      } catch { /* try next candidate */ }
    }
  }
  return _showByIdCache.get(showId);
}

// Same-title sibling opening epochs per show, memoized. Built from the same
// shows.json _showById loaded (Map may be empty if shows.json can't be located —
// then every show has no siblings and the class-A guard is a no-op, matching the
// audit's own "no siblings → can't be class-A" behavior).
let _siblingOpeningsCache; // undefined = not built; Map once attempted
function _siblingOpenings(showId) {
  if (_siblingOpeningsCache === undefined) {
    _showById('\0ensure-loaded'); // force _showByIdCache population
    _siblingOpeningsCache = buildSiblingOpeningsMap([..._showByIdCache.values()], parseDate);
  }
  return _siblingOpeningsCache.get(showId) || [];
}

/** This show's openingDate as a Date (or null when show/date unknown). */
function _showOpening(showId) {
  const s = _showById(showId);
  return s ? parseDate(s.openingDate) : null;
}

/**
 * True once shows.json has been loaded and yielded at least one show. shows.json
 * (private core-data) is REQUIRED for the class-A guard; when it is absent the
 * guard is silently inert (every isClassAContaminated → false), which is exactly
 * how the 2026-07-12 regression would re-enter production. --fix refuses to run
 * in that state (see main), so this is the fail-closed check.
 */
function showsDataAvailable() {
  _siblingOpenings(' ensure-loaded'); // forces the shows.json load attempt
  return _showByIdCache instanceof Map && _showByIdCache.size > 0;
}

/**
 * True when a review record is strict Category-A cross-market contaminated
 * relative to its folder show: its publishDate clusters with a same-title
 * sibling's opening but is far from this show's opening. Such a member must
 * NEVER be canonicalized — clearing its duplicateOf un-suppressed a wrong-show
 * review and reddened main on 2026-07-12. Shares the exact predicate with
 * audit-review-contamination.js class A (scripts/lib/cross-market-contamination.js).
 *
 * Honors the same operator carve-out as the audit: a record explicitly
 * allowlisted with `_auditAllowCrossMarket` (a human confirmed it belongs here
 * despite the date coincidence) is NOT treated as class-A, so the two stay in
 * lockstep on which reviews count as contaminated.
 */
function isClassAContaminated(data, showId) {
  if (!data || data._auditAllowCrossMarket) return false;
  return classifyClassAContamination(
    parseDate(data.publishDate),
    _showOpening(showId),
    _siblingOpenings(showId),
  ).isClassA;
}

/**
 * Would this record be includable-for-rebuild if its duplicateOf were cleared?
 * This is the rebuild's KEEP predicate — deliberately NOT gated on a score.
 * isIncludableForRebuild does not require a score (a body-bearing, unflagged,
 * not-yet-scored review still passes), so gating on isScoreable here would
 * mislabel an includable-but-unscored review (e.g. a fresh opening-night review
 * between ingest and scoring) as "not live" and let the byline tiebreak demote
 * it under scored-but-not-includable junk — the exact regression this design
 * prevents (ship-check 2026-07-12, 2nd-reviewer P1). Score is applied only as a
 * SUB-tiebreak among includables in chooseCanonicalForRebuild.
 *
 * I/O: reads sibling files (isIncludableForRebuild resolves duplicate pointers)
 * and passes the show object so show-aware guards match the rebuild.
 */
function wouldBeIncludableIfCleared(data, filePath) {
  const sim = { ...data, duplicateOf: null, duplicateReason: null, duplicateClearReason: 'sim' };
  const showId = path.basename(path.dirname(filePath));
  try {
    return !!isIncludableForRebuild(sim, _showById(showId), filePath);
  } catch {
    return false;
  }
}

/**
 * Includability-first canonical choice (see module header). I/O-bound; the pure
 * chooseCanonical is the tiebreak when the rebuild-truth layer can't decide.
 *
 * @param {string} aName @param {object} aData
 * @param {string} bName @param {object} bData
 * @param {string} showDir absolute path to the show directory
 */
function chooseCanonicalForRebuild(aName, aData, bName, bData, showDir) {
  // Layer 0 — DOMINANT cross-market exclusion (above rebuild-truth). A class-A
  // contaminated member LOOKS includable (it passes isIncludableForRebuild — that
  // is exactly the trap) but belongs to a sibling production; canonicalizing it
  // clears its duplicateOf and un-suppresses a wrong-show review (2026-07-12
  // class-A main red). Mutual pairs share a URL + publishDate, so contamination is
  // usually symmetric: when BOTH members are class-A the pair is left untouched
  // (skip:true) — the intact 2-cycle keeps both suppressed, which is the safe
  // outcome and keeps audit-review-contamination --gate green (duplicateOf =
  // alreadyFlagged). When only one member collides (different dates on the shared
  // URL), the clean member is canonical and the contaminated one stays a duplicate.
  const showId = path.basename(showDir);
  const aClassA = isClassAContaminated(aData, showId);
  const bClassA = isClassAContaminated(bData, showId);
  if (aClassA && !bClassA) return pick(bName, aName, 'cross-market: other member is class-A contaminated — excluded from canonical');
  if (bClassA && !aClassA) return pick(aName, bName, 'cross-market: other member is class-A contaminated — excluded from canonical');
  if (aClassA && bClassA) {
    return { ...pick(aName, bName, 'cross-market: BOTH members class-A contaminated — pair left suppressed (2-cycle intact)'), skip: true };
  }

  const aIncl = wouldBeIncludableIfCleared(aData, path.join(showDir, aName));
  const bIncl = wouldBeIncludableIfCleared(bData, path.join(showDir, bName));
  // Dominant: never demote the only member the rebuild would keep.
  if (aIncl && !bIncl) return pick(aName, bName, 'rebuild: only this member is includable after clear');
  if (bIncl && !aIncl) return pick(bName, aName, 'rebuild: only this member is includable after clear');
  // Both includable (double-count) — prefer the scored one so the surviving
  // review carries a composite-affecting score; only then fall to byline/age.
  if (aIncl && bIncl) {
    const aS = isScoreable(aData), bS = isScoreable(bData);
    if (aS && !bS) return pick(aName, bName, 'rebuild: both includable, only this one scored');
    if (bS && !aS) return pick(bName, aName, 'rebuild: both includable, only this one scored');
  }
  // Both includable+scored (or neither includable — cosmetic) → pure rule.
  return chooseCanonical(aName, aData, bName, bData);
}

function walkShowDirs(root) {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true })
    .filter(e => e.isDirectory() && e.name !== '_pending')
    .map(e => path.join(root, e.name));
}

// Class-A cross-market pairs deliberately left as intact 2-cycles (both members
// suppressed). Populated by the most recent audit() call so main()/JSON can
// surface a count — otherwise these are invisible to the pair gate.
let _skippedClassA = [];

/** Find all mutual duplicateOf pairs. Returns [{showId, canonical, loser, reason, ...}]. */
function audit() {
  const results = [];
  _skippedClassA = [];
  for (const showDir of walkShowDirs(REVIEW_TEXTS_DIR)) {
    let files;
    try { files = fs.readdirSync(showDir).filter(f => isReviewTextFile(f)); }
    catch { continue; }
    const cache = {};
    const load = (name) => {
      if (name in cache) return cache[name];
      try { cache[name] = JSON.parse(fs.readFileSync(path.join(showDir, name), 'utf-8')); }
      catch { cache[name] = null; }
      return cache[name];
    };
    const seen = new Set();
    for (const file of files) {
      const d = load(file);
      if (!d || typeof d.duplicateOf !== 'string' || !d.duplicateOf.endsWith('.json')) continue;
      const sibName = d.duplicateOf;
      if (sibName === file) continue; // self-ref: handled by audit-duplicate-of-url-mismatch
      const sd = load(sibName);
      if (!sd || sd.duplicateOf !== file) continue; // not mutual
      const key = [file, sibName].sort().join('|');
      if (seen.has(key)) continue;
      seen.add(key);
      const choice = chooseCanonicalForRebuild(file, d, sibName, sd, showDir);
      const canonical = choice.canonical === file ? d : sd;
      const loser = choice.loser === file ? d : sd;
      if (!canRepairCircularPair(canonical, loser, choice.canonical)) continue;
      if (choice.skip) {
        // Class-A contaminated 2-cycle: leave it intact (both stay suppressed).
        // Not a repairable pair — excluded from report/gate/fix counts, but
        // tracked so a spike is still visible.
        _skippedClassA.push({ showId: path.basename(showDir), files: [file, sibName], url: d.url || sd.url || null });
        if (!JSON_OUT) {
          console.error(`  skip (cross-market class-A): ${path.basename(showDir)} — ${file} ↔ ${sibName} left suppressed`);
        }
        continue;
      }
      results.push({
        showId: path.basename(showDir),
        canonical: choice.canonical,
        loser: choice.loser,
        reason: choice.reason,
        url: d.url || sd.url || null,
      });
    }
  }
  return results;
}

function fix(pairs) {
  let clearedCanonicals = 0, repointedLosers = 0;
  const day = new Date().toISOString().slice(0, 10);
  for (const p of pairs) {
    const dir = path.join(REVIEW_TEXTS_DIR, p.showId);
    const canonPath = path.join(dir, p.canonical);
    const loserPath = path.join(dir, p.loser);

    // --- Canonical: clear its duplicateOf. LOAD-MODIFY-SAVE the full object. ---
    const canon = JSON.parse(fs.readFileSync(canonPath, 'utf-8'));
    const loser = JSON.parse(fs.readFileSync(loserPath, 'utf-8'));
    if (!canRepairCircularPair(canon, loser, p.canonical)) continue;
    canon.duplicateClearReason =
      `fix-circular-duplicate-pairs.js on ${day}: canonical of mutual pair with ${p.loser} (${p.reason})`;
    canon.duplicateOf = null;
    canon.duplicateReason = null;
    // force:true — the loser shares this file's url, so a non-forced write would
    // re-fire review-write-guard's URL-collision detector and re-mark us dup.
    if (safeWriteReview(canonPath, canon, { force: true })?.wrote !== false) clearedCanonicals++;

    // --- Loser: must point at the canonical. In a pure 2-cycle it already does
    // (that's what made the pair mutual), so this is a defensive repoint only. ---
    if (loser.duplicateOf !== p.canonical) {
      const wasPointingAt = loser.duplicateOf;
      loser.duplicateOf = p.canonical;
      loser.duplicateReason =
        `repointed by fix-circular-duplicate-pairs.js on ${day}: was ${JSON.stringify(wasPointingAt)}, now points at canonical ${p.canonical}`;
      // Clear any stale clear-breadcrumb — this file is a live duplicate.
      loser.duplicateClearReason = null;
      if (safeWriteReview(loserPath, loser, { force: true })?.wrote !== false) repointedLosers++;
    }
  }
  return { clearedCanonicals, repointedLosers };
}

function main() {
  // --help/-h checked before any real work (cousin of #260/#263/#264/#266 — see scripts/lib/cli-help.js).
  if (hasHelpFlag(process.argv.slice(2))) { console.log(USAGE); return; }
  const pairs = audit();
  const skipped = _skippedClassA.length;
  if (JSON_OUT) {
    console.log(JSON.stringify({ count: pairs.length, pairs, skippedClassA: skipped, skippedPairs: _skippedClassA }, null, 2));
    process.exit(pairs.length === 0 ? 0 : 1);
  }
  if (skipped) {
    console.log(`(${skipped} cross-market class-A pair(s) left suppressed — see 'skip' lines on stderr)\n`);
  }
  if (pairs.length === 0) {
    console.log('OK: no repairable circular (mutual) duplicateOf pairs found');
    process.exit(0);
  }
  console.log(`Found ${pairs.length} circular duplicateOf pair(s):\n`);
  for (const p of pairs) {
    console.log(`  ${p.showId}`);
    console.log(`    canonical: ${p.canonical}  (${p.reason})`);
    console.log(`    loser:     ${p.loser}  → stays duplicateOf ${p.canonical}`);
  }
  if (FIX) {
    // Fail-closed: never repair without the cross-market guard's inputs. Without
    // shows.json the guard is inert and fix() could un-suppress a class-A review
    // (the 2026-07-12 regression). Erroring here pages via notify-failure instead.
    if (!showsDataAvailable()) {
      console.error('\n❌ REFUSING --fix: shows.json (core-data) could not be loaded, so the cross-market class-A canonical guard is inert. Repairing now risks re-canonicalizing a cross-market review. Check out core-data (shows.json) and retry.');
      process.exit(1);
    }
    const r = fix(pairs);
    console.log(`\nCleared ${r.clearedCanonicals} canonical(s); repointed ${r.repointedLosers} loser(s).`);
    console.log('Re-run the rebuild to collapse each pair to its canonical.');
    process.exit(0);
  }
  if (GATE) {
    if (pairs.length > GATE_FLOOR) {
      console.error(`\n❌ GATE: ${pairs.length} circular duplicateOf pair(s) > floor ${GATE_FLOOR}. A spike this large signals a producer regression re-forming 2-cycles at scale — failing the trunk before the double-counts distort composite scores. Investigate, then run --fix.`);
      process.exit(1);
    }
    console.log(`\n✅ GATE: ${pairs.length} circular pair(s) ≤ floor ${GATE_FLOOR}. Auto-healable churn — fix-circular-duplicate-pairs.yml --fix clears these; not blocking the trunk.`);
    process.exit(0);
  }
  console.log('\nRun with --fix to repair.');
  process.exit(1);
}

if (require.main === module) main();

module.exports = {
  bylineSlug, outletSlug, isUnknownByline, levenshtein, scoreSignals,
  isScoreable, isTruncatedPreviewOf, chooseCanonical, chooseCanonicalForRebuild, wouldBeIncludableIfCleared,
  isClassAContaminated, audit, fix, showsDataAvailable, isWebSearchByline,
};
