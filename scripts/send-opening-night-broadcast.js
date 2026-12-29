#!/usr/bin/env node
// person-hold-ok-file needs-a-human-text: broadcast emails are the owner's to send by hand (owner rule Dec 16); a forced draft waits for him by design
/**
 * send-opening-night-broadcast.js
 *
 * Creates a Resend DRAFT broadcast when a show opens and has enough reviews.
 * Owner logs into Resend, reviews the draft, and clicks Send manually.
 * Code never calls /broadcasts/{id}/send.
 *
 * Reads shows.json, reviews.json, critic-consensus.json, subscribers.json,
 * and opening-night-sent.json.
 *
 * Multiple shows opening the same night are coalesced into a single email.
 *
 * Usage: node scripts/send-opening-night-broadcast.js [--dry-run] [--lookback=DAYS] [--market=broadway|west-end] [--send-to=EMAIL] [--subject="..."]
 *
 * --send-to=EMAIL  Preview mode: send a single transactional email via Resend (not a broadcast/draft).
 *                  Use this to review the email rendering before a real draft is created.
 *
 * Env: RESEND_API_KEY, RESEND_BROADWAY_AUDIENCE_ID, RESEND_WE_AUDIENCE_ID, OWNER_EMAIL, DISCORD_WEBHOOK_ALERTS
 */

require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
const fs = require('fs');
const path = require('path');
const { routeAlert } = require('./lib/owner-alert-router');
const {
  postJSON, buildBroadcastOpeningNightHtml: buildBroadcastOpeningNightHtmlRaw, buildBroadcastSubjectLine, buildUnsubscribeUrl, siteNameForMarket, buildReplyToAddress,
} = require('./lib/email-templates');
const { applyUtm } = require('./lib/email-utm');
const { isLondonMarket } = require('./lib/venue-classification');
const { countReviewVerdicts } = require('./lib/review-breakdown');

// Wrap the HTML builder so every send/draft path picks up GA4/PostHog UTM
// attribution (idempotent — see scripts/lib/email-utm.js). Campaign is the
// show set so opening-night traffic can be grouped per show in analytics.
function buildBroadcastOpeningNightHtml(shows, sendTo, market) {
  const html = buildBroadcastOpeningNightHtmlRaw(shows, sendTo, market);
  const campaign = `opening-${(shows || []).map(s => s.showId).filter(Boolean).join('-') || market}`;
  return applyUtm(html, { source: 'opening-night', campaign, listLink: true });
}
const { checkPreviewDedup } = require('./lib/preview-dedup');
const { draftUpdateSubject, numbersFromEmailRows, isUnsentDraft, unsentDraftUpdatePlan, stampDraftUpdate, unsentDraftShowsForUpdate } = require('./lib/broadcast-refresh');
const { shortDate } = require('./lib/closing-line');
const { getShowConsensusText } = require('./lib/critic-consensus-lookup');
const { acquireSendLock, releaseSendLock } = require('./lib/send-lock');
const { upsertBroadcastDraft, makeResendRequest, RESEND_BROADCASTS_URL } = require('./lib/resend-draft-upsert');
const { draftLockRecheckBlockReason } = require('./lib/broadcast-lock-recheck');
const {
  syncTrackerToOrigin: syncTrackerToOriginShared,
  mergeTrackerEntries,
  clearTrackerEntries,
  SYNC_REPO,
  SYNC_REMOTE_PATH,
} = require('./lib/opening-night-tracker-sync');

const { hasHelpFlag } = require('./lib/cli-help.js');
const { resolveShowFormatForShow } = require('./lib/show-format');
const { priorRunClassifier } = require('./lib/prior-run-sibling');
const { copiesWithPrimaryPresent } = require('./lib/opening-night-lane/lane-copy-guard');
// BRO-8904: the email counts the reviews the rebuild keeps. A syndicated copy (or a teaser beside its complete copy) is
// the rebuild's to drop, so it is never counted here, whatever reviews.json holds at send time.
const withoutSyndicatedCopies = (rows, show) => { const copies = copiesWithPrimaryPresent(rows, rows, { show }); return rows.filter((r) => !copies.has(r)); };

const USAGE = `send-opening-night-broadcast.js — Creates a Resend DRAFT broadcast when a show opens and has enough reviews.

Usage:
  node scripts/send-opening-night-broadcast.js [options]
  node scripts/send-opening-night-broadcast.js --help, -h    print this usage and exit
`;
const DRY_RUN = process.argv.includes('--dry-run');
const LOOKBACK_ARG = process.argv.find(a => a.startsWith('--lookback='));
const LOOKBACK_DAYS = LOOKBACK_ARG ? parseInt(LOOKBACK_ARG.split('=')[1], 10) : 2;
const { topicIdFor } = require('../src/lib/email-topics.js');
const MARKET_ARG = process.argv.find(a => a.startsWith('--market='));
const MARKET = MARKET_ARG ? MARKET_ARG.split('=')[1] : 'broadway'; // 'broadway' or 'west-end'
const SEND_TO_ARG = process.argv.find(a => a.startsWith('--send-to='));
const SEND_TO = SEND_TO_ARG ? SEND_TO_ARG.split('=')[1] : null; // Preview mode: send to single email only
// --shows=ID1,ID2,... — restrict broadcast to this exact set of show IDs.
// Used by opening-night-broadcast.yml to enforce its readiness gate (Broadway 10+ reviews) which is
// stricter than this script's internal MIN_REVIEWS. Without this allow-list, a workflow run
// triggered for one ready show would re-discover and broadcast every other recently-opened
// show in the same market that meets only the looser internal threshold.
const SHOWS_ARG = process.argv.find(a => a.startsWith('--shows='));
const ALLOWED_SHOW_IDS = SHOWS_ARG ? new Set(SHOWS_ARG.split('=')[1].split(',').map(s => s.trim()).filter(Boolean)) : null;
// --recreate-draft: delete the old Resend draft (if any) and create a fresh one.
// Use this after fixing a bug in the email template — clears completed flag so the script
// doesn't bail with "already broadcast". Safe: only creates a draft, never calls /send.
const RECREATE_DRAFT = process.argv.includes('--recreate-draft');
// --force-create-draft: bypass the readiness gate (scripts/lib/score-confidence-gate.js).
// Always combine with --shows= to target a specific show. Still draft-only — never calls /send.
// For revivals or niche shows where T1 outlets are unlikely to cover; owner manually reviews the
// draft in Resend UI and decides whether to send.
const FORCE_CREATE_DRAFT = process.argv.includes('--force-create-draft');
// --update-unsent-draft (BRO-6634): for shows whose Resend draft is still
// unsent, PATCH that same draft in place with the current numbers and email
// the owner that it changed. Skips (exit 0) when the draft already shows these
// numbers, when no unsent draft is recorded, or when a live Resend GET does not
// say `draft`. The draft keeps its id and link; nothing is deleted. Never
// calls /send, never combined with --send-to/--recreate-draft/--force-create-draft
// (the confidence gate still applies, so a not-ready show leaves the draft alone).
const UPDATE_UNSENT = process.argv.includes('--update-unsent-draft');
// --subject="..." — override the generated subject line for this run. For one-off wording
// (return engagements, transfers) without touching the shared template. Applies to both the
// draft and the [PREVIEW] variant, and still passes the FORBIDDEN_SUBJECT_WORDS safety check.
const SUBJECT_ARG = process.argv.find(a => a.startsWith('--subject='));
const SUBJECT_OVERRIDE = SUBJECT_ARG ? SUBJECT_ARG.split('=').slice(1).join('=').trim() : null;

const DATA_DIR = path.join(__dirname, '..', 'data');
const SHOWS_PATH = path.join(DATA_DIR, 'shows.json');
const REVIEWS_PATH = path.join(DATA_DIR, 'reviews.json');
const CONSENSUS_PATH = path.join(DATA_DIR, 'critic-consensus.json');
const SUBSCRIBERS_PATH = path.join(DATA_DIR, isLondonMarket(MARKET) ? 'subscribers-westend.json' : 'subscribers.json');
const SENT_PATH = path.join(DATA_DIR, 'opening-night-sent.json');
// SYNC_REPO / SYNC_REMOTE_PATH are re-exported (via require above) from
// scripts/lib/opening-night-tracker-sync.js, which owns the sync target
// documentation.
const EXPRESS_COMPLETED_PATH = path.join(DATA_DIR, 'audit', 'opening-night-express-completed.json');

