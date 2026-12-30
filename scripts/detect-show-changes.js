#!/usr/bin/env node
/**
 * detect-show-changes.js
 *
 * Detects meaningful changes in show data by comparing current state
 * against the previous digest's currentState. Outputs a digest with
 * changes and current state for the notification sender.
 *
 * Opening-night changes are enriched with critic score, review breakdown,
 * and consensus text for the rich email template.
 *
 * Undelivered changes from the previous digest are carried forward so
 * notifications are never permanently lost if budget is exceeded.
 *
 * Usage: node scripts/detect-show-changes.js
 */

require('./lib/cli-help').exitOnHelp(module);
const { isStaleBaseline, stampDetectedAt } = require('./lib/follow-digest-prune');
const { closingAlertChange, holdDeferredClosingDates, prunePendingClosingChanges, isClosingType } = require('./lib/show-change-diff');
const { getShowConsensusText } = require('./lib/critic-consensus-lookup');
const { reviewIdentity, newlyPublishedReviews, sendGate, audienceLetter, awardCounts, diffShowUpdates, mergeSameType } = require('./lib/show-updates');
const { countVisibleAudienceReviews } = require('./lib/audience-review-count');
const { implausibleAudienceEntry } = require('./newsletter/audience-mover-guard.mjs');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// SHOW_UPDATES_AUDIT_DIR: tests point this at a scratch folder.
const AUDIT_DIR = process.env.SHOW_UPDATES_AUDIT_DIR || path.join(__dirname, '..', 'data', 'audit');
const DIGEST_PATH = path.join(AUDIT_DIR, 'show-changes-digest.json');
const CHECKPOINT_PATH = path.join(AUDIT_DIR, 'follow-send-checkpoint.json');
// SHOW_UPDATES_SLIM_DIR: backtests point this at an older copy of the slim files.
const SLIM_DIR = process.env.SHOW_UPDATES_SLIM_DIR || path.join(__dirname, '..', 'public', 'data', 'shows');

// What counts as news is Tom's trigger list (BRO-9318, Dec 14 2026), in
// scripts/lib/show-updates.js: any newly published review, the critic score's whole
// number, the audience letter grade, previews, opening, final two weeks,
// awards, lottery/rush, closing news. The old 3-review / 3-6 point / 5 point
// thresholds sent 2 emails in 30 days and are gone.

// Canonical Critic Score, straight from the show's slim public file — the
// same source scripts/lib/canonical-critic-scores.ts wraps (CLAUDE.md §3).
// Do NOT raw-mean data/reviews.json here: it diverges from what the site
// (and this email) claims to report on, and is far more volatile than the
// tier-weighted composite (score-stability incident, 2026-08-31: Oh, Mary!
// was reported as 82.4 -> 86.7 off a raw mean while the live cs barely moved).
function getCriticScore(showId) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(SLIM_DIR, `${showId}.json`), 'utf8'));
    // Raw value: rounding twice (to a tenth, then whole) turns 82.45 into 83.
    return typeof j.cs === 'number' ? j.cs : null;
  } catch {
    return null;
  }
}

const AUDIENCE_MIN_REVIEWS = require('../src/config/audience-grade.json').minReviews;

function loadJSON(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    console.warn(`  Warning: Could not load ${path.basename(filePath)}: ${err.message}`);
    return null;
  }
}

function hashCreativeTeam(creativeTeam) {
  if (!creativeTeam || !Array.isArray(creativeTeam)) return '';
  const sorted = creativeTeam
    .map(c => `${c.name || ''}:${c.role || ''}`)
    .sort()
    .join('|');
  return crypto.createHash('md5').update(sorted).digest('hex').slice(0, 12);
}

function formatDate(dateStr) {
  const d = new Date(dateStr + 'T12:00:00Z'); // avoid timezone shift
  return d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
}

