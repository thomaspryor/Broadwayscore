#!/usr/bin/env node
/**
 * reconcile-uk-regional-opening-dates.js (BRO-6725)
 *
 * UK regional (and, BRO-6697, theatreinchicago) opening dates seeded from the first Guardian/census review are an upper
 * bound on press night. Where any outlet reviewed earlier, move the date to the earliest
 * full-date review (source 'first-review-date', still unconfirmed so Playbill/theatremonkey
 * can overwrite). Gaps wider than 14 days are listed, never applied.
 *
 * BRO-7895: applyMoves() (the daily job) also corrects any other show in any market whose
 * machine-written opening date sits after its review cluster (lib/opening-date-autocorrect.js).
 *
 *   node scripts/reconcile-uk-regional-opening-dates.js                 # report
 *   node scripts/reconcile-uk-regional-opening-dates.js --plan=bro-6725 # also write data/pending-fixes plan(s)
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { hasHelpFlag } = require('./lib/cli-help.js');
const root = path.join(__dirname, '..');
const { reconcileOpeningDate, regionalReconcileOptions, distinctOutletDates } = require('./lib/uk-regional-opening-date');
const { isUkRegionalVenue } = require('./lib/market-label');
const { isLocalOnlyShow } = require('./lib/local-market');
const { planOpeningDateMove } = require('./lib/opening-date-autocorrect');
const { loadAcks } = require('./lib/opening-date-contradiction');

function groupByShow(reviews) {
  const by = {};
  for (const r of reviews) (by[r.showId] = by[r.showId] || []).push(r);
  return by;
}

// BRO-7895: shows the regional rules above did not move, judged by the health check's own predicate.
function planClusterMoves(shows, reviews, handled, opts) {
  const by = groupByShow(reviews);
  const moves = [];
  for (const s of shows) {
    if (handled.has(s.id) || !by[s.id]) continue;
    const m = planOpeningDateMove(s, by[s.id], opts);
    if (m) moves.push({ show: s, ...m });
  }
  return moves;
}

function plan(shows, reviews) {
  const by = groupByShow(reviews);
  const moves = []; const manual = [];
  for (const s of shows) {
    const options = regionalReconcileOptions(s, isUkRegionalVenue(s.venue), isLocalOnlyShow(s));
    if (!options) continue;
    const rows = by[s.id] || [];
    const dates = s.discoverySource === 'bww-local-reviews' ? distinctOutletDates(rows) : rows.map(r => r.publishDate);
    // BRO-7895: a wide-gap move needs a cluster of distinct outlets, never same-outlet duplicates.
    const d = reconcileOpeningDate(s, dates, { ...options, outletDates: distinctOutletDates(rows) });
    if (d.action === 'move') moves.push({ show: s, ...d });
    else if (d.action === 'manual') manual.push({ show: s, ...d });
  }
  return { moves, manual };
}

if (require.main === module) {
  if (hasHelpFlag(process.argv.slice(2))) {
    console.log('Usage: node scripts/reconcile-uk-regional-opening-dates.js [--plan=bro-N]\nPrints how many review-seeded UK regional opening dates should move; --plan writes pending-fix plans.');
    process.exit(0);
  }
  const raw = require(path.join(root, 'data/shows.json'));
  const shows = Array.isArray(raw) ? raw : raw.shows;
  const { moves, manual } = plan(shows, require(path.join(root, 'data/reviews.json')).reviews);
  console.log(`move: ${moves.length}, manual: ${manual.length}`);
  for (const m of manual) console.log(`  manual ${m.show.id}: ${m.reason}`);
  const cluster = planClusterMoves(shows, require(path.join(root, 'data/reviews.json')).reviews, new Set(moves.map((m) => m.show.id)), { acks: loadAcks() });
  for (const m of cluster) console.log(`  daily job will move ${m.show.id}: ${m.show.openingDate} (${m.show.openingDateSource || 'no source'}) to ${m.openingDate}`);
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
// opts.acks: rows of data/audit/opening-date-contradiction-ack.json (loadAcks()); the caller reads them.
function applyMoves(shows, reviews, opts = {}) {
  const { moves } = plan(shows, reviews);
  moves.push(...planClusterMoves(shows, reviews, new Set(moves.map((m) => m.show.id)), opts));
  const { newDuplicateFindings } = require('./lib/shows-duplicate-rule');
  const before = shows.map((x) => ({ ...x }));
  for (const m of moves) {
    m.prev = { openingDate: m.show.openingDate, openingDateSource: m.show.openingDateSource };
    m.show.openingDate = m.openingDate;
    m.show.openingDateSource = m.openingDateSource;
    if (m.clearPreviews) { m.prev.previewsStartDate = m.show.previewsStartDate; m.show.previewsStartDate = null; }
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

/** What the next daily run would move, without touching the caller's rows (health check, audit CLI). */
function previewMoves(shows, reviews, opts = {}) {
  return applyMoves(shows.map((s) => ({ ...s })), reviews, opts);
}
module.exports = { plan, applyMoves, previewMoves };
