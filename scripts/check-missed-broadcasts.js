#!/usr/bin/env node
/**
 * check-missed-broadcasts.js — daily sweep for opening-night emails that never
 * reached subscribers.
 *
 * opening-night-broadcast.yml only considers shows opened within a 2-day
 * lookback window. A show that stays gate-blocked longer than that leaves the
 * window and is never reconsidered — no send, and no alert either, because the
 * overdue pager is gated on that same window. Electra / Persona opened
 * 2026-09-01, was checklist-blocked on every run, and left the pipeline
 * unannounced; the owner discovered it a week later.
 *
 * Runs from data-health-check.yml alongside the other lifetime sweeps, which
 * exist for the same structural reason: a check that only ever runs inside the
 * opening-night window cannot see anything that ages out of it.
 *
 * Paging schedule (owner decision 2026-12-02, BRO-8703): a show pages at most twice,
 * on the first sweep after opening (about 8 hours) and the second (about 24 hours),
 * and never after that. A late page is noise. Shows past that stay in the snapshot
 * and the daily health digest, and any older open page is resolved.
 *
 * Predicate + rationale: scripts/lib/missed-broadcasts.js (pure, unit-tested).
 * This file is I/O and alert routing only (CLAUDE.md §15).
 *
 * Usage:
 *   node scripts/check-missed-broadcasts.js              # report + alert
 *   node scripts/check-missed-broadcasts.js --dry-run    # report only, no alert, no snapshot write
 *   node scripts/check-missed-broadcasts.js --json       # machine-readable to stdout
 */
'use strict';

const fs = require('fs');
const path = require('path');
const {
  findMissedBroadcasts, applyLiveBroadcastStatus, selectPageableStaleDrafts, wasCoveredByWeeklyRoundup,
  STALE_DRAFT_MAX_ALERT_AGE_DAYS, neverSentConditionKey, stagesToPage, stageAlertCopy,
} = require('./lib/missed-broadcasts');
const { findStaleDrafts } = require('./lib/broadcast-state');

const args = process.argv.slice(2);
const DRY_RUN = args.includes('--dry-run');
const AS_JSON = args.includes('--json');

const DATA_DIR = path.join(process.cwd(), 'data');
const SNAPSHOT_PATH = path.join(DATA_DIR, 'audit', 'missed-broadcasts.json');

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(path.join(DATA_DIR, file), 'utf8'));
  } catch {
    return fallback;
  }
}

function fileExists(file) {
  return fs.existsSync(path.join(DATA_DIR, file));
}

/**
 * Per-state remediation. These are NOT interchangeable: 'draft-stuck' already
 * has a draft waiting in Resend (re-running would make a second one), and
 * 'draft-unknown' may ALREADY have gone out (re-running would email real
 * subscribers twice — CLAUDE.md §17). Only 'never-drafted' gets a send command.
 */
// BRO-3087: every alertable state also says how to stop it for good when the
// owner decides the email will not go out. --no-draft for the states with no
// Resend draft to delete; the default mode deletes a waiting draft first.
function wontSendLine(m, sentShows) {
  return `\n\nWon't send it? Record that, and the next check is skipped:\n  ${wontSendCommand(sentShows, m.id, m.state)}`;
}

const { wontSendCommand } = require('./lib/broadcast-dismiss');

function remediationFor(m, sentShows) {
  if (m.state === 'covered-by-roundup') return remediationText(m);
  return remediationText(m) + wontSendLine(m, sentShows);
}

