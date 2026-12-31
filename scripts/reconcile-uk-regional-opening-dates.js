#!/usr/bin/env node
/**
 * reconcile-uk-regional-opening-dates.js (BRO-6725)
 *
 * UK regional (and, BRO-6697, theatreinchicago) opening dates seeded from the first Guardian/census review are an upper
 * bound on press night. Where any outlet reviewed earlier, move the date to the earliest
 * full-date review (source 'first-review-date', still unconfirmed so Playbill/theatremonkey
 * can overwrite). Gaps wider than 14 days are listed, never applied.
 *
 * BRO-7895: also every market and date label, when 80%+ of 5+ outlets reviewed after previews began but before the
 * stored opening (strongOpeningCorrection in lib/opening-date-contradiction.js), and any review-seeded date the health
 * row's own scan disproves (seededOpeningCorrection). Both read the review-text files when they are checked out:
 * reviews.json leaves out the reviews a too-late date holds back.
 *
 *   node scripts/reconcile-uk-regional-opening-dates.js                 # report
 *   node scripts/reconcile-uk-regional-opening-dates.js --plan=bro-6725 # also write data/pending-fixes plan(s)
 *   node scripts/reconcile-uk-regional-opening-dates.js --apply         # write shows.json (CI)
 *
 * rebuild-reviews.yml runs --apply right after it writes reviews.json, so the date moves with the
 * review that proves it late. The daily status job alone ran after the health check, so each such
 * show was a digest row for a day (6 of 40 days, BRO-10359).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { hasHelpFlag } = require('./lib/cli-help.js');
const root = path.join(__dirname, '..');
const { reconcileOpeningDate, regionalReconcileOptions, distinctOutletDates, FIRST_REVIEW_SOURCE } = require('./lib/uk-regional-opening-date');
const { strongOpeningCorrection, seededOpeningCorrection, readShowReviewFiles, loadAcks } = require('./lib/opening-date-contradiction');
const { vetoBrokenDateChanges, inheritedDateFromSibling, normTitle } = require('./lib/show-date-integrity');
const { isUkRegionalVenue } = require('./lib/market-label');
const { isLocalOnlyShow } = require('./lib/local-market');

const REVIEW_TEXTS = path.join(root, 'data', 'review-texts');

/**
 * opts.acks: dates a person checked and kept (loadAcks()); both real callers pass them.
 * opts.reviewTextsDir: the review-text files ([] per show where they are not checked out, as in the daily status job).
 */
function plan(shows, reviews, { acks = [], now, reviewTextsDir = null } = {}) {
  const by = {};
  for (const r of reviews) (by[r.showId] = by[r.showId] || []).push(r);
  const moves = []; const manual = [];
  for (const s of shows) {
    const options = regionalReconcileOptions(s, isUkRegionalVenue(s.venue), isLocalOnlyShow(s));
    const rows = by[s.id] || [];
    const accept = (proven) => {
      if (!proven) return false;
      const veto = vetoBrokenDateChanges(s, [{ field: 'openingDate', old: s.openingDate, new: proven.openingDate }], FIRST_REVIEW_SOURCE);
      // The date of another run of the same title would fail validate-data (a transfer, a revival).
      const moved = { ...s, openingDate: proven.openingDate };
      const clash = inheritedDateFromSibling(moved, shows.filter((x) => x.id !== s.id && normTitle(x.title) === normTitle(s.title)));
      if (veto.vetoed.length || (clash && clash.field === 'openingDate')) return false;
      moves.push({ show: s, action: 'move', openingDateSource: FIRST_REVIEW_SOURCE, ...proven });
      return true;
    };
    // BRO-7895: every other market and label. Reviews that settle it move the date the same day, so no one is asked.
    if (accept(strongOpeningCorrection(s, rows, { acks, now }))) continue;
    let d = { action: 'none' };
    if (options) {
      const dates = s.discoverySource === 'bww-local-reviews' ? distinctOutletDates(rows) : rows.map(r => r.publishDate);
      // BRO-7895: a wide-gap move needs a cluster of distinct outlets, never same-outlet duplicates.
      d = reconcileOpeningDate(s, dates, { ...options, outletDates: distinctOutletDates(rows) });
    }
    if (d.action === 'move') { moves.push({ show: s, ...d }); continue; }
    // Nothing in reviews.json moves it: ask the files, which still hold the reviews a too-late date keeps out.
    if (reviewTextsDir && s.openingDate && !s.humanCorrectedOpeningDate) {
      const files = readShowReviewFiles(reviewTextsDir, s.id);
      if (accept(strongOpeningCorrection(s, files, { acks, now }) || seededOpeningCorrection(s, files, { acks, now }))) continue;
    }
    if (d.action === 'manual') manual.push({ show: s, ...d });
  }
  return { moves, manual };
}