function buildCurrentState(shows, reviews, lotteryRush, commercial, audienceBuzz, awards) {
  const state = {};

  if (!shows) return state;
  const showsList = shows.shows || shows;
  const showsArr = Array.isArray(showsList) ? showsList : Object.values(showsList);

  // Build review counts per show from reviews (score comes from the
  // canonical slim file, not a mean over these — see getCriticScore above)
  const reviewsByShow = {};
  if (reviews) {
    const reviewsList = reviews.reviews || reviews;
    const reviewsArr = Array.isArray(reviewsList) ? reviewsList : Object.values(reviewsList);
    for (const review of reviewsArr) {
      const sid = review.showId;
      if (!sid) continue;
      if (!reviewsByShow[sid]) reviewsByShow[sid] = [];
      reviewsByShow[sid].push(review);
    }
  }

  // Build lottery/rush map
  const lotteryMap = {};
  if (lotteryRush) {
    const lrShows = lotteryRush.shows || {};
    for (const [showId, data] of Object.entries(lrShows)) {
      const types = [];
      if (data.lottery) types.push('lottery');
      if (data.rush) types.push('rush');
      if (data.sro) types.push('sro');
      if (types.length) lotteryMap[showId] = types.join(',');
    }
  }

  // Build commercial map
  const commercialMap = {};
  if (commercial) {
    const commShows = commercial.shows || {};
    for (const [showId, data] of Object.entries(commShows)) {
      commercialMap[showId] = !!data.recouped;
    }
  }

  // Build audience buzz map
  const audienceBuzzShows = (audienceBuzz && audienceBuzz.shows) || {};
  const awardShows = (awards && awards.shows) || {};

  for (const show of showsArr) {
    const id = show.id || show.slug;
    if (!id) continue;

    // Only track open and previews shows (closed shows don't change)
    if (show.status === 'closed') continue;

    const reviewData = reviewsByShow[id] || [];
    const score = getCriticScore(id);
    // Audience grade exactly as the site shows it: none below the shared
    // review minimum (src/config/audience-grade.json).
    const buzz = audienceBuzzShows[id];
    const audienceReviews = buzz ? countVisibleAudienceReviews(buzz.sources, show) : 0;
    const graded = buzz && buzz.combinedScore != null && audienceReviews >= AUDIENCE_MIN_REVIEWS;

    state[id] = {
      status: show.status || 'unknown',
      reviewCount: reviewData.length,
      ...reviewIdentity(reviewData),
      score,
      criticRounded: score != null ? Math.round(score) : null,
      audienceGrade: graded ? audienceLetter(buzz.combinedScore) : null,
      audienceScore: graded ? Math.round(buzz.combinedScore * 10) / 10 : null,
      audienceReviews,
      audienceTrusted: graded ? !implausibleAudienceEntry(buzz, show) : true,
      awards: awardCounts(awardShows[id]),
      openingDate: show.openingDate || null,
      closingDate: show.closingDate || null,
      crewHash: hashCreativeTeam(show.creativeTeam),
      lotteryTypes: lotteryMap[id] || null,
      recouped: commercialMap[id] || false,
    };
  }

  return state;
}

// A show's newly published reviews, most important outlets first, then newest.
function findNewReviews(showReviews, prev, prevAt, now) {
  const { getOutletTier } = require('./lib/review-normalization');
  const found = newlyPublishedReviews(showReviews, prev, { prevAt, now });
  found.fresh.sort((a, b) => (getOutletTier(a.outletId) - getOutletTier(b.outletId))
    || String(b.publishDate || '').localeCompare(String(a.publishDate || '')));
  return found;
}

function openingMessage(current, show) {
  if (current.score == null || !current.reviewCount) return 'Opened officially; critic reviews are on the way';
  const { getScoreTierId, SCORE_TIER_LABELS } = require('./lib/score-tiers');
  const rounded = Math.round(current.score);
  const label = SCORE_TIER_LABELS[getScoreTierId(rounded, require('./lib/market-label').getTierMarket(show))];
  return `Opened: critic score ${rounded} (${label}) from ${current.reviewCount} reviews`;
}