function remediationText(m) {
  const checklist = `  node scripts/opening-night-checklist.js --show=${m.id}`;
  if (m.state === 'covered-by-roundup') {
    return (
      'No individual opening-night email went out, but this West End show was already featured in the ' +
      "Weekly Round-up for its opening week with the same Critics' Take/score/review-count content a " +
      'force-sent individual broadcast would repeat (owner decision 2026-09-08). No action needed — ' +
      'West End does not get an individual send as a matter of course once the Round-up has covered it.'
    );
  }
  if (m.state === 'draft-stuck') {
    return (
      'A Resend draft EXISTS for this show and was never sent — the pipeline did its job and the ' +
      'send is waiting on a human. Do NOT re-run the broadcast (that creates a second draft).\n\n' +
      `Open the draft and send or delete it:\n  ${m.draftUrl || 'https://resend.com/broadcasts'}`
    );
  }
  if (m.state === 'draft-unknown') {
    return (
      'A draft existed for this show and Resend now returns 404 for it, with no confirmed send on ' +
      'record. This is genuinely ambiguous: Resend also reaps SUCCESSFULLY SENT broadcasts within ' +
      'hours, so this may already have reached subscribers.\n\n' +
      'VERIFY IN RESEND FIRST — check whether this broadcast was delivered:\n' +
      '  https://resend.com/broadcasts\n\n' +
      'Do NOT force-send on the strength of this alert alone; if it did go out, re-sending emails ' +
      'every subscriber a second time.'
    );
  }
  return (
    'No Resend draft exists yet, so subscribers have not been emailed. The automated pipeline keeps ' +
    'retrying for the first 2 days after opening (its daily run is mid-morning New York time) and will ' +
    'usually create the draft then; if it does, you will see it in Resend and can ignore this alert. ' +
    'If it stays blocked, you can force it.\n\n' +
    `Check what blocked it:\n${checklist}\n\n` +
    'Then send (force_broadcast=true is required while QA errors remain):\n' +
    `  gh workflow run "Opening Night Broadcast" -f lookback_days=${m.daysSinceOpening + 1} -f force_broadcast=true`
  );
}

const STATE_LABEL = {
  'never-drafted': 'no draft created yet',
  'draft-stuck': 'draft created but never sent',
  'draft-unknown': 'draft 404s in Resend — may or may not have sent',
  'covered-by-roundup': 'already covered by the West End Weekly Round-up — no send needed',
};