if (require.main === module) {
  if (hasHelpFlag(process.argv.slice(2))) {
    console.log('Usage: node scripts/reconcile-uk-regional-opening-dates.js [--plan=bro-N | --apply]\nPrints how many review-seeded UK regional opening dates should move; --plan writes pending-fix plans, --apply writes data/shows.json.');
    process.exit(0);
  }
  if (process.argv.includes('--apply')) {
    const { loadShows, saveShows } = require('./lib/shows-write-guard');
    const data = loadShows();
    const moved = applyMoves(data.shows, require(path.join(root, 'data/reviews.json')).reviews, { acks: loadAcks(), reviewTextsDir: REVIEW_TEXTS });
    if (moved.length) saveShows(data);
    console.log(`Moved ${moved.length} review-seeded opening date(s) to the earliest review${moved.length ? `: ${moved.map((m) => `${m.show.id} ${m.prev.openingDate} -> ${m.show.openingDate}`).join(', ')}` : ''}`);
    return;
  }
  const raw = require(path.join(root, 'data/shows.json'));
  const shows = Array.isArray(raw) ? raw : raw.shows;
  const { moves, manual } = plan(shows, require(path.join(root, 'data/reviews.json')).reviews, { acks: loadAcks(), reviewTextsDir: REVIEW_TEXTS });
  console.log(`move: ${moves.length}, manual: ${manual.length}`);
  for (const m of manual) console.log(`  manual ${m.show.id}: ${m.reason}`);
  const arg = process.argv.find((a) => a.startsWith('--plan='));
  if (arg && moves.length) {
    const actions = [];
    for (const m of moves) {
      const base = { type: 'data-edit', file: 'shows.json', showId: m.show.id };
      actions.push({ ...base, field: 'openingDate', newValue: m.openingDate, description: `Earliest review is ${m.gapDays}d before the review-seeded opening date` });
      actions.push({ ...base, field: 'openingDateSource', newValue: m.openingDateSource, description: 'Opening date now the earliest review date (unconfirmed upper bound)' });
      // openingDate edits stamp a human pin that would block later press-night sources: clear it.
      actions.push({ ...base, field: 'humanCorrectedOpeningDate', newValue: null, description: 'Clear the pin so a press-night source can still refine this date' });
    }
    const file = path.join(os.tmpdir(), `reconcile-opening-${process.pid}.json`);
    fs.writeFileSync(file, JSON.stringify(actions));
    execFileSync('node', [path.join(__dirname, 'new-fix-plan.js'), `--id=${arg.slice(7)}`, '--summary=UK regional + theatreinchicago: move review-seeded opening dates to the earliest review date', `--actions=${file}`], { stdio: 'inherit' });
  }
}
// CI path (BRO-6725): the daily status job applies the same moves to shows that were
// seeded after the one-off plans, so a review-seeded date never stays after a review.
function applyMoves(shows, reviews, opts) {
  const { moves } = plan(shows, reviews, opts);
  const { newDuplicateFindings } = require('./lib/shows-duplicate-rule');
  const before = shows.map((x) => ({ ...x }));
  for (const m of moves) {
    m.prev = { openingDate: m.show.openingDate, openingDateSource: m.show.openingDateSource };
    m.show.openingDate = m.openingDate;
    m.show.openingDateSource = m.openingDateSource;
  }
  // A date move can bring two rows of one run inside the duplicate rule's window and the
  // shows write guard would then refuse the whole save. Leave those shows alone; they stay
  // visible in the strict check until a person decides which row to keep.
  const bad = new Set();
  for (const f of newDuplicateFindings(before, shows)) { bad.add(f.show.id); bad.add(f.existing.id); }
  const kept = [];
  for (const m of moves) {
    if (bad.has(m.show.id)) { Object.assign(m.show, m.prev); m.skippedDuplicate = true; } else kept.push(m);
  }
  return kept;
}
module.exports = { plan, applyMoves };
