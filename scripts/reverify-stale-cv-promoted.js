#!/usr/bin/env node
/**
 * Re-verify the reviews audit-stale-cv-hash.js finds: excluded via a
 * CV-promoted flag (wrongShow / wrongProduction / isNonReview) whose
 * contentHash no longer matches the CURRENTLY STORED fullText.
 *
 * Background (task #1404): most of these mismatches turned out not to be
 * genuine staleness at all — collect-review-texts.js was hashing the raw
 * pre-clean scrapedText it handed to verifyContent() while storing the
 * cleaned/junk-stripped text as fullText, so the hash rarely matched even on
 * the write that created the file (fixed separately in collect-review-texts.js).
 * That leaves this existing population stuck: the exclusion flag was set from
 * a verdict whose hash can never be reconciled retroactively, and
 * rebuild-all-reviews.js's promotion logic is add-only — it does not
 * re-examine or clear a flag it already set on a prior run.
 *
 * This script re-verifies each finding against its CURRENT stored fullText
 * (not a re-scrape), exactly like reverify-promoted-reviews.js does for its
 * narrower legacy-no-hash population. Because the hash is computed over the
 * same text that's being stored, the write always produces a hash that
 * matches going forward — the file drops out of the stale-hash audit
 * regardless of whether the flag is cleared or confirmed.
 *
 * "Do NOT bulk-clear the 201 files blind — some are genuinely wrong-show."
 * — the card's own instruction. This script trusts the LLM's fresh verdict
 * against the file's real, current text: clear when it comes back clean,
 * leave excluded (but hash-corrected) when it doesn't.
 *
 * Usage:
 *   node scripts/reverify-stale-cv-promoted.js            # process all findings
 *   node scripts/reverify-stale-cv-promoted.js --limit=20  # smoke-test a subset
 *   node scripts/reverify-stale-cv-promoted.js --dry-run   # verify only, write nothing
 */

const fs = require('fs');
const { verifierExcerpt } = require('./lib/excerpt-fields');
const { verificationPublishDate } = require('./lib/verification-publish-date');
const path = require('path');
const { verifyContent, resolveCvMarket } = require('./lib/content-verifier');
const { isLongRunningProduction } = require('./lib/long-runner-registry');
const { clearWrongProductionFlags, approvalHolds } = require('./lib/wrong-production-clear');
const { safeWriteReview } = require('./lib/review-write-guard');
const { audit } = require('./audit-stale-cv-hash');
const { hasHelpFlag } = require('./lib/cli-help.js');
const { assessClearSafety, CLEAR_GUARD_VERSION } = require('./lib/reverify-clear-guards');
const { applyClearVote, createClearVoter } = require('./lib/nonreview-clear-vote');
const { selectCvPromotedNonReview, planClear, isUnansweredVerdict, reverifyExitCode } = require('./lib/cv-promoted-nonreview-selector');
const { parseFileSpecs, fileModeHoldReason } = require('./lib/reverify-file-mode');
const { selectUrlPlaceUnjudged, loadAcks, urlPlaceMayStoreExclusion, buildUrlPlaceHeld, shouldStampUrlPlaceHeld } = require('./lib/url-place-included');

const USAGE = `reverify-stale-cv-promoted.js — re-verify reviews excluded by a CV-promoted
flag (wrongShow / wrongProduction / isNonReview) whose stored contentHash no longer
matches their current fullText. Re-runs verification against the CURRENT stored text
(not a re-scrape): clears the flag when the fresh verdict comes back clean, leaves it
excluded but hash-corrected when it does not.

Usage:
  node scripts/reverify-stale-cv-promoted.js             process all findings
  node scripts/reverify-stale-cv-promoted.js --limit=20  smoke-test a subset
  node scripts/reverify-stale-cv-promoted.js --dry-run   verify only, write nothing
  node scripts/reverify-stale-cv-promoted.js --cv-promoted-nonreview --opened-since=2026-07-01
                                                         select CV-promoted isNonReview files (any hash state)
                                                         on shows opened since the date instead of stale-hash findings
                                                         (--include-older adds older shows' rows whose only flag is that label)
  node scripts/reverify-stale-cv-promoted.js --url-place [--limit=N] [--dry-run]   (BRO-8449: included reviews whose url names another place, no fresh verdict)
  node scripts/reverify-stale-cv-promoted.js --file=<show-id>/<file>.json[,...] --dry-run
                                                         re-verify just these unflagged files' stored text;
                                                         a flagged row, or a verdict that would exclude,
                                                         is printed, never written (--allow-new-exclusion
                                                         stores the excluding verdict)
  node scripts/reverify-stale-cv-promoted.js --help, -h  print this usage and exit

Makes live LLM verification calls and writes review files — never blind-clears.
`;