async function main() {
  const showsRaw = readJson('shows.json', null);
  // Fail loudly rather than reporting a cheerful zero off a missing/partial
  // core-data checkout — "no missed broadcasts" read off no shows at all is
  // exactly the confident-wrong-answer this sweep exists to prevent.
  if (!showsRaw || !Array.isArray(showsRaw.shows) || showsRaw.shows.length === 0) {
    console.error('::error::shows.json missing or empty — cannot check for missed broadcasts');
    process.exit(1);
  }

  const reviewsRaw = readJson('reviews.json', []);
  const reviews = Array.isArray(reviewsRaw) ? reviewsRaw : (reviewsRaw.reviews || []);
  if (!reviews.length) {
    console.error('::error::reviews.json missing or empty — cannot evaluate broadcast readiness');
    process.exit(1);
  }

  // Fail closed on a tracker that is absent, unparseable, or the wrong shape —
  // not merely empty. This file is gitignored in the public repo and arrives
  // via checkout-core-data, whose own canary validates only shows.json and
  // reviews.json, so a partial copy would not be caught upstream. Reading a
  // missing tracker as "nothing was ever drafted" would page for every
  // qualifying show at once: a confident, entirely wrong alert naming shows
  // that DID send. An existing-but-empty tracker is legitimate (nothing
  // drafted yet), so only absence or corruption is fatal.
  if (!fileExists('opening-night-sent.json')) {
    console.error('::error::opening-night-sent.json absent — cannot tell drafted from never-drafted (expected via checkout-core-data)');
    process.exit(1);
  }
  const sentRaw = readJson('opening-night-sent.json', null);
  if (!sentRaw || typeof sentRaw !== 'object' || typeof sentRaw.shows !== 'object' || sentRaw.shows === null) {
    console.error('::error::opening-night-sent.json is unparseable or missing its `shows` object — refusing to report every show as never-drafted');
    process.exit(1);
  }

  // Absent/unparseable is non-fatal here (unlike opening-night-sent.json above):
  // worst case is treating no shows as round-up-covered, which just means this
  // sweep behaves exactly as it did before this predicate existed.
  const newsletterState = readJson('newsletter-state.json', null);
  const newsletterIssues = (newsletterState && Array.isArray(newsletterState.issues)) ? newsletterState.issues : [];

  let missed = findMissedBroadcasts({
    shows: showsRaw.shows,
    sentShows: sentRaw.shows,
    reviews,
    now: Date.now(),
    newsletterIssues,
  });

  // Ask Resend before paging about a draft that looks unsent (BRO-4474):
  // a send the reconciler missed paged the owner for an email they had sent.
  // Decision logic + time budget: applyLiveBroadcastStatus. Read-only (the
  // reconciler stays the tracker's only writer), skipped without a key, and
  // any failed or slow GET pages on tracker state as before.
  if (!DRY_RUN && process.env.RESEND_API_KEY) {
    const { getBroadcastWithRetry } = require('./reconcile-broadcast-state');
    const fetchStatus = async (draftId) => {
      const res = await getBroadcastWithRetry(draftId);
      return res && res.ok && res.data ? res.data.status : null;
    };
    const live = await applyLiveBroadcastStatus(missed, sentRaw.shows, fetchStatus);
    for (const id of live.confirmedSent) {
      console.log(`::warning::${id}: Resend reports the draft SENT but the tracker still says draft; not paging. If this repeats, reconcile-broadcast-state is not updating the tracker.`);
    }
    for (const n of live.notes) console.log(`::warning::${n}`);
    missed = live.missed;
  }

  // Only the 8h and 24h sweeps page; the 8h one is skipped when the overdue pager already did.
  const toPage = stagesToPage(missed, sentRaw.shows);
  const alertable = missed.filter((m) => m.alertable);
  const aged = missed.filter((m) => !m.alertable);

  // Unsent drafts, whatever their show's state (BRO-2935). The never-sent pass
  // above only sees shows that qualified and are inside their opening window,
  // so a draft for anything else used to sit in Resend unseen for months.
  const staleDrafts = findStaleDrafts(sentRaw.shows, Date.now());
  const pageableDrafts = selectPageableStaleDrafts(staleDrafts, {
    alertableMissedIds: alertable.filter((m) => m.state === 'draft-stuck').map((m) => m.id),
    roundupCoveredIds: (showsRaw.shows || [])
      .filter((s) => s.category === 'west-end' && wasCoveredByWeeklyRoundup(newsletterIssues, s.id, s.openingDate))
      .map((s) => s.id),
  });

  // The snapshot is long-lived on purpose. Alerting stops after the 24h stage, but dropping aged shows from the record entirely would
  // recreate this sweep's own bug at a longer horizon — health-check.js reads
  // this file for the daily digest, so an aged-out show stays visible there
  // instead of disappearing.
  const snapshot = {
    generatedAt: new Date().toISOString(),
    missedCount: missed.length,
    alertableCount: alertable.length,
    agedOutCount: aged.length,
    missed,
    staleDrafts,
  };
  if (!DRY_RUN) {
    try {
      fs.mkdirSync(path.dirname(SNAPSHOT_PATH), { recursive: true });
      fs.writeFileSync(SNAPSHOT_PATH, JSON.stringify(snapshot, null, 2));
    } catch (err) {
      console.error(`::warning::could not write ${SNAPSHOT_PATH}: ${err.message}`);
    }
  }

  if (AS_JSON) console.log(JSON.stringify(snapshot, null, 2));

  // Before the early returns below: those fire on every clean day.
  // Isolated: a Resend or ledger failure here must not cost the never-sent
  // pages below.
  try {
    await alertStaleDrafts(pageableDrafts, staleDrafts);
  } catch (err) {
    console.error(`::warning::unsent-draft alert pass failed: ${err.message}`);
  }

  if (!missed.length) {
    console.log('No missed opening-night broadcasts.');
    // Close any open ledger conditions so a resolved show doesn't sit "open"
    // forever and its NEXT occurrence reads as a continuing incident.
    if (!DRY_RUN) resolveAll([]);
    return;
  }

  console.log(`Missed opening-night broadcasts (${missed.length}; ${alertable.length} in the first-two-days alert window, ${aged.length} past it):`);
  for (const m of missed) {
    console.log(`  - ${m.title} (${m.id}) — opened ${m.openingDate}, ${m.daysSinceOpening}d ago, ${m.scoredReviews} scored reviews, ${STATE_LABEL[m.state] || m.state}${m.alertable ? ` [alert stage ${m.alertStage}${toPage.includes(m) ? '' : ', not paging: you are already being told about this one'}]` : ' [past the alert window, digest only]'}`);
  }

  if (DRY_RUN) {
    console.log('--dry-run: no alert routed, no snapshot written.');
    return;
  }

  resolveAll(toPage.map((m) => neverSentConditionKey(m.id, m.alertStage)));

  const { routeAlert } = require('./lib/owner-alert-router');

  // ONE ALERT PER SHOW, not one alert naming the current set.
  // A combined `...:' + sortedIds` key looks like dedup but defeats it: the set
  // changes whenever any show ages in or out, and every change is a brand-new
  // conditionKey whose cooldown starts at zero, so three unresolved shows could
  // page most days of a week while nothing actually changed. A per-show key
  // means each show pages on its own schedule, and resolving one cannot re-page
  // the others.
  for (const m of toPage) {
    const copy = stageAlertCopy(m);
    const result = await routeAlert({
      conditionKey: neverSentConditionKey(m.id, m.alertStage),
      title: copy.title,
      description:
        `${m.title} opened ${m.openingDate} and qualified to broadcast (${m.readiness}), ` +
        `but subscribers have not been emailed yet. State: ${STATE_LABEL[m.state] || m.state}.\n\n` +
        `${remediationFor(m, sentRaw.shows)}\n\n${copy.footer}`,
      severity: 'error',
      disposition: 'human',
      // Each stage pages once. The weekly cooldown is a backstop, not a schedule.
      cooldownHours: 24 * 7,
      fields: [
        { name: 'Show', value: `${m.title} (${m.id})` },
        { name: 'Opened', value: `${m.openingDate} (${m.alertStage === '24h' ? 'final check' : 'first check'})` },
        { name: 'State', value: STATE_LABEL[m.state] || m.state },
        { name: 'Readiness', value: m.readiness },
      ],
    });
    // 'digest' means the page-worthy gate (card #611) downgraded this from
    // 'human'. The owner still sees it — in the next morning digest — so it
    // counts as informed, and nothing here should treat it as a failure. But
    // it is worth saying out loud: this sweep's whole premise is that the PAGE
    // is the recovery mechanism (nothing retries a missed send automatically),
    // so a silent downgrade turns same-day recovery into next-digest recovery.
    // If this line starts appearing, 'broadcast:never-sent:' has fallen off
    // PAGE_WORTHY_PREFIXES in scripts/lib/page-worthy-alerts.js.
    if (result.action === 'digest') {
      console.log(`::warning::${m.id}: never-sent alert was downgraded to the morning digest — check that 'broadcast:never-sent:' is still in scripts/lib/page-worthy-alerts.js`);
    } else {
      console.log(`[alert-router] ${m.id} (${m.state}): ${result.action}`);
    }
  }
}

