#!/usr/bin/env node

/**
 * Email the owner what the feedback pipeline did with every submission in a run
 * — routed, parked, diagnosed, or failed.
 *
 * WHY THIS EXISTS (2026-08-05, GH #543, the SECOND time this bit):
 * Before this script, a user submission could be fetched, categorized, turned
 * into a GitHub issue and parked with NOBODY told. Three separate design
 * choices stacked into total silence:
 *
 *   1. process-feedback.yml DELETEs the owner's repo subscription every run,
 *      so bot-created issues never email them (deliberate — it was killing the
 *      owner's inbox with digest noise).
 *   2. The only Resend email in process-feedback.js goes to the SUBMITTER, and
 *      is skipped entirely when they leave the email field blank (#543 did).
 *   3. Nothing in the repo queries the `needs-review` / `feedback-digest`
 *      labels those issues carry.
 *
 * So "park it for review" resolved to "drop it". #505 sat untouched until the
 * owner resubmitted it as a live test; #543 sat untouched until the owner
 * noticed the Formspree notification and asked why nothing had happened.
 *
 * The rule this encodes: every run that saw a submission sends exactly one
 * owner email, whether the pipeline succeeded, partially succeeded, or failed.
 * Silence is now only ever "no new feedback" — never "something happened and
 * you weren't told".
 *
 * Input:  data/audit/feedback-run-report.json, written by process-feedback.js
 *         and enriched with issue numbers + dispatch results by the workflow's
 *         github-script step.
 * Env:    Optional: GITHUB_RUN_URL, PIPELINE_STATUS ('success' | 'failure' |
 *         'cancelled') so a crashed run still reports. RESEND_API_KEY /
 *         OWNER_EMAIL are only consulted if the router actually pages.
 *
 * DELIVERY (2026-08-05): this goes through routeAlert(), not a direct Resend
 * call. The owner's standing mandate (card #611) is that no sender emails them
 * directly unless its conditionKey is on the page-worthy allowlist in
 * scripts/lib/page-worthy-alerts.js; everything else lands in the daily digest.
 * "Feedback was processed" is not site-down / opening-night-dead / data-loss,
 * so it is digest-tier by default and the owner still hears about every
 * submission within a day. Promoting it to an immediate email is one line in
 * page-worthy-alerts.js if they ever want that.
 *
 * Exit code is ALWAYS 0 for a missing/empty report: "no new feedback this run"
 * is the overwhelmingly common case and must not paint the workflow red.
 * A genuine delivery failure exits 1 so the workflow's notify-failure step
 * fires — an alerting system that can fail silently is what this replaces.
 */

const fs = require('fs');
const path = require('path');
const { routeAlert } = require('./lib/owner-alert-router.js');
const { MAX_STORED_MESSAGE } = require('./lib/feedback-request-ledger.js');
const { describeDispatchesPlainly } = require('./lib/content-request-routing.js');

const REPORT_PATH = path.join(__dirname, '../data/audit/feedback-run-report.json');

/**
 * One block per submission saying, in plain English, what happened to it and —
 * when it stalled — what the owner can do in one click.
 *
 * Ordered worst-first so the thing needing the owner is never below the fold.
 *
 * WORDING (2026-08-05, owner on two real notifications): "I have no idea what
 * this email is telling me. It's all technical mumbo jumbo", and of a stalled
 * row, "this one is not clear nor is it actionable". So:
 *   - `detail` says what happened to their request, never what ran. Workflow
 *     filenames and JSON input blobs stay out of the owner's inbox; the plain
 *     sentence comes from content-request-routing.js's WORKFLOW_LABELS.
 *   - `whatNow` says, in one sentence, what happens next.
 */