const REVIEW_TEXTS_DIR = process.env.REVIEW_TEXTS_DIR || path.join(__dirname, '..', 'data', 'review-texts');
const SHOWS_JSON = path.join(__dirname, '..', 'data', 'shows.json');

function marketFor(showId, show) {
  if (show?.type === 'opera') return 'opera';
  if (show?.category) return show.category;
  if (showId.includes('off-west-end')) return 'off-west-end';
  if (showId.includes('west-end')) return 'west-end';
  if (showId.includes('off-broadway')) return 'off-broadway';
  return 'broadway';
}

// Never re-touch a file a human already adjudicated or that's mid-recovery —
// same gates the isStaleCvPromoted* self-heal predicates use (review-guards.js).
function isProtected(d) {
  return Boolean(
    d.wrongProductionManualClear === true ||
    d.wrongProductionOverride === true ||
    d.wrongShowOverride === true ||
    d.humanReviewedWrongProduction === false ||
    d._locked === true ||
    d.manualContentTier === 'complete'
  );
}

async function main() {
  const args = process.argv.slice(2);

  // --help/-h BEFORE the corpus walk: this script runs live LLM verifyContent()
  // calls over the stale-CV-hash population and rewrites review files through
  // safeWriteReview — real side effects on --help, the class the help-flag
  // safety audit blocks on (task #498). Gate sits above the REVIEW_TEXTS_DIR
  // check too, so `--help` prints usage and exits 0 without a data checkout.
  if (hasHelpFlag(args)) {
    console.log(USAGE);
    return;
  }

  const dryRun = args.includes('--dry-run');
  const limitArg = args.find(a => a.startsWith('--limit='));
  const limit = limitArg ? Number(limitArg.split('=')[1]) : Infinity;

  if (!fs.existsSync(REVIEW_TEXTS_DIR)) {
    console.error(`No review-texts corpus at ${REVIEW_TEXTS_DIR}.`);
    process.exit(1);
  }

  const showsData = JSON.parse(fs.readFileSync(SHOWS_JSON, 'utf8'));
  const showById = {};
  for (const s of showsData.shows) showById[s.id] = s;

  let findings;
  const fileArg = args.find(a => a.startsWith('--file='));
  if (fileArg) {
    // BRO-5243: re-verify named files against their stored text, whatever their
    // flags (a stale verdict on an unflagged row, e.g. one judged on a raw fetch).
    try {
      findings = parseFileSpecs(fileArg.slice('--file='.length));
    } catch (e) {
      console.error(e.message);
      process.exit(1);
    }
  } else if (args.includes('--url-place')) {
    // BRO-8449: included reviews whose url names another place and that no fresh verdict has judged.
    // Same hold rules as --file (a verdict that would newly exclude a live row is held unless
    // --allow-new-exclusion): the rebuild's url-place-verified signal does the excluding.
    const reviewsData = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'reviews.json'), 'utf8'));
    findings = selectUrlPlaceUnjudged({ reviews: reviewsData.reviews || reviewsData, shows: showsData.shows, reviewTextsDir: REVIEW_TEXTS_DIR, acks: loadAcks() });
  } else if (args.includes('--cv-promoted-nonreview')) {
    const sinceArg = args.find(a => a.startsWith('--opened-since='));
    const openedSince = sinceArg ? sinceArg.split('=')[1] : undefined;
    if (sinceArg && !/^\d{4}-\d{2}-\d{2}$/.test(openedSince)) {
      console.error(`--opened-since must be YYYY-MM-DD, got "${openedSince}"`);
      process.exit(1);
    }
    findings = selectCvPromotedNonReview(REVIEW_TEXTS_DIR, showsData.shows, { openedSince, includeOlderPure: args.includes('--include-older') });
  } else {
    ({ findings } = audit());
  }
  const todo = findings.slice(0, Number.isFinite(limit) ? limit : findings.length);
  console.log(`${findings.length} CV-promoted findings; processing ${todo.length}${dryRun ? ' (DRY RUN)' : ''}\n`);

  const stats = { cleared: 0, confirmed: 0, protected: 0, skippedNoText: 0, errors: 0, tried: 0, unanswered: 0, refused: 0, refusalsByCode: {} };

  const confirmClear = createClearVoter();

  for (const f of todo) {
    const filePath = path.join(REVIEW_TEXTS_DIR, f.showId, f.file);
    let data;
    try {
      data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (e) {
      console.log(`  ERROR reading ${f.showId}/${f.file}: ${e.message}`);
      stats.errors++;
      continue;
    }

    if (isProtected(data)) {
      console.log(`  [PROTECTED] ${f.showId}/${f.file} — skipping`);
      stats.protected++;
      continue;
    }
    if (!data.fullText || data.fullText.length < 200) {
      console.log(`  [NO TEXT] ${f.showId}/${f.file} — skipping (fullText too short/missing)`);
      stats.skippedNoText++;
      continue;
    }

    const show = showById[f.showId] || null;
    const showTitle = show?.title || f.showId.replace(/-\d{4}$/, '').replace(/-/g, ' ');
    const outletCritic = f.file.replace('.json', '').split('--');

    console.log(`Verifying: ${f.showId}/${f.file}`);
    console.log(`  flags: wrongShow=${f.wrongShow} wrongProduction=${f.wrongProduction} isNonReview=${f.isNonReview} | old cvArticleType=${f.cvArticleType} cvWrongArticle=${f.cvWrongArticle}`);

    stats.tried++;
    try {
      const result = await verifyContent({
        scrapedText: data.fullText, // KEY: verify the STORED text, so the new hash always matches it
        excerpt: verifierExcerpt(data),
        showTitle,
        outletName: outletCritic[0] || f.outletId || 'unknown',
        criticName: outletCritic[1] || f.criticName || 'unknown',
        openingDate: show?.openingDate || null,
        venue: show?.venue || null,
        market: resolveCvMarket(show) || marketFor(f.showId, show),
        isLongRunningProduction: isLongRunningProduction(show),
        // BRO-4884: textFetchedAt is when we scraped it, not when it ran; never a date for a long-closed show.
        publishDate: verificationPublishDate({ storedDate: data.publishDate, textFetchedAt: data.textFetchedAt, show, today: new Date().toISOString().slice(0, 10) }),
        url: data.url || null,
        show,
        // BRO-10200: same text, so the model that gave the label would only repeat it. Ask another vendor's.
        avoidFamilyOf: args.includes('--cv-promoted-nonreview') ? data.contentVerification?.verifiedBy : null,
      });

      console.log(`  New: isValid=${result.isValid} wrongArticle=${result.wrongArticle} articleType=${result.articleType}/${result.articleTypeConfidence} wrongProduction=${result.wrongProduction} isFilmTv=${result.isFilmTv} confidence=${result.confidence}`);
      if (fileArg) console.log(`  issues=${JSON.stringify(result.issues || [])} reasoning=${String(result.reasoning || '').slice(0, 400)}`);

      // Models down: verifyContent answers with its keyword heuristic. Stored, that would
      // count as a re-check and the row would never be looked at again (BRO-10200).
      if (isUnansweredVerdict(result)) {
        console.log('  Not written: no usable model answer; stays queued');
        stats.unanswered++;
        continue;
      }

      // DETERMINISTIC REFUSAL GATE (2026-08-15 incident, six CI errors incl. a
      // manufactured same-URL duplicate). The LLM's booleans are a NECESSARY
      // condition for a clear, never a sufficient one: assessClearSafety()
      // re-checks the verdict against evidence the verdict itself carries and
      // against the on-disk state of the show directory, with no model call.
      // Refusals are logged individually so a later audit of a stranded review
      // can see which guard held it and why. See scripts/lib/reverify-clear-guards.js.
      const safety = assessClearSafety({ filePath, data, show, result, showTitle });
      let clean = result.isValid && !result.wrongArticle && !result.wrongProduction
        && !result.isFilmTv && safety.safe;
      // BRO-10200: one model's word is not enough to take an exclusion off, whichever flag it is:
      // the vote asks whether this is a review of THIS production.
      const wouldClear = planClear(data, result, clean);
      if (wouldClear.clearNonReview || wouldClear.clearWrong) {
        const vote = await confirmClear(show || { title: showTitle }, data, showsData.shows);
        console.log(`  Second opinion: ${vote.outcome} (${vote.detail})`);
        const step = applyClearVote(vote, safety);
        if (step === 'leave-queued') {
          console.log('  Not written: too few models answered the second opinion; stays queued');
          stats.unanswered++;
          continue;
        }
        clean = step === 'clear';
      }
      if (!safety.safe) {
        for (const r of safety.refusals) {
          console.log(`  [REFUSED:${r.code}] ${r.detail}`);
        }
        stats.refused++;
        for (const r of safety.refusals) {
          stats.refusalsByCode[r.code] = (stats.refusalsByCode[r.code] || 0) + 1;
        }
      }
      let didClear = false;

      // --file rows are picked by hand: a flagged row is left to the selector
      // sweeps, and a verdict that would newly exclude a live row is printed,
      // not written, unless --allow-new-exclusion (lib/reverify-file-mode.js).
      const holdReason = fileModeHoldReason({ fileMode: !!fileArg || args.includes('--url-place'), data, result,
        // --url-place exists to store a wrongProduction verdict (the rebuild's url-place-verified signal then
        // excludes the tour/regional review) and only at high confidence; anything else stays held (printed, not
        // written), so the daily audit keeps listing it until a person decides.
        allowNewExclusion: args.includes('--allow-new-exclusion')
          || (args.includes('--url-place') && urlPlaceMayStoreExclusion(result)) });
      if (holdReason) {
        console.log(`  Not written: ${holdReason}`);
        // BRO-9323: leave a terminal marker so the daily audit moves the row to "needs a look" instead of
        // re-listing it as unjudged (and re-filing the card) after every weekly drain.
        if (args.includes('--url-place') && !dryRun && shouldStampUrlPlaceHeld({ data, result })) {
          data.urlPlaceHeld = buildUrlPlaceHeld(data, holdReason);
          const w = safeWriteReview(filePath, data);
          console.log(w && w.wrote === false
            ? `  urlPlaceHeld marker NOT written (${w.skipped || 'write refused'}); row stays unjudged`
            : '  urlPlaceHeld marker written (row moves to the audit\'s needs-a-look list)');
        }
        if (safety.safe) stats.refused++; // a safety refusal was already counted above
        continue;
      }

      if (!dryRun) {
        data.contentVerification = {
          ...result,
          verifiedAt: new Date().toISOString(),
          reverifiedFrom: 'stored-fullText',
          // BRO-6745: a refused clean verdict must not overrule the label in the rebuild
          // (isNonReviewDemotedByFreshCV) nor be re-paid every week (the selector).
          ...(safety.safe ? {} : { clearRefusal: { guardVersion: CLEAR_GUARD_VERSION, codes: safety.refusals.map(r => r.code), at: new Date().toISOString() } }),
          previousVerification: data.contentVerification ? {
            issues: data.contentVerification.issues,
            reasoning: data.contentVerification.reasoning,
            verifiedBy: data.contentVerification.verifiedBy,
            verifiedAt: data.contentVerification.verifiedAt,
          } : null,
        };
        // clearWrongProductionFlags deletes wrongShowReason/wrongProductionReason
        // outright — preserve them here first so a later audit of a clear that
        // turns out wrong isn't left reconstructing intent from contentVerification
        // .previousVerification.reasoning alone (gpt-5.4-mini adversarial review,
        // task #1404).
        const preClearFlagState = {
          wrongShow: data.wrongShow || false,
          wrongShowReason: data.wrongShowReason || null,
          wrongProduction: data.wrongProduction || false,
          wrongProductionReason: data.wrongProductionReason || null,
          isNonReview: data.isNonReview || false,
          isNonReviewReason: data.isNonReviewReason || null,
          rejectionReason: data.rejectionReason || null,
        };

        // Full-mode clear grants wrongProductionOverride — a PERMANENT exemption
        // from every wrongProduction guard (wrong-production-clear.js's own doc
        // comment: this override "re-admitted prior-production/cross-market
        // contamination, 2026-06-21, 335 reviews"). The codebase's own strict
        // self-heal predicate for this exact flag (isStaleCvPromotedWrongProduction,
        // review-guards.js) requires cv.confidence === 'high' before demoting a
        // wrongProduction flag; this script must not clear on weaker evidence than
        // it took to set one (Codex second-opinion, task #1404).
        //
        // 2026-08-15: the confidence bar now applies to EVERY clear path, not just
        // wrongProduction — it is enforced centrally in assessClearSafety() (GUARD 3)
        // and folded into `clean` above. wrongShow-only clears used to be ungated
        // entirely, which is how low-confidence verdicts reached live reviews. The
        // inner check below is kept as defence in depth so this branch stays correct
        // even if a caller reaches it without the central gate.
        // All-or-none across flag families (BRO-4552): a partial clear stamps an
        // override that strands the still-flagged remainder. See planClear().
        const plan = planClear(data, result, clean);
        if (plan.heldBack) {
          console.log(`  (clean but a flag family is below the high-confidence bar — clearing none; hash still corrected)`);
        }
        // BRO-8953: all-or-none (BRO-4552) across approvals too: a held flag in
        // either family holds the other, or the record ends half cleared and
        // still excluded while the summary counts it CLEARED.
        const holds = approvalHolds(data, plan);
        const { wrongHeld, nonReviewHeld } = holds;
        if (wrongHeld || nonReviewHeld) {
          console.log(`  (approved ${[wrongHeld && 'wrongShow/wrongProduction', nonReviewHeld && 'isNonReview'].filter(Boolean).join(' + ')} held — clearing none; hash still corrected)`);
          // Same stamp as a safety refusal (BRO-6745): not re-paid every week, and
          // the rebuild does not demote on this clean verdict.
          if (!data.contentVerification.clearRefusal) {
            data.contentVerification.clearRefusal = { guardVersion: CLEAR_GUARD_VERSION, codes: ['approved-fix-held'], at: new Date().toISOString() };
          }
        }
        if (holds.clearWrong) { // BRO-9093
          const wantsFullClear = !plan.wrongShowOnly;
          if (result.confidence === 'high') {
            clearWrongProductionFlags(data, {
              source: 'reverify-stale-cv-promoted.js',
              reason: result.reasoning || 'stored fullText re-verified clean (task #1404 stale-hash sweep)',
              wrongShowOnly: !wantsFullClear,
            });
            data.contentVerification.reasoning = result.reasoning || data.contentVerification.reasoning;
            didClear = true;
          } else {
            console.log(`  (clean but confidence=${result.confidence} — leaving wrongProduction flagged; hash still corrected)`);
          }
        }

        // isNonReview is a SEPARATE flag family from wrongShow/wrongProduction —
        // rebuild-all-reviews.js routes "pure non-review" wrongArticle verdicts
        // (wrongArticle:true, wrongProduction:false) here specifically, and
        // clearWrongProductionFlags never touches it (codebase-aware review,
        // task #1404: without this branch, a clean re-verify logged CLEARED and
        // stamped a matching contentHash — which drops the file from future
        // audit-stale-cv-hash.js runs — while isNonReview stayed true and the
        // review stayed excluded forever, permanently invisible). Gated on high
        // confidence to match isNonReviewDemotedByFreshCV's own bar (review-guards.js).
        if (holds.clearNonReview) {
          data.isNonReview = false;
          // null, not delete — neither field has a CLEAR_BREADCRUMBS entry, so
          // a delete is silently reverted by safeWriteReview's merge-mode
          // restore pass (task #1624; same fix as reverify-nulled-cv-promoted.js).
          if (data.rejectionReason === 'not_a_review') data.rejectionReason = null;
          data.isNonReviewReason = null;
          data.nonReviewOverride = `reverify-stale-cv-promoted.js: ${result.reasoning || 'stored fullText re-verified clean (task #1404 stale-hash sweep)'}`;
          data.nonReviewOverrideAt = new Date().toISOString();
          didClear = true;
        }

        if (didClear) data.clearedFlagsBeforeRecovery = preClearFlagState;

        safeWriteReview(filePath, data);
      }

      if (didClear) { console.log('  >>> CLEARED'); stats.cleared++; }
      else { console.log((fileArg || args.includes('--url-place')) ? `  Verdict ${dryRun ? 'would be stored' : 'stored'} (row was not flagged)` : '  Confirmed still excluded (hash corrected)'); stats.confirmed++; }
      console.log('');

      await new Promise(r => setTimeout(r, 300));
    } catch (e) {
      console.log(`  ERROR: ${e.message}\n`);
      stats.errors++;
    }
  }

  console.log('=== SUMMARY ===');
  console.log(JSON.stringify(stats, null, 2));
  if (reverifyExitCode(stats)) {
    console.error('No model answered any row: nothing was re-verified.');
    process.exitCode = 1;
  }
}

main().catch(e => { console.error(e); process.exit(1); });