const DRAFT_UNSENT_PREFIX = 'broadcast:draft-unsent:';

/**
 * Unsent Resend drafts (BRO-2935). The weekly page is off since BRO-8703 (STALE_DRAFT_MAX_ALERT_AGE_DAYS = 0):
 * this lists them, and resolves any open legacy `broadcast:draft-unsent:` condition. If the cap is raised it
 * pages again, one condition per draftId, weekly until sent or discarded. A live GET first drops any
 * draft Resend already sent (the tracker can lag, BRO-4474); a failed or slow
 * GET pages on tracker state, the same rule as applyLiveBroadcastStatus.
 */
async function alertStaleDrafts(pageable, allStale) {
  for (const d of allStale) {
    console.log(`  - unsent draft ${d.draftId.slice(0, 8)} (${d.showIds.join(', ')}), created ${d.draftCreatedAt.slice(0, 10)}, ${d.ageDays}d old${pageable.includes(d) ? '' : ' [not paging]'}`);
  }
  if (DRY_RUN) return;

  let toPage = pageable;
  if (pageable.length && process.env.RESEND_API_KEY) {
    const { getBroadcastWithRetry } = require('./reconcile-broadcast-state');
    const deadline = Date.now() + 30_000;
    toPage = [];
    for (const d of pageable) {
      if (Date.now() > deadline) { toPage.push(d); continue; }
      const res = await getBroadcastWithRetry(d.draftId);
      const status = res && res.ok && res.data ? String(res.data.status || '').toLowerCase() : null;
      if (status && status !== 'draft') {
        console.log(`::warning::draft ${d.draftId}: tracker says draft, Resend says ${status}; not paging (reconcile-broadcast-state will catch up)`);
        continue;
      }
      toPage.push(d);
    }
  }

  const { routeAlert, resolveCondition } = require('./lib/owner-alert-router');
  // Resolve only drafts that are really gone (sent, deleted, discarded, or past
  // the alert window). A draft merely held back this run (its show is in a
  // never-sent page) stays open, so it does not re-page as new the day that
  // page ages out.
  const dropped = new Set(pageable.filter((d) => !toPage.includes(d)).map((d) => d.draftId));
  const open = new Set(allStale
    .filter((d) => d.ageDays <= STALE_DRAFT_MAX_ALERT_AGE_DAYS && !dropped.has(d.draftId))
    .map((d) => DRAFT_UNSENT_PREFIX + d.draftId));
  let ledger = null;
  try {
    ledger = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'audit', 'alert-ledger.json'), 'utf8'));
  } catch { /* no ledger yet */ }
  for (const [key, c] of Object.entries((ledger && ledger.conditions) || {})) {
    if (!key.startsWith(DRAFT_UNSENT_PREFIX) || open.has(key) || !c || c.status !== 'open') continue;
    try {
      resolveCondition(key);
      console.log(`[alert-router] resolved ${key}`);
    } catch (err) {
      console.error(`::warning::could not resolve ${key}: ${err.message}`);
    }
  }

  for (const d of toPage) {
    const shows = d.showIds.join(', ');
    const result = await routeAlert({
      conditionKey: DRAFT_UNSENT_PREFIX + d.draftId,
      title: `Opening-night email draft waiting ${d.ageDays} days unsent: ${shows}`,
      description:
        `A Resend broadcast draft for ${shows} was created ${d.draftCreatedAt.slice(0, 10)} ` +
        `(${d.ageDays} days ago) and has not been sent, so subscribers have not received it.\n\n` +
        `Either press Send in Resend:\n  ${d.draftUrl || 'https://resend.com/broadcasts'}\n\n` +
        'or, if it is too late to be worth sending, delete it without sending (the owner policy, ' +
        `BRO-2935) with the Discard Broadcast Draft workflow, shows=${d.showIds.join(',')}. ` +
        `Do NOT re-run the broadcast: that makes a second draft. This alert repeats weekly and stops ` +
        `once the draft is sent or discarded.`,
      severity: 'error',
      disposition: 'human',
      cooldownHours: 24 * 7,
      fields: [
        { name: 'Shows', value: shows },
        { name: 'Draft created', value: `${d.draftCreatedAt.slice(0, 10)} (${d.ageDays} days ago)` },
        { name: 'Draft', value: d.draftUrl || d.draftId },
      ],
    });
    console.log(`[alert-router] draft ${d.draftId.slice(0, 8)}: ${result.action}`);
    // Same guard as the never-sent alert above: 'digest' means the page-worthy
    // gate downgraded a 'human' alert, so the owner only hears tomorrow.
    if (result.action === 'digest') {
      console.log(`::warning::draft ${d.draftId.slice(0, 8)}: unsent-draft alert was downgraded to the morning digest — check that 'broadcast:draft-unsent:' is still in scripts/lib/page-worthy-alerts.js`);
    }
  }
}

