#!/usr/bin/env node
/**
 * Turn recorded national-tour roundup candidates into digest rows
 * (BRO-4211 Phase E). scrape-bww-reviews.js --landing-discover writes
 * data/audit/tour-roundup-candidates.json; this routes each open one through
 * routeAlert once per row (notifiedAt). Rows whose show has since gained a tour
 * entry are dropped from the file.
 *
 * None of this is an owner decision (owner 2026-10-30: "these are all silly
 * ones that a model can make the decision on"; 90 of 93 digest decisions were
 * tour candidates). A row files a worker card (disposition 'auto'). A tour that has already ended is not
 * routed at all: create-tour-entries.js re-checks its evidence every day and
 * creates it once a closing is confirmed, and an untracked closed tour is the
 * safe default. shouldRouteTourCandidate() is the rule; its test pins it.
 *
 * Run by scrape-new-aggregators.yml's scrape-bww-landing job, whose commit step
 * stages the candidates file and the alert-router files.
 *
 * Usage: node scripts/route-tour-candidates.js [--dry-run]
 */

const fs = require('fs');
const path = require('path');
const { openTourCandidates, candidateParentId, candidateKey, candidateBaseKey, tourCandidateAlertKey, hasAmbiguousTourWork, resolveRetiredTourCandidates, resolveStaleTourCandidateConditions, tourCandidateTitle, applyTourCreationResults, shouldRouteTourCandidate, TOUR_CANDIDATE_ROUTING } = require('./lib/tour-roundup-candidate');
// BRO-9550: unclassified pages skip the alert only while the tour-page vote is settling them (its last --apply run
// is recent and its backtest gate is open).
const VOTE_SETTLES = (() => {
  try {
    const st = JSON.parse(require('fs').readFileSync(require('path').join(__dirname, '..', 'data', 'audit', 'tour-page-votes.json'), 'utf8'));
    return require('./lib/tour-page-vote').voteSettles(st && st._health);
  } catch { return false; }
})();
const routable = (c) => shouldRouteTourCandidate(c, { voteSettles: VOTE_SETTLES });
const { routeAlert, resolveCondition, removeDigestLines, loadLedger } = require('./lib/owner-alert-router');
const { hasHelpFlag } = require('./lib/cli-help.js');

const USAGE = `route-tour-candidates.js — route national-tour roundup candidates to the owner digest.

Usage:
  node scripts/route-tour-candidates.js [--dry-run]
  node scripts/route-tour-candidates.js --help, -h    print this usage and exit
`;

const ROOT = path.join(__dirname, '..');
const FILE = path.join(ROOT, 'data', 'audit', 'tour-roundup-candidates.json');