const MOBILE_SHOWS_PATH = path.join(__dirname, '..', 'public', 'data', 'mobile-shows.json');
const OUTLET_REGISTRY_PATH = path.join(DATA_DIR, 'outlet-registry.json');
const FROM_EMAIL = 'updates@broadwayscorecard.com';
// `updates@` sends but does not receive (Resend-verified sender; the domain's
// MX is ImprovMX and has no `updates@` alias). Every subscriber-facing send
// carries a Reply-To that reaches the owner's inbox — see buildReplyToAddress.
const REPLY_TO = buildReplyToAddress();
const SITE_NAME = siteNameForMarket(MARKET);
// Readiness floors live in scripts/lib/score-confidence-gate.js (BRO-6242), shared
// with the social autopost so "the reviews are in" means the same thing everywhere.
const { evaluateScoreConfidence, getConfidenceFloors, draftMayProceed } = require('./lib/score-confidence-gate');
const { evaluateBroadcastReadiness, BROADWAY_MIN, WEST_END_MIN } = require('./lib/broadcast-readiness');


function loadJSON(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function saveSentData(data) {
  try {
    fs.writeFileSync(SENT_PATH, JSON.stringify(data, null, 2));
  } catch (err) {
    console.error(`ERROR: Failed to save sent-tracking data to ${SENT_PATH}: ${err.message}`);
    console.error('WARNING: Sent-tracking state may be lost — risk of duplicate sends on next run');
  }
}

/**
 * Thin wrapper over the shared scripts/lib/opening-night-tracker-sync.js
 * helper, binding this script's DRY_RUN flag. See that module for the full
 * sync strategy + skip conditions. Kept as a local `syncTrackerToOrigin` name
 * (rather than calling the shared export directly at each call site) so
 * existing tests/imports (scripts/test-sync-tracker.js,
 * scripts/send-opening-night-broadcast.test.mjs) keep working unchanged.
 */
function syncTrackerToOrigin(localData, opts = {}) {
  return syncTrackerToOriginShared(localData, { ...opts, dryRun: DRY_RUN });
}

/**
 * Marks a draft (or preview) as complete in the in-memory tracker, persists it
 * locally, and syncs it to origin/main. BRO-60: previously only the SEND_TO
 * (preview) path called syncTrackerToOrigin — a real Resend draft creation saved
 * locally via saveSentData() but never synced, so a CLI-created draft's
 * completed:true state was invisible to origin until the next scheduled CI
 * commit, same class of divergence as the 2026-04-11 preview incident this
 * function's sibling comment describes. Exported for unit testing.
 */
function recordDraftCompletion(sentData, broadcastKey, showsForEmail, draftInfo) {
  const completionData = {
    draftCreatedAt: new Date().toISOString(),
    // draftInfo may override draftStatus: adopting a broadcast Resend already
    // shows as sent (BRO-3493) records its real status.
    draftStatus: 'draft',
    // BRO-6634: the numbers this draft carries, so a later change rebuilds it.
    draftNumbers: numbersFromEmailRows(showsForEmail),
    ...draftInfo,
    completed: true,
    sentAt: null,
    recipientCount: null,
  };
  sentData.shows[broadcastKey] = completionData;
  for (const s of showsForEmail) {
    sentData.shows[s.showId] = { ...completionData, broadcastKey };
  }
  saveSentData(sentData);
  syncTrackerToOrigin(sentData);
  return completionData;
}

/**
 * BRO-3493 gap 2: re-read the tracker from disk after the send lock is won and
 * fold it into the in-memory copy, so (a) eligibility is re-checked against
 * what a run that held the lock before us wrote, and (b) our own later
 * saveSentData() does not overwrite that run's records with our stale copy.
 * Scope: this sees writers on the SAME disk only. Across machines, CI runs
 * are serialized by the workflow's broadcast-send concurrency group (a run
 * starts after the previous one committed), and a duplicate draft from a CLI
 * vs CI overlap is caught by the Resend name lookup in the draft path.
 * Mutates and returns sentData.
 */
function refreshTrackerUnderLock(sentData) {
  const fresh = loadJSON(SENT_PATH);
  if (!fresh || !fresh.shows) return sentData;
  const merged = mergeTrackerEntries(fresh, sentData);
  sentData.shows = merged.shows;
  return sentData;
}

/**
 * Shows a run works on (BRO-7386).
 * - --update-unsent-draft: the shows of the market's unsent drafts in the
 *   tracker, narrowed by --shows. No opening-date lookback: the draft exists,
 *   so it follows the numbers for as long as it sits unsent.
 * - otherwise: shows opened within the lookback, narrowed by --shows (the
 *   workflow passes its readiness-gated set there).
 * @returns {{shows: object[], emptyReason: string, message?: string}}
 */
const { LATE_OPENING_MAX_AGE_DAYS } = require('./lib/roundup-covered-drafts');
function selectCandidateShows(showsList, sentShows, { updateUnsent, lookbackDays, allowedIds, market, lateIds = null }) {
  if (updateUnsent) {
    return {
      shows: unsentDraftShowsForUpdate(sentShows, showsList, market, allowedIds),
      emptyReason: 'No unsent draft for these shows — nothing to update',
    };
  }
  let shows = findRecentlyOpenedShows(showsList, lookbackDays);
  // BRO-9409: late-dated openings (date filled in after the window, never
  // drafted) the workflow put on the allow-list. Only those exact ids get the
  // wider window; every other --shows caller keeps its --lookback.
  if (allowedIds && lateIds && lateIds.size) {
    const have = new Set(shows.map(s => s.id || s.slug));
    const extra = findRecentlyOpenedShows(showsList, Math.max(lookbackDays, LATE_OPENING_MAX_AGE_DAYS))
      .filter(s => lateIds.has(s.id || s.slug) && !have.has(s.id || s.slug));
    shows = shows.concat(extra);
  }
  if (shows.length === 0) return { shows, emptyReason: 'No recently opened shows — nothing to broadcast' };
  // Apply --shows allow-list (if provided). The workflow uses this to enforce its
  // stricter readiness gate (Broadway 10+ scored reviews) — see SHOWS_ARG comment above.
  if (!allowedIds) return { shows, emptyReason: '' };
  const before = shows.length;
  shows = shows.filter(s => allowedIds.has(s.id || s.slug));
  return {
    shows,
    message: `--shows allow-list: ${shows.length}/${before} shows passed (allowed: ${[...allowedIds].join(',')})`,
    emptyReason: 'No allowed shows match recently opened set — nothing to broadcast',
  };
}

/**
 * Find shows that opened within the last N days.
 */
function findRecentlyOpenedShows(shows, lookbackDays) {
  const now = new Date();
  const cutoff = new Date(now);
  cutoff.setDate(cutoff.getDate() - lookbackDays);
  cutoff.setHours(0, 0, 0, 0);

  return shows.filter(s => {
    if (s.status !== 'open' || !s.openingDate) return false;
    // Opera shows: skip broadcast entirely. Broadway subscribers did not opt in
    // to opera coverage; treating an opera opening as a Broadway broadcast would
    // be perceived as off-topic spam by ~160 subscribers. Proper Resend audience
    // segmentation is a separate card; until then, fail-closed.
    if (s.type === 'opera') return false;
    // Filter by market
    if (isLondonMarket(MARKET)) {
      // True West End only. isLondonMarket(category) is TRUE for off-west-end,
      // so gating on it would sweep OWE openings (Globe/fringe/kids shows) into
      // a WE broadcast — WE subscribers did not opt into off-West-End, exactly
      // as Broadway excludes off-broadway below. Require the exact category.
      if (s.category !== 'west-end') return false;
    } else {
      // True Broadway only, same allowlist shape as the West End branch above.
      // BRO-159: a denylist (exclude off-broadway/regional/London) silently
      // admits any future category value — e.g. an enumerated 'off-off-broadway'
      // would inherit Broadway broadcast eligibility by default. Require the
      // exact category instead. Intentionally NOT isBroadwayCategory()
      // (venue-classification.js) — that helper treats a missing category as
      // Broadway, which is the wrong default for something that emails real
      // subscribers.
      if (s.category !== 'broadway') return false;
    }
    const d = new Date(s.openingDate);
    d.setHours(0, 0, 0, 0);
    return d >= cutoff && d <= now;
  });
}

/**
 * Count scored reviews and compute rave/positive/mixed/negative for a show.
 * 4-tier breakdown matching the live site's ScoreBreakdownBar: each review counts
 * by the critic's verdict (review.verdict), else the score band from
 * getBreakdownTierId in score-tiers.js (rounded score; Rave = Critical Gold,
 * Positive = 65 to gold-1, Mixed = 55-64, Negative < 55). Same function as the bar.
 */
function getReviewStats(reviews, showId, market, show, shows) {
  const showReviews = withoutSyndicatedCopies((reviews || []).filter(r => r.showId === showId && Number.isFinite(r.assignedScore)), show);
  // BRO-4954: a returning production carries its earlier run's reviews; count the
  // ones written about THIS run so the email can say how many are new.
  const runs = show && Array.isArray(show.priorRuns) && show.priorRuns.length ? priorRunClassifier(show, shows) : null;
  const newReviewCount = runs && runs.windows.length ? showReviews.filter(runs.isCurrent).length : null;
  const { rave, positive, mixed, negative } = countReviewVerdicts(
    showReviews.map(r => ({ reviewScore: r.assignedScore, verdict: r.verdict })), market);

  return {
    reviewCount: showReviews.length,
    newReviewCount,
    rave,
    positive,
    mixed,
    negative,
  };
}

/**
 * Build the Resend broadcast `name` (internal label, NOT subscriber-facing).
 * Resend rejects names over 70 chars (HTTP 422). List titles when they fit;
 * otherwise fall back to a count summary so any number of coalesced shows is safe.
 * Pure + exported for unit testing.
 */
const RESEND_NAME_MAX = 70;
// BRO-227: returns the showsForEmail entries lacking a critic-consensus verdict.
function findShowsMissingConsensus(showsForEmail) {
  return showsForEmail.filter(s => !s.consensusText);
}

// BRO-227: the email-capture modal (gate-logic.ts getTriggerCopy) promises subscribers
// "the CriticScore and a one-line critics' verdict. Nothing else." Sending without
// consensus for a show breaks that promise, so this drops it from the batch rather than
// warning-and-continuing. Filters PER SHOW rather than aborting the whole batch — the
// workflow's own readiness_gate learned this the hard way (2026-04-08: a single not-ready
// West End show blocked an otherwise-ready Broadway show on the same coalesced run).
// Exits non-zero only when NOTHING in the batch has consensus, since then there is
// nothing left this run can honor the promise for. Returns the shows that DO have
// consensus (may be the full input) otherwise.
function filterShowsWithConsensus(showsForEmail) {
  const missingConsensus = findShowsMissingConsensus(showsForEmail);
  if (missingConsensus.length === 0) return showsForEmail;

  console.error(`\n❌ Missing Critics' Take for: ${missingConsensus.map(s => s.showTitle).join(', ')}`);
  console.error(`   critic-consensus.json is not generated yet for ${missingConsensus.length === 1 ? 'this show' : 'these shows'}.`);
  console.error(`   Refusing to send for ${missingConsensus.length === 1 ? 'it' : 'them'} — the signup modal promises a critics' verdict on every opening-night email.`);

  const ready = showsForEmail.filter(s => s.consensusText);
  if (ready.length === 0) {
    console.error(`   No show in this batch has consensus yet — nothing to send this run.`);
    process.exit(1);
  }
  console.error(`   Continuing with ${ready.length} show(s) that do have consensus; the rest will retry next run.`);
  return ready;
}

// A cancelled broadcast re-queues the show (broadcast-state.js), so the
// Resend name lookup must neither reuse nor treat it as sent (BRO-3493).
const OPENING_NIGHT_IGNORE_STATUSES = ['cancelled', 'canceled'];

/**
 * Earliest moment a broadcast for these shows can exist: a day before the
 * earliest opening. Drafts are created once reviews land, after opening, so
 * an older broadcast with the same name belongs to an earlier production of
 * the same title and must not be adopted or reused (BRO-3493 retro-review).
 */
function broadcastNotBefore(shows) {
  const dates = (shows || []).map(s => s && s.openingDate).filter(d => typeof d === 'string' && Number.isFinite(Date.parse(d))).sort();
  if (!dates.length) return null;
  return new Date(Date.parse(dates[0]) - 86_400_000).toISOString();
}

function buildBroadcastName(siteName, shows) {
  const titles = (shows || []).map(s => s.showTitle).filter(Boolean);
  const prefix = `${siteName} opening night`;
  const full = titles.length ? `${prefix} — ${titles.join(', ')}` : prefix;
  if (full.length <= RESEND_NAME_MAX) return full;
  // The count summary must still be unique per show combination: Resend's
  // draft lookup dedups on this name (BRO-3493), and two different 6-show
  // combos sharing "— 6 shows" would PATCH each other's draft.
  const ids = (shows || []).map(s => s.showId || s.showTitle || '').sort().join('+');
  const tag = require('crypto').createHash('sha1').update(ids).digest('hex').slice(0, 6);
  const suffix = ` — ${titles.length} shows (${tag})`;
  // Last-resort guard: even the summary must fit (very long siteName). Trim
  // the prefix, never the tag that keeps the name unique.
  return (prefix.slice(0, Math.max(0, RESEND_NAME_MAX - suffix.length)) + suffix).slice(-RESEND_NAME_MAX);
}

async function main() {
  // --help/-h checked before any real work (cousin of #260/#263/#264/#266 — see scripts/lib/cli-help.js).
  if (hasHelpFlag(process.argv.slice(2))) { console.log(USAGE); return; }
  const RESEND_API_KEY = process.env.RESEND_API_KEY;

  if (UPDATE_UNSENT && (SEND_TO || RECREATE_DRAFT || FORCE_CREATE_DRAFT)) {
    console.error('--update-unsent-draft cannot be combined with --send-to, --recreate-draft or --force-create-draft');
    process.exit(1);
  }

  if (!RESEND_API_KEY && !DRY_RUN) {
    // BRO-6623: a --send-to preview was asked for by name, so a missing key is a failure, not a quiet skip.
    if (SEND_TO_ARG) {
      console.error(`Missing RESEND_API_KEY — preview to ${SEND_TO || '(empty --send-to)'} NOT sent (this script does not read .env; export the key)`);
      process.exit(1);
    }
    console.log('Missing RESEND_API_KEY — skipping draft creation');
    process.exit(0);
  }

  console.log(`Opening Night Broadcast (${MARKET})`);
  console.log('=======================\n');
  if (DRY_RUN) console.log('** DRY RUN — no drafts will be created **\n');

  // Load data
  const showsData = loadJSON(SHOWS_PATH);
  if (!showsData) { console.error('Cannot load shows.json'); process.exit(1); }
  const showsArr = showsData.shows || showsData;
  const showsList = Array.isArray(showsArr) ? showsArr : Object.values(showsArr);

  const reviewsData = loadJSON(REVIEWS_PATH);
  const reviews = reviewsData ? (reviewsData.reviews || reviewsData) : [];
  const reviewsArr = Array.isArray(reviews) ? reviews : Object.values(reviews);

  const consensus = loadJSON(CONSENSUS_PATH) || {};

  if (SEND_TO) {
    console.log(`** PREVIEW MODE — sending to ${SEND_TO} only (transactional, not a draft) **\n`);
  } else {
    const subscribersData = loadJSON(SUBSCRIBERS_PATH);
    const subCount = subscribersData?.subscribers?.length || 0;
    console.log(`Subscribers in local file: ${subCount}`);
    console.log(`Mode: Resend DRAFT — owner reviews and sends manually from Resend UI`);
  }

  // Load or init sent tracking
  let sentData = loadJSON(SENT_PATH);
  if (!sentData || !sentData.shows) {
    sentData = { shows: {} };
  }

  // Shows this run works on: recently opened ones, or (--update-unsent-draft)
  // the shows of unsent drafts, whatever their opening date (BRO-7386).
  const { lateDatedOpenings, wasCoveredBySentWeeklyRoundup, pendingInUnsentWeeklyRoundup } = require('./lib/roundup-covered-drafts');
  const newsletterIssues = (loadJSON(path.join(DATA_DIR, 'newsletter-state.json')) || {}).issues || [];
  const lateIds = (ALLOWED_SHOW_IDS && !UPDATE_UNSENT)
    ? new Set(lateDatedOpenings({ shows: showsList, sentShows: sentData.shows, issues: newsletterIssues, reviews: reviewsArr, lookbackDays: LOOKBACK_DAYS }))
    : null;
  const selection = selectCandidateShows(showsList, sentData.shows, {
    updateUnsent: UPDATE_UNSENT, lookbackDays: LOOKBACK_DAYS, allowedIds: ALLOWED_SHOW_IDS, market: MARKET, lateIds,
  });
  if (selection.message) console.log(selection.message);
  let recentlyOpened = selection.shows;
  if (recentlyOpened.length === 0) {
    console.log(selection.emptyReason);
    process.exit(0);
  }

  console.log(`Found ${recentlyOpened.length} ${UPDATE_UNSENT ? 'show(s) with an unsent draft' : 'recently opened show(s)'}:`);
  for (const s of recentlyOpened) {
    console.log(`  - ${s.title} (${s.id}) opened ${s.openingDate}`);
  }

  // Filter out already-completed broadcasts — applies in BOTH broadcast and preview mode.
  // In preview mode, there's no reason to keep re-previewing a show whose full broadcast
  // has already been sent (completed:true). This prevents repeated preview spam when a
  // newly-opened show with 0 reviews keeps the workflow running alongside a completed show.
  // --recreate-draft bypasses this gate so a corrected draft can replace a bad one.
  // Exception: reconcile-broadcast-state.js may set draftStatus='cancelled'|'deleted'. If
  // the drafting-cycle has aged past REQUEUE_AFTER_HOURS, shouldRequeueShow re-opens the
  // slot so the next run can create a fresh draft. See scripts/lib/broadcast-state.js.
  const { shouldRequeueShow, isDiscarded } = require('./lib/broadcast-state');
  const { sentOnSiblingRecord } = require('./lib/missed-broadcasts');
  const coveredBySentRoundup = (s) => wasCoveredBySentWeeklyRoundup(newsletterIssues, s.id || s.slug, s.openingDate);
  const pendingShows = recentlyOpened.filter(s => {
    const showId = s.id || s.slug;
    const individualSent = sentData.shows[showId];
    // BRO-9409: a West End show that already went out in a SENT West End
    // weekly roundup gets no one-off draft and no draft update (owner
    // 2026-12-15). Not for --recreate-draft, which an owner asks for by name.
    if (!RECREATE_DRAFT && isLondonMarket(MARKET) && coveredBySentRoundup(s)) {
      console.log(`  Skipping ${s.title} — already went out in a sent West End weekly roundup`);
      return false;
    }
    // BRO-9683: that week's roundup is drafted, unsent and already features
    // the show, so it goes out there, not as a same-day one-off (owner
    // 2026-12-20). New drafts only; an owner's force/recreate/preview run and
    // number updates to an existing draft still go through.
    if (!RECREATE_DRAFT && !UPDATE_UNSENT && !FORCE_CREATE_DRAFT && !SEND_TO && isLondonMarket(MARKET)
      && pendingInUnsentWeeklyRoundup(newsletterIssues, showId, s.openingDate)) {
      console.log(`  Skipping ${s.title} — it is in this week's West End roundup (drafted, not sent yet)`);
      return false;
    }
    if (UPDATE_UNSENT) {
      if (!sentOnSiblingRecord(sentData.shows, showId) && isUnsentDraft(individualSent)) return true;
      console.log(`  Skipping ${s.title} — no unsent draft to update`);
      return false;
    }
    if (!individualSent) return true;
    // A send observed on ANY record of this show's draft (its market: key or a
    // multi-show combo) is final, even if this per-show mirror is stale or was
    // flipped to deleted by a post-reap 404 (BRO-4474). Re-queueing here would
    // put an already-sent show into a fresh combo draft. Checked before
    // --recreate-draft too (BRO-4875): recreating a sent show is a double send.
    if (sentOnSiblingRecord(sentData.shows, showId)) {
      console.log(`  Skipping ${s.title} — already sent (observed on a sibling record)`);
      return false;
    }
    if (RECREATE_DRAFT) return true;
    // The owner deleted this show's unsent draft on purpose (BRO-2935). The
    // record says completed:false, which the fall-through below reads as
    // pending, so without this a lookback run would draft it again.
    if (isDiscarded(individualSent)) {
      console.log(`  Skipping ${s.title} — draft deliberately discarded unsent at ${individualSent.discardedAt}`);
      return false;
    }
    if (shouldRequeueShow(individualSent)) {
      if (individualSent.completed) {
        console.log(`  Re-queueing ${s.title} — draft ${individualSent.draftStatus} at ${individualSent.draftCreatedAt}`);
      }
      return true;
    }
    if (individualSent.completed) {
      // BRO-7890: say the real state (an unsent draft is not "already broadcast").
      console.log(`  Skipping ${s.title} — ${require('./lib/missed-broadcasts').skipReasonForRecord(individualSent)}`);
      return false;
    }
    return true;
  });

  if (pendingShows.length === 0) {
    console.log('\nNo recently opened show needs a new draft (each is sent, drafted and waiting, or discarded; see the lines above) — nothing to do');
    process.exit(0);
  }

  // Load outlet registry for tier-weighted scoring and readiness checks
  const outletRegistry = loadJSON(OUTLET_REGISTRY_PATH) || {};
  const outlets = outletRegistry.outlets || outletRegistry;

  function getOutletTier(outletId) {
    const entry = outlets[outletId];
    return (entry && entry.tier) || 3; // Default to Tier 3
  }

  // Load Express completion record — written by opening-night-express.yml after rebuild.
  // Used for operator visibility: logs whether Express ran clean for each show.
  const expressCompleted = loadJSON(EXPRESS_COMPLETED_PATH) || { shows: {} };
  function getExpressRecord(showId) {
    const rec = expressCompleted.shows?.[showId];
    if (!rec) return null;
    const ageMs = Date.now() - new Date(rec.completedAt).getTime();
    return ageMs < 36 * 60 * 60 * 1000 ? rec : null; // stale after 36h
  }

  // Readiness: the floors (12+ total, 3+ T1, 3+ T2, 8+ high-confidence) no longer
  // hold back a draft (owner 2026-11-24, BRO-8188); see draftMayProceed.
  const readyShows = [];
  for (const show of pendingShows) {
    const showId = show.id || show.slug;
    const expressRec = getExpressRecord(showId);
    if (expressRec) {
      console.log(`  ℹ️  Express completed for ${showId} at ${expressRec.completedAt} (${expressRec.scoredCount}/${expressRec.reviewCount} scored, run ${expressRec.runId})`);
    } else {
      console.warn(`  ⚠️  Express not used for ${showId} — proceeding with standard readiness gate (pipeline data quality unverified by Express)`);
    }
    const stats = getReviewStats(reviewsArr, showId, MARKET, show, showsArr);
    const showReviews = withoutSyndicatedCopies(reviewsArr.filter(r => r.showId === showId && r.assignedScore != null), show);
    const gate = evaluateScoreConfidence({ showReviews, category: MARKET, getOutletTier, newReviewCount: stats.newReviewCount });
    const { t1: t1Count, t2: t2Count, t3: t3Count, highConfidence: highConfCount } = gate.counts;

    if (gate.ok) {
      readyShows.push({ show, stats, t1Count, t2Count, t3Count });
      console.log(`  ✅ ${show.title}: ${stats.reviewCount} reviews${stats.newReviewCount != null ? ` (${stats.newReviewCount} of this run)` : ''} (T1:${t1Count} T2:${t2Count} T3:${t3Count}, hi-conf:${highConfCount})`);
    } else if (FORCE_CREATE_DRAFT) {
      readyShows.push({ show, stats, t1Count, t2Count, t3Count });
      const reasons = gate.reasons;
      console.log(`  ⚠️  ${show.title}: gate failed (${reasons.join(', ')}) — bypassed by --force-create-draft. Draft will be created for manual review.`);
    } else if (UPDATE_UNSENT) {
      // BRO-6634: the draft already exists (a deadline draft may have been
      // forced past this gate), so newer numbers are always better than the
      // ones it shows. Refresh targets come from the tracker's unsent drafts, not
      // the workflow's drafting readiness list (BRO-7386).
      readyShows.push({ show, stats, t1Count, t2Count, t3Count });
      console.log(`  ⚠️  ${show.title}: gate failed (${gate.reasons.join(', ')}); updating the existing draft's numbers anyway.`);
    } else if (!SEND_TO && draftMayProceed(gate, evaluateBroadcastReadiness(reviewsArr.filter(r => r.showId === showId), isLondonMarket(MARKET) ? 'west-end' : 'broadway'))) {
      // BRO-8188 (owner 2026-11-24): make the draft now; it updates in place as reviews land.
      readyShows.push({ show, stats, t1Count, t2Count, t3Count });
      console.log(`  📝 ${show.title}: floors short (${gate.reasons.join(', ')}); making the draft now, it updates as reviews land (T1:${t1Count} T2:${t2Count} T3:${t3Count}, hi-conf:${highConfCount})`);
    } else {
      const reasons = gate.reasons;
      console.log(`  ⏳ ${show.title}: Not ready — ${reasons.join(', ')} (T1:${t1Count} T2:${t2Count} T3:${t3Count}, hi-conf:${highConfCount})`);
    }
  }

  if (readyShows.length === 0) {
    const f = getConfidenceFloors(MARKET);
    console.log(`\nNo shows are ready for broadcast (a draft needs the readiness gate: Broadway ${BROADWAY_MIN}+ scored reviews and an aggregator, West End ${WEST_END_MIN}+; a preview or a returning production also needs ${f.total}+ reviews, ${f.t1}+ T1, ${f.t2}+ T2, ${f.highConfidence}+ high-confidence)`);
    process.exit(0);
  }

  // Load pre-computed scores from the per-show public JSON files (same files the website serves).
  // These are always in sync with the live site since they're generated by the same rebuild.
  // Previously used mobile-shows.json which could be stale (caused Dog Day email to show wrong data).
  const showJsonDir = path.join(__dirname, '..', 'public', 'data', 'shows');
  const showJsonMap = new Map();
  for (const { show: s } of readyShows) {
    const showId = s.id || s.slug;
    const jsonPath = path.join(showJsonDir, `${showId}.json`);
    try {
      showJsonMap.set(showId, JSON.parse(fs.readFileSync(jsonPath, 'utf8')));
    } catch { /* file may not exist yet */ }
  }

  // Build show data for email template
  let showsForEmail = readyShows.map(({ show, stats }) => {
    const showId = show.id || show.slug;
    const consensusText = getShowConsensusText(consensus, showId, show.slug);

    // Use pre-computed score from per-show public JSON (same as live site)
    const showJson = showJsonMap.get(showId);
    const score = showJson?.cs ?? null;
    const reviewCount = showJson?.rc ?? stats.reviewCount;

    // Show image — prefer per-show JSON image, fall back to shows.json
    const heroImg = showJson?.hi;
    let imageUrl = null;
    if (heroImg) {
      imageUrl = heroImg.startsWith('http') ? heroImg : `https://broadwayscorecard.com${heroImg}`;
    } else {
      const imagePath = show.images?.poster || show.images?.hero; // wide banner slot: never a square thumbnail (BRO-9344)
      imageUrl = imagePath
        ? (imagePath.startsWith('http') ? imagePath : `https://broadwayscorecard.com${imagePath}`)
        : null;
    }

    return {
      showTitle: show.title,
      openingDate: show.openingDate || null,
      score,
      reviewCount,
      newReviewCount: stats.newReviewCount,
      rave: stats.rave,
      positive: stats.positive,
      mixed: stats.mixed,
      negative: stats.negative,
      consensusText,
      showType: resolveShowFormatForShow(show).title,
      venue: show.venue,
      category: show.category,
      closingDate: show.closingDate || null,
      closingExtensions: show.closingExtensions,
      closingExtensionCount: show.closingExtensionCount,
      showUrl: `https://broadwayscorecard.com/show/${show.slug || showId}`,
      imageUrl,
      showId,
    };
  });

  console.log(`\n${readyShows.length} show(s) ready for broadcast:`);
  for (const s of showsForEmail) {
    console.log(`  - ${s.showTitle}: score ${s.score || 'TBD'}, ${s.reviewCount} reviews`);
  }

  // BRO-227: --send-to is the owner's own private preview (never reaches subscribers —
  // a transactional /emails call, not a /broadcasts draft), so let it through with just a
  // warning: blocking it would leave the owner unable to even see the draft they'd need to
  // judge whether to wait for consensus. The real draft/broadcast path (below) is where the
  // signup-modal promise actually applies, and stays hard-gated.
  if (SEND_TO) {
    const missingConsensus = findShowsMissingConsensus(showsForEmail);
    if (missingConsensus.length > 0) {
      console.warn(`\n⚠️  Missing Critics' Take for: ${missingConsensus.map(s => s.showTitle).join(', ')} (preview only — the real broadcast will wait for consensus)`);
    }
  } else {
    showsForEmail = filterShowsWithConsensus(showsForEmail);
  }

  // Build subject line — kept clean (no [PREVIEW] tag) so it's safe to reuse for the
  // actual subscriber broadcast. The preview-only subject is derived separately below
  // and is only used when we call the Resend single-recipient /emails endpoint.
  const subject = SUBJECT_OVERRIDE || buildBroadcastSubjectLine(showsForEmail, MARKET);
  if (SUBJECT_OVERRIDE) console.log(`Subject override active (--subject)`);

  // Preview-only subject — prefixed so the owner can tell it apart from the real broadcast
  // in their inbox. NEVER used for the actual subscriber send (which uses `subject` above).
  const previewSubject = `[PREVIEW] ${subject}`;

  console.log(`\nSubject: ${subject}`);

  // Check if already broadcast
  const broadcastKey = `${MARKET}:` + showsForEmail.map(s => s.showId).sort().join('+');
  const previousSent = sentData.shows[broadcastKey];

  // --recreate-draft: delete the old Resend draft(s) and clear the sent records so we proceed fresh.
  // BRO-4875: fail closed at every step. The old draft must be provably unsent
  // (tracker AND a live Resend GET), and a failed DELETE aborts before any
  // tracker record is touched, so a second draft can never sit next to a live
  // or already-sent one. The GET checks also run under --dry-run (read-only),
  // so a dispatch can be rehearsed; only the DELETE and the tracker write are skipped.
  if (RECREATE_DRAFT) {
    // BRO-7580: the decision logic lives in lib/recreate-draft-flow.js so a test can
    // pin "--dry-run makes zero Resend writes" without a full opening-night fixture.
    const { runRecreateDraft } = require('./lib/recreate-draft-flow');
    const recreate = await runRecreateDraft({
      sentShows: sentData.shows,
      broadcastKey,
      showIds: showsForEmail.map(s => s.showId),
      sendTo: SEND_TO,
      dryRun: DRY_RUN,
      hasApiKey: Boolean(RESEND_API_KEY),
      getBroadcast: (id) => require('./reconcile-broadcast-state').getBroadcastWithRetry(id),
      deleteBroadcast: (id) => require('./reconcile-broadcast-state').deleteBroadcast(id),
      clearEntries: (keys) => clearTrackerEntries(sentData, keys, { save: saveSentData, sync: syncTrackerToOrigin }),
    });
    if (!recreate.ok) {
      console.error(`\n--recreate-draft REFUSED: ${recreate.reason}`);
      console.error('No new draft was created.');
      process.exit(1);
    }
  }

  let updatePlan = null;
  if (UPDATE_UNSENT) {
    updatePlan = unsentDraftUpdatePlan(sentData.shows, broadcastKey, numbersFromEmailRows(showsForEmail));
    if (updatePlan.action === 'skip') {
      console.log(`\nNo draft update: ${updatePlan.reason}`);
      process.exit(0);
    }
    if (DRY_RUN) {
      console.log(`\n[DRY RUN] Would update draft ${updatePlan.record.draftId} in place: ${JSON.stringify(updatePlan.was)} -> ${JSON.stringify(numbersFromEmailRows(showsForEmail))}`);
      process.exit(0);
    }
  }

  if (previousSent?.completed && !SEND_TO && !RECREATE_DRAFT && !UPDATE_UNSENT) {
    console.log('Broadcast already completed for this show combination — nothing to do');
    process.exit(0);
  }

  if (DRY_RUN) {
    console.log(`\n[DRY RUN] Would create Resend draft for ${MARKET}`);
    const html = buildBroadcastOpeningNightHtml(showsForEmail, null, MARKET);
    console.log(`Email HTML length: ${html.length} chars`);
    console.log('Has Resend unsubscribe variable:', html.includes('{{{RESEND_UNSUBSCRIBE_URL}}}'));
    console.log('Has score card:', html.includes('/api/newsletter-badge?'));
    process.exit(0);
  }

  if (SEND_TO) {
    // Preview mode: send single transactional email (with custom unsubscribe link).
    //
    // Dedup lives in scripts/lib/preview-dedup.js — scans every tracked
    // preview:{market}:{showId}:* entry, picks the most recent, applies a rolling
    // 24h window + 3-new-review threshold. Previously this was a UTC-date-keyed
    // lookup that double-sent at UTC rollover (incident 2026-04-11 02:09 UTC —
    // 10:09 PM ET — a second preview re-sent because its key was
    // ...:2026-04-11 instead of ...:2026-04-10).
    const currentReviewCount = showsForEmail.reduce((sum, s) => sum + s.reviewCount, 0);
    // BRO-6634: per-show displayed numbers, so a 59 -> 60 move re-sends too.
    const currentNumbers = numbersFromEmailRows(showsForEmail);
    const dedup = checkPreviewDedup(sentData, broadcastKey, { total: currentReviewCount, shows: currentNumbers });

    if (dedup.action === 'skip') {
      const prev = dedup.lastPreview;
      console.log(`\nPreview already sent ${dedup.hoursSince.toFixed(1)}h ago for this show combination — skipping`);
      console.log(`  Previous preview: ${prev.sentAt} (${prev.reviewCount || 0} reviews, sent to ${prev.previewTo || 'unknown'})`);
      console.log(`  Current: ${currentReviewCount} reviews, same displayed score and count as that preview`);
      process.exit(0);
    }
    if (dedup.action === 'resend') {
      const prev = dedup.lastPreview;
      console.log(`\nRe-sending preview — numbers changed since last preview ${dedup.hoursSince.toFixed(1)}h ago (${prev.reviewCount || 0} → ${currentReviewCount} reviews)`);
    }

    console.log(`\nSending preview to ${SEND_TO}...`);
    const html = buildBroadcastOpeningNightHtml(showsForEmail, SEND_TO, MARKET);

    // Build unsubscribe URL for List-Unsubscribe header (RFC 8058)
    // Must point to /api/unsubscribe (handles POST) — NOT /unsubscribe (GET-only client page)
    const unsubUrl = `https://broadwayscorecard.com/api/unsubscribe?email=${encodeURIComponent(SEND_TO)}${MARKET === 'west-end' ? '&market=west-end' : ''}`;

    // Acquire cross-session send lock BEFORE calling Resend. Closes the narrow
    // race where a concurrent CLI or workflow run could double-send between
    // dedup check and network call. See scripts/lib/send-lock.js for details.
    const lock = acquireSendLock({
      purpose: `${MARKET}-preview-${broadcastKey.replace(`${MARKET}:`, '')}`,
    });
    if (!lock.acquired) {
      console.error(`\nSEND LOCK REFUSED: ${lock.reason}`);
      console.error('Another session is currently sending, or recently sent, for this path.');
      console.error('Not sending. Retry in a minute if you still need the preview.');
      process.exit(1);
    }
    console.log(`  Send lock acquired: ${lock.sessionId.slice(0, 8)} (expires ${lock.expiresAt})`);

    // BRO-3493: the dedup above read the tracker before the lock. Re-check it
    // against what a run that held the lock before us may have written.
    refreshTrackerUnderLock(sentData);
    const lockedDedup = checkPreviewDedup(sentData, broadcastKey, { total: currentReviewCount, shows: currentNumbers });
    if (lockedDedup.action === 'skip') {
      console.log(`\nPreview was sent by another run while we waited for the lock (${lockedDedup.hoursSince.toFixed(1)}h ago) — skipping`);
      const rel = releaseSendLock(lock);
      if (!rel.released) console.error(`  (lock release note: ${rel.reason})`);
      process.exit(0);
    }

    try {
      const sent = await postJSON('https://api.resend.com/emails', {
        from: `${SITE_NAME} <${FROM_EMAIL}>`,
        reply_to: REPLY_TO,
        to: [SEND_TO],
        subject: previewSubject,
        html,
        headers: {
          'List-Unsubscribe': `<${unsubUrl}>`,
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        },
      }, {
        'Authorization': `Bearer ${RESEND_API_KEY}`,
      });
      console.log(`Preview sent to ${SEND_TO}${sent && sent.id ? ` (Resend message id ${sent.id})` : ''}`); // BRO-6623: id is the audit trail

      // BRO-886: record the tracker write IMMEDIATELY after the send succeeds,
      // not at the end of main() after the whole draft/preview branch — a
      // cancelled run in between previously left no record that this preview
      // had already gone out, so the next run's checkPreviewDedup saw nothing
      // and could re-send it. The key still carries a UTC-date suffix for
      // debugging/history, but the READER (checkPreviewDedup) scans the whole
      // `preview:{broadcastKey}:*` prefix and picks the most recent by
      // `sentAt` — see scripts/lib/preview-dedup.js.
      const previewTimestamp = new Date().toISOString();
      const previewKey = `preview:${broadcastKey}:${previewTimestamp.slice(0, 10)}`;
      sentData.shows[previewKey] = { sentAt: previewTimestamp, previewTo: SEND_TO, reviewCount: currentReviewCount, shows: currentNumbers };
      saveSentData(sentData);
      // Sync to origin/main so a concurrent workflow run can see the write.
      // Without this, local CLI previews are invisible to CI and cause duplicate sends
      // (2026-04-11 incident: 02:09 UTC local preview never reached origin, 12:21 UTC
      // workflow re-sent because its origin/main checkout had no record of the CLI run).
      // No-ops when running under GitHub Actions — the workflow commits separately.
      syncTrackerToOrigin(sentData);
    } catch (err) {
      console.error(`ERROR sending preview: ${err.message}`);
      // Best-effort release before bailing.
      const rel = releaseSendLock(lock);
      if (!rel.released) console.error(`  (lock release note: ${rel.reason})`);
      process.exit(1);
    }

    // Release the lock on success.
    const rel = releaseSendLock(lock);
    if (!rel.released) console.error(`  WARNING: lock release failed: ${rel.reason}`);
    else console.log(`  Send lock released`);
  } else {
    // Create a Resend DRAFT — owner reviews and clicks Send manually from Resend UI.
    // Code never calls /broadcasts/{id}/send. This prevents any repeat of the March 2026 incidents.
    console.log(`\nCreating Resend draft for owner review...`);

    // Sanity check — prevent test-labeled subjects from becoming drafts
    const FORBIDDEN_SUBJECT_WORDS = ['test', 'ignore', 'debug', 'tracking'];
    if (FORBIDDEN_SUBJECT_WORDS.some(w => subject.toLowerCase().includes(w))) {
      throw new Error(`SAFETY ABORT: Subject contains test-language: "${subject}"\nUse --send-to=EMAIL for preview sends.`);
    }

    // Build HTML — footer uses {{{RESEND_UNSUBSCRIBE_URL}}} (Resend's template variable)
    const html = buildBroadcastOpeningNightHtml(showsForEmail, null, MARKET);

    // Resolve Resend audience id for this market. Audience ids are not secret, so
    // both are hardcoded (env vars can still override). These MUST match the
    // audiences that sync-followers.js populates: Broadway → General, WE → West End.
    const RESEND_BROADWAY_AUDIENCE_ID = '472ec5ef-d7cc-4c48-8007-c0a6a302e7a4';
    const RESEND_WE_AUDIENCE_ID = '0b17260b-6a72-4a5a-a700-7b7526f18d87';
    const audienceId = isLondonMarket(MARKET)
      ? (process.env.RESEND_WE_AUDIENCE_ID || RESEND_WE_AUDIENCE_ID)
      : (process.env.RESEND_BROADWAY_AUDIENCE_ID || RESEND_BROADWAY_AUDIENCE_ID);
    if (!audienceId) {
      throw new Error(`Missing Resend audience id for market ${MARKET} — cannot create broadcast.`);
    }

    // Acquire cross-session send lock before creating the Resend draft.
    // The draft itself is not a subscriber send — owner clicks Send manually —
    // but two sessions racing would create duplicate drafts.
    const lock = acquireSendLock({
      purpose: `${MARKET}-draft-${broadcastKey.replace(`${MARKET}:`, '')}`,
    });
    if (!lock.acquired) {
      console.error(`\nSEND LOCK REFUSED: ${lock.reason}`);
      console.error('Another session is creating a draft right now. Not creating a duplicate.');
      process.exit(1);
    }
    console.log(`  Send lock acquired: ${lock.sessionId.slice(0, 8)} (expires ${lock.expiresAt})`);

    // BRO-3493 gap 2: pendingShows was filtered before the lock. Re-check
    // against the tracker as it stands now that we hold it.
    refreshTrackerUnderLock(sentData);

    if (UPDATE_UNSENT) {
      await updateUnsentDraftInPlace({ sentData, broadcastKey, showsForEmail, subject, html, audienceId, lock });
      return;
    }
    const lockBlock = draftLockRecheckBlockReason(
      sentData.shows, showsForEmail.map(s => s.showId), { recreate: RECREATE_DRAFT });
    if (lockBlock) {
      console.log(`\nNot creating a draft: ${lockBlock} while we waited for the lock.`);
      const rel = releaseSendLock(lock);
      if (!rel.released) console.error(`  (lock release note: ${rel.reason})`);
      process.exit(0);
    }

    try {
      // BRO-3493 gap 1: Resend is the dedup record. Under GITHUB_ACTIONS the
      // tracker write below only reaches the runner's disk until the
      // workflow's later commit step, so a runner cancelled in between left a
      // live draft that the next run could not see and drafted again. Looking
      // the deterministic name up first PATCHes that orphan instead.
      // 'cancelled' broadcasts re-queue the show (broadcast-state.js), so they
      // neither block nor get reused.
      const upsert = await upsertBroadcastDraft({
        payload: {
          audience_id: audienceId,
          // BRO-9315: own Resend topic, so this email's unsubscribe link drops
          // only opening-night emails for this market, not the Sunday roundup.
          topic_id: topicIdFor('opening', MARKET),
          // SITE_NAME is market-aware ('West End Scorecard' for WE) — never hardcode
          // 'Broadway Scorecard' here or WE subscribers get a Broadway-branded sender.
          from: `${SITE_NAME} <${FROM_EMAIL}>`,
          reply_to: REPLY_TO,
          subject,
          html,
          // Resend caps the broadcast `name` (internal label) at 70 chars. Listing
          // every title overflows once several shows coalesce into one email (HTTP
          // 422 when 6 WE shows were combined, 2026-06-29). Fall back to a count
          // summary when the full list won't fit.
          name: buildBroadcastName(SITE_NAME, showsForEmail),
        },
        request: makeResendRequest(RESEND_API_KEY),
        ignoreStatuses: OPENING_NIGHT_IGNORE_STATUSES,
        notBefore: broadcastNotBefore(showsForEmail),
      });

      if (upsert.action === 'skipped-sent') {
        // Resend already shows this exact broadcast as sent/queued but the
        // tracker never heard (a run died before its commit). Adopt it so the
        // show stops reading as pending; Resend reaps sent broadcasts within
        // hours, after which a lookup could no longer catch the double send.
        // Cancelled broadcasts never land here (OPENING_NIGHT_IGNORE_STATUSES),
        // so a re-queued show gets a fresh draft.
        console.log(`\nResend already has broadcast ${upsert.id} for these shows with status ${upsert.sentStatus}. Not creating a draft; recording it in the tracker.`);
        recordDraftCompletion(sentData, broadcastKey, showsForEmail, {
          draftId: upsert.id,
          draftUrl: upsert.id ? `https://resend.com/broadcasts/${upsert.id}` : null,
          method: 'resend-draft-adopted',
          draftStatus: upsert.sentStatus,
          reviewCount: showsForEmail.reduce((sum, s) => sum + s.reviewCount, 0),
        });
        const rel = releaseSendLock(lock);
        if (!rel.released) console.error(`  (lock release note: ${rel.reason})`);
        process.exit(0);
      }

      const draftId = upsert.id;
      const draftUrl = `https://resend.com/broadcasts/${draftId}`;

      if (upsert.action === 'updated') {
        console.log(`  Existing untracked draft found (an earlier run died before recording it); updated in place: ${draftId}`);
      } else {
        console.log(`  Draft created: ${draftId}`);
      }
      console.log(`  Review at: ${draftUrl}`);

      // BRO-886: record the tracker write IMMEDIATELY — before the owner
      // notification email below — so a cancelled run (process killed, GHA run
      // cancelled) between "Resend draft created" and "tracker updated" can no
      // longer lose track of a draft that already exists. Previously this write
      // happened AFTER the notification email, so a cancellation during that
      // (slower, non-essential) network call left the draft live in Resend with
      // no local/origin record of it — the next run would see the show as still
      // pending and create a SECOND draft for the same show. Mark as complete
      // from code's perspective — owner sends manually from Resend. Also tracks
      // draftStatus so reconcile-broadcast-state.js can round-trip the Resend API
      // and detect cancelled/deleted drafts. completed:true stays for
      // backwards-compat; shouldRequeueShow() gates the re-entry path.
      recordDraftCompletion(sentData, broadcastKey, showsForEmail, {
        draftId,
        draftUrl,
        method: 'resend-draft',
        reviewCount: showsForEmail.reduce((sum, s) => sum + s.reviewCount, 0),
      });

      // Notify owner via Resend transactional (direct link to the exact draft).
      // Best-effort: the draft already exists and is already tracked above, so a
      // notification failure must never be reported as "draft creation failed"
      // (that used to route through the catch block below and fire the
      // draft-creation-failed alert even though the draft was created fine) —
      // log and continue instead.
      const OWNER_EMAIL = process.env.OWNER_EMAIL;
      if (OWNER_EMAIL && RESEND_API_KEY) {
        const marketDisplay = isLondonMarket(MARKET) ? 'West End' : 'Broadway';
        const notificationHtml = `
${ownerDraftNoticeHtml({ showsForEmail, marketDisplay, subject, draftUrl, intro: 'The opening-night email is in Resend as a draft. Nothing has gone to subscribers; send it from Resend when you are ready.' })}`;

        try {
          await postJSON('https://api.resend.com/emails', {
            from: `${SITE_NAME} <${FROM_EMAIL}>`,
            to: [OWNER_EMAIL],
            subject: `${marketDisplay} opening-night draft ${RECREATE_DRAFT ? 'rebuilt' : 'ready'} in Resend: ${showsForEmail.map(s => s.showTitle).join(', ')}`,
            html: notificationHtml,
          }, { 'Authorization': `Bearer ${RESEND_API_KEY}` });

          console.log(`  Owner notified at ${OWNER_EMAIL.replace(/(.{2}).*(@.*)/, '$1***$2')}`);
        } catch (notifyErr) {
          // BRO-886: previously an error here fell into the OUTER catch, which
          // mislabeled it as "draft creation failed" but did at least alert
          // the owner and exit non-zero. Now that the draft is tracked before
          // this call, a silent console.error alone would mean the owner never
          // learns a draft is sitting in Resend waiting for them — route a
          // correctly-labeled alert instead so visibility isn't lost along
          // with the (inaccurate) failure signal.
          console.error(`  WARNING: owner notification failed: ${notifyErr.message} (draft ${draftId} was still created and tracked — not a draft-creation failure)`);
          await routeAlert({
            conditionKey: `broadcast:owner-notification-failed:${MARKET}`,
            title: 'Opening Night Draft Ready — Owner Notification Failed',
            description: `Draft ${draftId} was created and tracked, but the owner-notification email failed: ${notifyErr.message}. Draft URL: ${draftUrl}`,
            severity: 'warning',
            disposition: 'human',
            cooldownHours: 24,
          });
        }
      } else {
        console.log(`  Warning: OWNER_EMAIL or RESEND_API_KEY not set — owner not notified by email`);
        console.log(`  Draft URL: ${draftUrl}`);
      }

      console.log(`\nDraft ready — log into Resend to send: ${draftUrl}`);

      // Release the lock on success.
      const rel = releaseSendLock(lock);
      if (!rel.released) console.error(`  WARNING: lock release failed: ${rel.reason}`);
      else console.log(`  Send lock released`);
    } catch (err) {
      console.error(`ERROR creating Resend draft: ${err.message}`);
      // Best-effort release before bailing.
      const rel = releaseSendLock(lock);
      if (!rel.released) console.error(`  (lock release note: ${rel.reason})`);
      // Routed through the alert router (email-noise Sprint 2, 2026-07-23) so a
      // retry-loop hitting the SAME draft-creation failure within 24h sends one
      // email, not one per retry — this was one leg of a 9-email storm for a
      // single stuck condition (trainspotting-the-musical-west-end-2026).
      await routeAlert({
        conditionKey: `broadcast:draft-creation-failed:${MARKET}`,
        title: 'Opening Night Draft Creation Failed',
        description: `Resend draft error: ${err.message}`,
        severity: 'error',
        disposition: 'human',
        cooldownHours: 24,
      });
      process.exit(1);
    }
  }
  // Note: the preview-send tracker write (previewKey / saveSentData /
  // syncTrackerToOrigin) now happens inline in the SEND_TO branch above,
  // immediately after the send succeeds — see the BRO-886 comment there.
}

const escHtml = v => String(v).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const numbersText = n => (n ? `${n.score != null ? `${n.score}/100` : 'no score yet'}, ${n.reviewCount} reviews${n.closingDate ? `, closes ${shortDate(n.closingDate.slice(0, 10))}` : ''}` : 'unknown');

/**
 * Owner notice body for a new or updated draft (BRO-6634): one row per show
 * with the numbers the draft carries, and the old numbers when `was` is given.
 */
function ownerDraftNoticeHtml({ showsForEmail, marketDisplay, subject, draftUrl, intro, was = null }) {
  const now = numbersFromEmailRows(showsForEmail);
  const rows = showsForEmail.map(s => {
    const line = was ? `${numbersText(was[s.showId])} → ${numbersText(now[s.showId])}` : numbersText(now[s.showId]);
    return `  <tr><td style="padding:4px 12px 4px 0;color:#666">${escHtml(s.showTitle)}</td><td><strong>${escHtml(line)}</strong></td></tr>`;
  }).join('\n');
  return `
<p>${escHtml(intro)}</p>
<table style="margin:16px 0;border-collapse:collapse;">
${rows}
  <tr><td style="padding:4px 12px 4px 0;color:#666">Market</td><td><strong>${escHtml(marketDisplay)}</strong></td></tr>
  <tr><td style="padding:4px 12px 4px 0;color:#666">Subject</td><td>${escHtml(subject)}</td></tr>
</table>
<p><a href="${draftUrl}" style="background:#d4a574;color:#0f0f14;padding:12px 24px;border-radius:8px;text-decoration:none;display:inline-block;font-weight:bold;">Open the draft in Resend →</a></p>
<p style="color:#888;font-size:12px;margin-top:16px;">The draft was rebuilt from the latest data, so any edits you made to it in Resend were replaced. Direct link: ${draftUrl}</p>`;
}

/**
 * --update-unsent-draft (BRO-6634), called holding the send lock. Re-checks
 * the plan on the tracker as it stands now, confirms with a live GET that the
 * draft is still `draft`, PATCHes it in place, stamps the new numbers and
 * emails the owner. Never deletes, never calls /send.
 */
async function updateUnsentDraftInPlace({ sentData, broadcastKey, showsForEmail, subject, html, audienceId, lock }) {
  const done = (code, msg) => {
    if (msg) console.log(msg);
    const rel = releaseSendLock(lock);
    if (!rel.released) console.error(`  (lock release note: ${rel.reason})`);
    process.exit(code);
  };
  const nowNumbers = numbersFromEmailRows(showsForEmail);
  const plan = unsentDraftUpdatePlan(sentData.shows, broadcastKey, nowNumbers);
  if (plan.action === 'skip') done(0, `\nNo draft update: ${plan.reason}`);
  const draftId = plan.record.draftId;
  const { getBroadcastWithRetry } = require('./reconcile-broadcast-state');
  const live = await getBroadcastWithRetry(draftId);
  const status = live && live.ok && live.data ? String(live.data.status || '').toLowerCase() : null;
  if (status !== 'draft') {
    // Sent, scheduled, cancelled, deleted or unreadable: never touch it.
    // reconcile-broadcast-state.js owns that record.
    done(0, `\nNo draft update: live Resend status of ${draftId} is ${status || `unknown (${live && (live.error || live.statusCode)})`}, not draft`);
  }
  try {
    await makeResendRequest(process.env.RESEND_API_KEY)('PATCH', `${RESEND_BROADCASTS_URL}/${draftId}`, {
      audience_id: audienceId,
      topic_id: topicIdFor('opening', MARKET),
      from: `${SITE_NAME} <${FROM_EMAIL}>`,
      reply_to: REPLY_TO,
      subject,
      html,
      name: buildBroadcastName(SITE_NAME, showsForEmail),
    });
  } catch (err) {
    console.error(`ERROR updating Resend draft ${draftId}: ${err.message}`);
    const rel = releaseSendLock(lock);
    if (!rel.released) console.error(`  (lock release note: ${rel.reason})`);
    process.exit(1);
  }
  stampDraftUpdate(sentData.shows, broadcastKey, nowNumbers, new Date().toISOString(),
    showsForEmail.reduce((sum, s) => sum + s.reviewCount, 0));
  saveSentData(sentData);
  syncTrackerToOrigin(sentData);
  const draftUrl = `https://resend.com/broadcasts/${draftId}`;
  console.log(`  Draft updated in place: ${draftUrl}`);
  const OWNER_EMAIL = process.env.OWNER_EMAIL;
  if (OWNER_EMAIL) {
    const marketDisplay = isLondonMarket(MARKET) ? 'West End' : 'Broadway';
    try {
      await postJSON('https://api.resend.com/emails', {
        from: `${SITE_NAME} <${FROM_EMAIL}>`,
        to: [OWNER_EMAIL],
        subject: draftUpdateSubject(marketDisplay, showsForEmail, nowNumbers),
        html: ownerDraftNoticeHtml({ showsForEmail, marketDisplay, subject, draftUrl, was: plan.was,
          intro: 'The numbers changed, so the opening-night draft in Resend now shows the new ones. Nothing has gone to subscribers; send it from Resend when you are ready.' }),
      }, { 'Authorization': `Bearer ${process.env.RESEND_API_KEY}` });
      console.log(`  Owner notified at ${OWNER_EMAIL.replace(/(.{2}).*(@.*)/, '$1***$2')}`);
    } catch (notifyErr) {
      console.error(`  WARNING: owner notification failed: ${notifyErr.message} (draft ${draftId} was still updated)`);
    }
  }
  done(0, `\nDraft updated — log into Resend to send: ${draftUrl}`);
}

// Exported for unit testing. Only run main() when invoked as a CLI.
module.exports = { ownerDraftNoticeHtml, syncTrackerToOrigin, mergeTrackerEntries, refreshTrackerUnderLock, OPENING_NIGHT_IGNORE_STATUSES, findRecentlyOpenedShows, selectCandidateShows, buildBroadcastName, broadcastNotBefore, RESEND_NAME_MAX, SYNC_REPO, SYNC_REMOTE_PATH, recordDraftCompletion, SENT_PATH, findShowsMissingConsensus, filterShowsWithConsensus };

if (require.main === module) {
  main().catch(err => {
    console.error('Fatal error:', err.message);
    process.exit(1);
  });
}