/**
 * Close ledger conditions that are no longer being paged (sent, past the 24h
 * stage, or the legacy weekly key), so they stop reading as an open incident.
 */
function resolveAll(stillOpenKeys) {
  let resolveCondition;
  try {
    ({ resolveCondition } = require('./lib/owner-alert-router'));
  } catch {
    return;
  }
  if (typeof resolveCondition !== 'function') return;
  // Keys are per show and stage. Legacy `broadcast:never-sent:<id>` conditions
  // (the old weekly page) are never in this set, so they resolve here.
  const keep = new Set(stillOpenKeys);
  let ledger;
  try {
    ledger = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'audit', 'alert-ledger.json'), 'utf8'));
  } catch {
    return;
  }
  const conditions = (ledger && ledger.conditions) || {};
  for (const key of Object.keys(conditions)) {
    if (!key.startsWith('broadcast:never-sent:')) continue;
    if (keep.has(key)) continue;
    if (conditions[key] && conditions[key].status !== 'open') continue;
    try {
      resolveCondition(key);
      console.log(`[alert-router] resolved stale condition ${key}`);
    } catch (err) {
      console.error(`::warning::could not resolve ${key}: ${err.message}`);
    }
  }
}

main().catch((err) => {
  console.error(`::error::check-missed-broadcasts failed: ${err.message}`);
  process.exit(1);
});