function describeOutcome(item) {
  const dispatched = (item.dispatches || []).filter((d) => d.ok);
  const failed = (item.dispatches || []).filter((d) => d && d.ok === false);
  const parked = (item.plannedActions || []).filter((a) => a.kind === 'unroutable');
  // BRO-10023: every report with an issue gets a worker (file-feedback-card.js,
  // then card-parked-feedback.js as the backstop), so it never needs the owner.
  // Only one that never became an issue has nobody on it.
  const onIt = Boolean(item.issueNumber);
  const next = 'You get one email with the outcome when it closes.';

  if (failed.length > 0) {
    return {
      rank: 0,
      state: 'COULD NOT START THE WORK',
      color: '#b91c1c',
      detail:
        `The site tried to start the work and GitHub refused it (${
          failed.map((d) => d.error || 'no reason given').join('; ')
        }). Nothing has been done about this request yet.`,
      whatNow: onIt ? `A worker picks it up within the hour. ${next}` : 'It never became an issue, so nobody has it.',
      needsYou: !onIt,
    };
  }
  if (parked.length > 0) {
    return {
      rank: 1,
      state: 'A WORKER HAS IT',
      color: '#b45309',
      // The reasons are written for a human already (e.g. "already has 12
      // review(s); not auto-gathering"), so they are quoted, not re-worded.
      detail: `The site could not do this one by itself: ${parked.map((a) => a.reason).join('; ')}.`,
      whatNow: onIt ? `A worker is on it. ${next}` : 'It never became an issue, so nobody has it.',
      needsYou: !onIt,
    };
  }
  if (dispatched.length > 0) {
    return {
      rank: 2,
      state: 'ALREADY BEING HANDLED',
      color: '#15803d',
      detail: `${describeDispatchesPlainly(dispatched)}. You will get another email when it is live on the site.`,
      needsYou: false,
    };
  }
  if (item.diagnosed) {
    // BRO-7693: a diagnosis is not a fix. This used to say "ALREADY BEING
    // HANDLED ... started a fix", which read as done while the bug sat open.
    return {
      rank: 1,
      state: 'DIAGNOSED, NOT FIXED YET',
      color: '#b45309',
      detail: `${item.summary || 'The site worked out what was wrong'}. No fix is live yet. Nothing is confirmed fixed until the issue closes.`,
      whatNow: `If the automatic fix does not land, a worker takes over. ${next}`,
      needsYou: false,
    };
  }
  if (startsWork(item)) {
    // No diagnosis and no dispatch: an idea, a question, or a report the site
    // could not match to a show. A worker reads it.
    return {
      rank: 1,
      state: onIt ? 'A WORKER HAS IT' : 'NOBODY IS ON THIS YET',
      color: '#b45309',
      detail: item.category === 'Bug' || item.category === 'Content Error'
        ? 'This is a real problem report, but the site could not work out by itself which show or fix it is about.'
        : 'An idea or a question about the site.',
      whatNow: onIt ? `A worker is on it. ${next}` : 'It never became an issue, so nobody has it.',
      needsYou: !onIt,
    };
  }
  const personal = item.nothingToDo === 'personal';
  return {
    rank: 3,
    state: personal ? 'WRITTEN TO YOU' : 'NOTHING TO DO',
    color: '#525252',
    detail: personal
      ? 'Written to you rather than about the site, so no work was started.'
      : item.nothingToDo === 'spam' ? 'Looks like spam or a sales pitch. No work was started and nobody was thanked.'
      : 'Kind words with nothing asked for, so no work was started.',
    whatNow: item.nothingToDo === 'spam' ? undefined
      : !item.email ? 'They left no email address.'
      : item.replyPrepared ? 'A short thank-you is drafted for you to send.' : 'No thank-you could be drafted.',
    needsYou: false,
  };
}

/** Whether this message was meant to start work. Reports written before needsWork existed fall back to the category. */
function startsWork(item) {
  if (typeof item.needsWork === 'boolean') return item.needsWork;
  return ['Bug', 'Content Error', 'Feature Request'].includes(item.category);
}

/**
 * A submission's identity for dedup purposes. submissionId() is what
 * feedback-run-report.js keys items on; the issue number and the show/message
 * pair are fallbacks so an item that never got an id still contributes
 * something stable rather than collapsing every run onto one key.
 */