function detectChanges(currentState, previousState, extras) {
  const changes = {};
  const reviews = extras?.reviews;
  const consensus = extras?.consensus;
  const showsMap = extras?.showsMap || {};
  const now = extras?.now || new Date();

  const allReviews = [];
  if (reviews) {
    const reviewsList = reviews.reviews || reviews;
    const reviewsArr = Array.isArray(reviewsList) ? reviewsList : Object.values(reviewsList);
    allReviews.push(...reviewsArr);
  }
  const reviewsByShow = new Map();
  for (const r of allReviews) {
    if (!reviewsByShow.has(r.showId)) reviewsByShow.set(r.showId, []);
    reviewsByShow.get(r.showId).push(r);
  }

  for (const [showId, current] of Object.entries(currentState)) {
    const prev = previousState[showId];
    if (!prev) continue; // New show — don't report (no baseline)

    const showChanges = [];
    let openingNight = false;

    if (current.status !== prev.status && prev.status === 'previews' && current.status === 'open') {
      openingNight = true;
      const showReviews = (reviewsByShow.get(showId) || []).filter(r => r.assignedScore != null);
      const show = showsMap[showId];
      showChanges.push({
        type: 'opening-night',
        message: openingMessage(current, show),
        score: current.score,
        reviewCount: current.reviewCount,
        positive: showReviews.filter(r => r.assignedScore >= 65).length,
        mixed: showReviews.filter(r => r.assignedScore >= 55 && r.assignedScore < 65).length,
        negative: showReviews.filter(r => r.assignedScore < 55).length,
        consensusText: getShowConsensusText(consensus, showId, show?.slug),
        showType: show?.type || null,
        venue: show?.venue || null,
      });
    }

    // Closing date news — pure diff + 60-day window: scripts/lib/show-change-diff.js
    const closingChange = closingAlertChange(prev.closingDate, current.closingDate, extras?.now);
    if (closingChange === 'closing-announced') {
      showChanges.push({ type: 'closing-announced', closingDate: current.closingDate, message: `Closing announced: last performance ${formatDate(current.closingDate)}` });
    } else if (closingChange === 'closing-extended') {
      showChanges.push({ type: 'closing-extended', closingDate: current.closingDate, message: `Extended through ${formatDate(current.closingDate)}` });
    } else if (closingChange === 'closing-shortened') {
      showChanges.push({ type: 'closing-shortened', closingDate: current.closingDate, message: `Closing moved up to ${formatDate(current.closingDate)}` });
    }

    // Tom's triggers: previews, any new review, score whole number, audience
    // grade, final two weeks, awards (scripts/lib/show-updates.js).
    const upd = diffShowUpdates(prev, current, {
      now,
      openingNight,
      newReviews: () => findNewReviews(reviewsByShow.get(showId) || [], prev, extras?.prevAt, now),
    });
    // A closing line for the same date already says it; skip "final two weeks".
    const closingLine = showChanges.some(c => isClosingType(c.type) && c.closingDate === current.closingDate);
    showChanges.push(...upd.changes.filter(c => !(closingLine && c.type === 'final-weeks')));
    current.finalWeeksFor = upd.finalWeeksFor;
    // The stored grade is the last one readers were told, not today's raw one;
    // audienceGradeNow is what the site shows today (the email card uses it).
    current.audienceGradeNow = current.audienceGrade;
    Object.assign(current, upd.audience);

    // Lottery / rush added
    if (current.lotteryTypes && current.lotteryTypes !== prev.lotteryTypes) {
      const newTypes = current.lotteryTypes.split(',')
        .filter(t => !prev.lotteryTypes || !prev.lotteryTypes.includes(t));
      const words = { lottery: 'a digital lottery', rush: 'rush tickets', sro: 'standing room tickets' };
      const named = newTypes.map(t => words[t]).filter(Boolean);
      if (named.length) {
        showChanges.push({
          type: 'lottery-added',
          message: `Cheaper tickets now available: ${named.join(' and ')}`,
        });
      }
    }

    if (showChanges.length > 0) {
      changes[showId] = showChanges;
    }
  }

  return changes;
}