async function main() {
  if (hasHelpFlag(process.argv.slice(2))) { console.log(USAGE); return; }
  const dryRun = process.argv.includes('--dry-run');
  if (!fs.existsSync(FILE)) { console.log('No tour candidates recorded.'); return; }
  const rows = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  // Backfill decisions recorded before the create step carried them on rows.
  // Missing audits are normal before the first create run. Malformed ones fail
  // closed, rather than sending tasks whose evidence we cannot read.
  let results = [];
  try { results = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'audit', 'tour-autocreate.json'), 'utf8')).results || []; }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
  const decisionsChanged = applyTourCreationResults(rows.filter(c => !c.createOutcome),
    results.filter(r => r.outcome === 'skip-duplicate-schedule' || /names \d+ different Broadway works \(.*\); which one tours is not clear$/.test(r.skip || '')));
  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'shows.json'), 'utf8'));
  const shows = Array.isArray(raw) ? raw : raw.shows;
  if (!dryRun) resolveRetiredTourCandidates(rows, shows, { resolveCondition, removeDigestLines });
  const open = openTourCandidates(rows, shows);
  // Each candidate is sent ONCE (notifiedAt), as one worker card; a later
  // landing run doesn't send it again. A failed send
  // leaves notifiedAt unset so the next run retries that row only.
  let sent = 0;
  // Rows routed before 2026-10-30 went out as owner decisions. Their ledger
  // rows are resolved below (resolveStaleTourCandidateConditions skips only
  // routable keys); a routable one is routed again as a worker card.
  for (const c of open) {
    if (c.notifiedAt && c.routing !== TOUR_CANDIDATE_ROUTING && routable(c) && !hasAmbiguousTourWork(c)) {
      if (!dryRun) { for (const k of new Set([candidateKey(c), candidateBaseKey(c)])) resolveCondition(`tour-candidate:${k}`, { reason: 'Re-routed to a worker card, not an owner decision' }); removeDigestLines([`tour-candidate:${candidateKey(c)}`, `digest-needs-you:${tourCandidateTitle(c)}`]); }
      delete c.notifiedAt;
    }
  }
  const standing = new Set();
  const ledger = loadLedger();
  for (const c of open) {
    if (dryRun && c.createOutcome === 'skip-duplicate-schedule') {
      console.log(`[dry-run] not suggesting: ${c.title} (${candidateKey(c)}): ${c.createReason}`);
    }
    const ambiguousWork = hasAmbiguousTourWork(c);
    const key = tourCandidateAlertKey(c);
    if (!ambiguousWork && c.notifiedAt) continue;
    if (!routable(c)) continue;
    // A tour found running on Tours To You (BRO-4325) gets two weeks for
    // create-tour-entries.js to confirm it (a launch next week, a Wikipedia
    // edit) before the owner is asked.
    const found = c.source === 'tourstoyou';
    if (found && Date.now() - Date.parse(c.firstSeen || 0) < 14 * 86400000) continue;
    // Not launched yet: create-tour-entries.js decides it once it has.
    if (found && c.segmentStart && c.segmentStart > new Date().toISOString().slice(0, 10)) continue;
    if (ambiguousWork) {
      if (standing.has(key)) continue;
      standing.add(key);
      if (ledger.conditions?.[`tour-candidate:${key}`]?.status === 'open') continue;
    }
    const parentId = candidateParentId(c);
    console.log(`${dryRun ? '[dry-run] would suggest' : 'suggesting'}: ${c.title} (${key}) ← ${c.url}`);
    if (dryRun) continue;
    try {
      await routeAlert({
        conditionKey: `tour-candidate:${key}`,
        // One card per tour (BRO-8794): the ledger key carries the run's
        // segment date or page URL, the card key only the tour.
        cardKey: `tour-candidate:${candidateBaseKey(c)}`,
        title: tourCandidateTitle(c),
        severity: 'info',
        // A worker card at once, never an owner decision (see header). Not a
        // digest fix row: this is sent once (notifiedAt), and digest-autofix
        // only files a row seen for 72h, so it would never reach a worker.
        disposition: 'auto',
        cardAction: 'Investigate',
        decision: false,
        url: c.url,
        description: ambiguousWork ? `The ${c.title} schedule matches multiple distinct works. Identify which production tours from independent evidence (the tour's own site, venue listings: producer and credits), then record the answer in data/tour-page-classes.json under slug ${c.tourScheduleSlug}: class production with parentId of the tracked production it tours, or with title and type and no parentId when it is none of them (a standalone tour), or event to stop tracking the page. That entry settles this card and every row of the page. create-tour-entries.js then creates the tour once its launch is confirmed (a standalone one too, BRO-9400). ${c.createReason}` : `${c.needsClassification
          ? `Tours To You lists ${c.title} touring since ${c.segmentStart}, but it matches no tracked production and Wikipedia doesn't say it is a musical or play, so it wasn't added automatically. Add it to data/tour-page-classes.json as slug ${c.tourScheduleSlug} (class production with title and type, or event/aggregator to stop asking).`
          : found
          ? (c.ambiguous
            ? `Tours To You lists two ${c.title} tours running at once (${c.ambiguous}), so which one to track wasn't decided automatically.`
            : `Tours To You lists a ${c.title} tour ${c.ended ? `from ${c.segmentStart} through ${c.segmentEnd}, but its launch or closing is unconfirmed` : `running since ${c.segmentStart}, but Wikipedia doesn't confirm its launch`}, so it wasn't added automatically.`)
          : `BroadwayWorld published a national-tour review roundup for ${c.title} (${parentId}), which has no tour entry.`} ${c.needsClassification ? '' : parentId ? `Add a category:'tour' entry with tourOf:${parentId} (the production it tours; any market counts), then run node scripts/sweep-tour-reviews.js --tour=<id>.` : `Add a category:'tour' entry with tourScheduleSlug:${c.tourScheduleSlug} and no tourOf (a standalone tour), then run node scripts/sweep-tour-reviews.js --tour=<id>.`}`,
        cooldownHours: 24 * 30,
      });
      c.notifiedAt = new Date().toISOString();
      c.routing = TOUR_CANDIDATE_ROUTING;
      sent++;
    } catch (e) {
      console.log(`  [WARN] ${key}: ${e.message} (will retry next run)`);
    }
  }
  // Roundup-only rows (no show to suggest a tour for) wait for the Tours To You
  // pairing step; they are not suggestions here but must survive the rewrite (BRO-4931).
  const keep = rows.filter(r => (!r.broadwayShowId && !r.key) || String(r.key || '').startsWith('roundup:') || open.includes(r));
  // Rejected duplicate schedules and ended tours also close old conditions.
  if (!dryRun) resolveStaleTourCandidateConditions(open.filter(routable).map(tourCandidateAlertKey), loadLedger(), { resolveCondition, removeDigestLines }, open);
  if (!dryRun && (sent > 0 || decisionsChanged || keep.length !== rows.length)) {
    fs.writeFileSync(FILE, JSON.stringify(keep, null, 2) + '\n');
    if (keep.length !== rows.length) console.log(`Dropped ${rows.length - keep.length} candidate(s) with tracked or retired tours, or no longer eligible.`);
  }
  console.log(`${open.length} open tour candidate(s).`);
}

main().catch(e => { console.error(e); process.exit(1); });