function itemKey(item) {
  return String(
    (item && (item.submissionId || item.issueNumber)) ||
      `${(item && item.show) || ''}|${(item && item.message) || ''}`
  );
}

/**
 * Build the routeAlert() payload for one pipeline run.
 *
 * conditionKey is the SET of submissions this run saw, not the run itself: two
 * runs over the same submissions are the same incident (the router silences the
 * second), while a genuinely new submission produces a new key and notifies
 * immediately. Keying on the run id instead would defeat the ledger entirely;
 * keying on a constant would silence every submission after the first.
 */
function buildAlert(report, pipelineStatus, runUrl) {
  const held = Number(report.heldForFlood) || 0;
  if (held > 0 && !(report.items || []).length) {
    return {
      conditionKey: `feedback-flood:${String(report.generatedAt || '').slice(0, 10)}`,
      title: `Feedback: ${held} messages held, far more than usual today`,
      description: `The feedback form has had an unusual number of messages today, so ${held} are waiting and nobody is working on them yet. The next runs take them as the daily limit frees up. If this keeps up for a week, the oldest would be missed.`,
      severity: 'error',
      url: runUrl || undefined,
    };
  }
  const items = Array.isArray(report.items) ? report.items : [];
  const rows = items
    .map((item) => ({ item, outcome: describeOutcome(item) }))
    .sort((a, b) => a.outcome.rank - b.outcome.rank);

  const needsYou = rows.filter((r) => r.outcome.needsYou).length;
  const failedRun = Boolean(pipelineStatus && pipelineStatus !== 'success');

  // Never "all handled automatically": on 2026-12-28 that was said of a report
  // nobody had started on (BRO-10023). Say what is being worked on and what is not.
  const working = items.filter(startsWork).length;
  const personal = items.filter((i) => !startsWork(i) && i.nothingToDo === 'personal').length;
  const idle = items.length - working - personal;
  const tally = [
    working ? `${working} being worked on` : '',
    personal ? `${personal} written to you` : '',
    idle ? `${idle} with nothing to do` : '',
  ].filter(Boolean).join(', ') || 'no messages';

  const heldNote = held > 0 ? `${held} more ${held === 1 ? 'is' : 'are'} waiting because today's messages are far more than usual; later runs take them.` : '';

  const title = failedRun
    ? `Feedback pipeline ${pipelineStatus} — ${items.length} submission(s) may be unprocessed`
    : needsYou > 0
    ? `Feedback: ${needsYou} of ${items.length} need${needsYou === 1 ? 's' : ''} you`
    : `Feedback: ${tally}`;

  // NOTE: this description is queued into data/audit/alert-digest-queue.json,
  // which the workflow COMMITS to a PUBLIC repo. So it carries no submitter
  // name and no submitter email, ever, and the free-text message is capped —
  // exactly the rule scripts/lib/feedback-request-ledger.js already follows for
  // the sibling public ledger (the message itself is already verbatim in the
  // public GitHub issue, so the cap is belt-and-braces; identity is not).
  // The issue link is where the owner goes for who-sent-it.
  const lines = rows.map(({ item, outcome }) => {
    const issueUrl = item.issueNumber
      ? `https://github.com/thomaspryor/Broadwayscore/issues/${item.issueNumber}`
      : null;
    const message = item.message
      ? String(item.message).slice(0, MAX_STORED_MESSAGE)
      : '(no message)';
    // Front-loaded: the digest renders a queued row as clip(description, 200),
    // so the first line has to carry the whole meaning on its own — the show,
    // what happened to it, and what it needs.
    const block = [
      `${item.show || 'A message with no show named'} — ${outcome.detail || '—'}${outcome.whatNow ? ` ${outcome.whatNow}` : ''}`,
      `  They wrote: "${message}"`,
    ];
    if (issueUrl) block.push(`  Full details and who sent it: ${issueUrl}`);
    return block.join('\n');
  });

  const header = [
    `${items.length} message${items.length === 1 ? '' : 's'} from users came in${report.spamFlaggedCount ? `, plus ${report.spamFlaggedCount} flagged as spam` : ''}.`,
    needsYou > 0
      ? `${needsYou} of them stalled and need${needsYou === 1 ? 's' : ''} a person.`
      : `${tally[0].toUpperCase()}${tally.slice(1)}.`,
    heldNote,
    failedRun
      ? `The run itself ended as "${pipelineStatus}", so some messages may not have been processed at all.`
      : '',
  ]
    .filter(Boolean)
    .join(' ');

  return {
    // Deduped, then sorted: a report that lists the same submission twice must
    // produce the SAME key as one that lists it once, or the duplicate silently
    // slips past the router's cooldown as a "new" incident.
    conditionKey: `feedback-outcomes:${[...new Set(items.map(itemKey))].sort().join(',')}`,
    title,
    description: [header, ...lines].join('\n\n'),
    // Anything needing the owner, or a run that did not finish, is an error —
    // that is what decides the digest's severity ordering. A fully-automated
    // run is informational.
    severity: failedRun || needsYou > 0 ? 'error' : 'info',
    // A run where nothing stalled is a receipt, not a fix request. Without this
    // digest-autofix.js spends a whole session on "everything worked" (its
    // default for any queued row is auto-dispatch — see queueDigestLine).
    ...(failedRun || needsYou > 0 ? {} : {
      // BRO-5481: a receipt is told as one FYI line, never counted as an owner
      // decision and never given a Dispatch-a-fix button.
      info: true,
    }),
    url: runUrl || undefined,
    fields: [
      { name: 'Submissions', value: String(items.length) },
      { name: 'Need you', value: String(needsYou) },
      { name: 'Pipeline status', value: pipelineStatus || 'success' },
    ],
  };
}