function main() {
  console.log('Detecting show changes...\n');

  // Too soon after the last email: leave the digest alone, so next week's run
  // still compares against the state readers were last told about.
  const readOrNull = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
  const lastSentAt = readOrNull(DIGEST_PATH)?.lastSentAt || null;
  if (sendGate({ lastSentAt }, readOrNull(CHECKPOINT_PATH)) !== 'run') {
    console.log('The last email went out less than four days ago; one a week, so this week\'s news is not collected yet.');
    return;
  }

  const dataDir = path.join(__dirname, '..', 'data');

  // Load current data
  const shows = loadJSON(path.join(dataDir, 'shows.json'));
  const reviews = loadJSON(path.join(dataDir, 'reviews.json'));
  const lotteryRush = loadJSON(path.join(dataDir, 'lottery-rush.json'));
  const commercial = loadJSON(path.join(dataDir, 'commercial.json'));
  const audienceBuzz = loadJSON(path.join(dataDir, 'audience-buzz.json'));
  const consensus = loadJSON(path.join(dataDir, 'critic-consensus.json'));
  const awards = loadJSON(path.join(dataDir, 'awards.json'));

  if (!shows) {
    console.error('ERROR: Could not load shows.json — cannot detect changes');
    process.exit(1);
  }

  // Build shows map for enrichment
  const showsList = shows.shows || shows;
  const showsArr = Array.isArray(showsList) ? showsList : Object.values(showsList);
  const showsMap = {};
  for (const s of showsArr) {
    if (s.id || s.slug) showsMap[s.id || s.slug] = s;
  }

  // Build current state
  const currentState = buildCurrentState(shows, reviews, lotteryRush, commercial, audienceBuzz, awards);
  console.log(`Built current state for ${Object.keys(currentState).length} shows`);

  // Load previous digest
  let previousState = {};
  let prevPendingChanges = {};
  let staleBaseline = false;
  let prevAt = null;
  try {
    const prevDigest = JSON.parse(fs.readFileSync(DIGEST_PATH, 'utf8'));
    previousState = prevDigest.currentState || {};
    prevAt = prevDigest.generatedAt || null;
    // A baseline weeks old would re-detect everything since then and email it
    // as news (BRO-4897: the digest sat at 2026-02-09 for eight months).
    staleBaseline = isStaleBaseline(prevDigest.generatedAt);
    // Carry forward any undelivered changes from previous run
    prevPendingChanges = prevDigest.changes || {};
    console.log(`Loaded previous state with ${Object.keys(previousState).length} shows`);
    const pendingCount = Object.keys(prevPendingChanges).length;
    if (pendingCount > 0) {
      console.log(`  (${pendingCount} shows have pending undelivered changes)`);
    }
  } catch {
    console.log('No previous digest found — first run, establishing baseline');
  }

  // Detect new changes (none on a stale baseline: record today's state only)
  const newChanges = staleBaseline
    ? {}
    : stampDetectedAt(detectChanges(currentState, previousState, { reviews, consensus, showsMap, prevAt }));
  if (staleBaseline) {
    console.log('Previous digest is a stale baseline — re-baselining, dropping pending changes, nothing will be sent');
    prevPendingChanges = {};
  }

  // Merge: pending undelivered changes + newly detected, by change TYPE —
  // not a wholesale per-show overwrite. A wholesale overwrite silently drops
  // any pending-but-undelivered change (e.g. a social-tier-buzzing entry
  // queued by detect-social-tier-changes.js, which runs AFTER this script)
  // whenever the show also gets a same-run structural change detected here
  // (cast/status/score/etc) — the debounce state for that dropped change may
  // already be "consumed," so it can never be re-queued. Same-type entries
  // still take the fresher (newly detected) version; different-type pending
  // entries are preserved alongside the new ones.
  // Queued closing news is re-checked against today's date (60-day window,
  // still the show's current date) before it is carried forward.
  const changes = prunePendingClosingChanges(prevPendingChanges, currentState);
  // A queued "final two weeks" for a date that has since moved is stale.
  for (const [showId, list] of Object.entries(changes)) {
    const now = currentState[showId];
    changes[showId] = list.filter(c => c.type !== 'final-weeks' || (now && now.closingDate === c.closingDate));
    if (!changes[showId].length) delete changes[showId];
  }
  // A stale baseline skips detection; keep the per-show memory it would have carried.
  if (staleBaseline) {
    for (const [showId, cur] of Object.entries(currentState)) {
      const prev = previousState[showId];
      if (prev && prev.finalWeeksFor) cur.finalWeeksFor = prev.finalWeeksFor;
    }
  }
  for (const [showId, newShowChanges] of Object.entries(newChanges)) {
    const pending = changes[showId] || [];
    const newTypes = new Set(newShowChanges.map(c => c.type));
    // A new closing change replaces every queued closing change (announced,
    // extended, shortened): only the latest date is news.
    const hasNewClosing = newShowChanges.some(c => isClosingType(c.type));
    const preserved = pending.filter(c => !newTypes.has(c.type) && !(hasNewClosing && isClosingType(c.type)));
    // Same kind of news folds into one line ("score 70 to 74", review counts
    // add up); a score that went back where it was drops out.
    const merged = newShowChanges
      .map(c => mergeSameType(pending.find(p => p.type === c.type), c))
      .filter(Boolean);
    changes[showId] = [...preserved, ...merged];
    if (!changes[showId].length) delete changes[showId];
  }

  const changedShowCount = Object.keys(changes).length;
  const totalChanges = Object.values(changes).reduce((sum, arr) => sum + arr.length, 0);

  console.log(`\nDetected ${Object.keys(newChanges).length} newly changed shows`);
  console.log(`Total pending: ${totalChanges} changes across ${changedShowCount} shows`);
  for (const [showId, showChanges] of Object.entries(changes)) {
    console.log(`  ${showId}:`);
    for (const change of showChanges) {
      console.log(`    - [${change.type}] ${change.message}`);
    }
  }

  // Write digest
  const digest = {
    generatedAt: new Date().toISOString(),
    lastSentAt,
    // A far-off new closing date stays out of the baseline until it is within
    // 60 days, so it is reported then rather than never.
    currentState: staleBaseline ? currentState : holdDeferredClosingDates(currentState, previousState),
    changes,
  };

  fs.mkdirSync(path.dirname(DIGEST_PATH), { recursive: true });
  fs.writeFileSync(DIGEST_PATH, JSON.stringify(digest, null, 2));
  console.log(`\nDigest written to ${DIGEST_PATH}`);
}

if (require.main === module) main();

module.exports = { detectChanges, buildCurrentState };