async function main() {
  let report;
  try {
    report = JSON.parse(fs.readFileSync(REPORT_PATH, 'utf8'));
  } catch {
    console.log('No feedback run report — nothing to notify.');
    return;
  }

  const items = Array.isArray(report.items) ? report.items : [];
  if (items.length === 0 && !report.heldForFlood) {
    console.log('Run report has no items — nothing to notify.');
    return;
  }

  const alert = buildAlert(
    report,
    process.env.PIPELINE_STATUS || 'success',
    process.env.GITHUB_RUN_URL || ''
  );

  let result;
  try {
    // 'human' is the honest request — the owner asked to be told about every
    // submission. The router's page-worthy gate (card #611) decides whether
    // that means an immediate email or a line in the next daily digest; either
    // way the owner IS told, which is the guarantee this script exists for.
    result = await routeAlert({ ...alert, disposition: 'human' });
  } catch (err) {
    console.error(`::error::Failed to route feedback outcomes to the owner: ${err.message}`);
    process.exit(1);
  }

  // routeAlert returns without recording when delivery actually failed (Resend
  // down, etc). Treat that as the send failure it is, so the workflow's
  // notify-failure step fires instead of the run looking clean.
  // result.action === 'digest' means the page-worthy gate (card #611) folded
  // this into tomorrow's digest instead of emailing — that still satisfies
  // "the owner was told", so only a 'human' request that failed to deliver
  // counts as failure here.
  if (result.action === 'human' && result.delivered === false) {
    console.error(`::error::Owner alert delivery FAILED for "${alert.title}" — nobody was notified.`);
    process.exit(1);
  }

  console.log(
    result.action === 'silent'
      ? `Already reported, not repeating: "${alert.title}"`
      : `Owner notified (${result.action}): "${alert.title}"`
  );
}

module.exports = { buildAlert, describeOutcome, itemKey, startsWork };

if (require.main === module) {
  main().catch((err) => {
    console.error(`::error::notify-feedback-outcomes crashed: ${err.message}`);
    process.exit(1);
  });
}
