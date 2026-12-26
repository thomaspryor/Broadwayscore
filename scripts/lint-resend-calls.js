#!/usr/bin/env node
/**
 * Lint: no NEW direct api.resend.com callers outside the allowlist.
 *
 * Enforces the design principle in
 * ~/Documents/claude-outputs/email-consolidation-plan-2026-07-21.md: every
 * owner-facing alert must go through scripts/lib/owner-alert-router.js (or,
 * for the small set of owner-confirmed product emails, one of the existing
 * KEEP senders) instead of hitting Resend directly. Without this gate,
 * "route new alerts through the router" is a convention a future session can
 * silently forget — this makes forgetting impossible instead of unlikely.
 *
 * ALLOWLIST is the full inventory of files that called api.resend.com as of
 * 2026-07-22 (Sprint 1 of the email-consolidation plan) — grandfathered so
 * this gate doesn't red CI on day one. Sprints 2/3 migrate most of these onto
 * the router; as each one is migrated, remove it from ALLOWLIST so it can
 * never silently regain a direct call. Do NOT add a new file to ALLOWLIST to
 * unblock a failing PR — route through owner-alert-router.js instead (or, for
 * a genuine new product email, get explicit owner sign-off and note why here).
 */

const fs = require('fs');
const { readWorkflowFilesOrFailClosed } = require('./lib/workflow-glob-guard.js');
const path = require('path');

const REPO_ROOT = path.join(__dirname, '..');
const NEEDLE = 'api.resend.com';

const ALLOWLIST = new Set([
  // Router + base send lib
  'scripts/lib/cloud-secrets-smoke.js', // BRO-6258: read-only GET /domains key check for check-cloud-secrets.js --smoke; sends nothing
  'scripts/lib/ceo-dashboard/sources.js', // BRO-9749: GET /emails read-only, counts delivered and clicked per send for the owner dashboard; sends nothing
  'scripts/lib/discord-notify.js', // sendAlert() — the shared human-disposition email path
  // KEEP — owner-confirmed product emails (email-consolidation-plan-2026-07-21.md)
  'src/lib/email-prefs.js', // BRO-9315 (owner chose the full plan, Dec 14): reader email settings read and change Resend contacts/topics, plus the one "here is your settings link" email a reader asks for
  'src/lib/critic-server.ts', // BRO-6895: one claim email to OWNER_EMAIL per critic page claim (owner-approved spec), reply-to the critic
  'scripts/critic-opening-night-email.ts', // BRO-6895: opt-in transactional "your review is in" email to verified critics; dry-run default, needs --send --yes
  'scripts/lib/owner-email-send.js', // BRO-8688: transactional send + ledger for the weekly growth brief (owner-approved in chat 2026-12-02); never a broadcast
  'scripts/send-morning-digest.js', // the ONE scheduled owner email/day (loop retired 2026-07-27)
  'scripts/send-daily-digest.js',
  'scripts/send-opening-digest.js',
  'scripts/reddit-engagement-digest.js',
  'scripts/fantasy-weekly-email.js',
  'scripts/predict-the-score-weekly.js', // owner-requested Friday product email, counts only (BRO-7463)
  'scripts/generate-remediation-plan.js',
  'scripts/lib/owner-email-thread.js', // BRO-7847: owner-approved (2026-11-19) reader-feedback proposal email, OWNER_EMAIL only, no `to` parameter, one per issue, 10/day cap
  'scripts/lib/brand-mention-email.js',
  'scripts/autonomous-email.js',
  // Weekly traffic-source report to the owner (BRO-3419). Owner sign-off
  // 2026-09-20 on being handed the GitHub run URL: "Why would it be useful to
  // be at a GitHub URL? I never go there." Transactional to OWNER_EMAIL only.
  'scripts/lib/traffic-report-email.js',
  // Reddit opening-post drafts, one email per new draft (BRO-4360). Owner
  // sign-off 2026-09-29: "Send it as a separate email, not an existing one."
  // Transactional to the owner only.
  'scripts/send-reddit-post-email.js',
  // "Reader fix applied" email, one per fixed reader bug report (BRO-4452).
  // Owner sign-off 2026-10-01: "If a reader sends a bug, and you fix it, I
  // need to know what the reader sent in, their name, email address, etc."
  // Transactional to the owner only.
  'scripts/lib/owner-fix-email.js',
  // One-time welcome email to each new account (BRO-4620). Owner sign-off
  // 2026-10-04: "yes new accounts should get a welcome email." Transactional,
  // one recipient per call, never the broadcasts API. Its failure alerts go
  // through routeAlert, not this direct call.
  // Welcome email to each NEW Profitability Scorecard sign-up (BRO-6309). Owner
  // sign-off 2026-11-01 ("Yes, option A, that's what I asked for"). One
  // transactional send per address, claim-before-send once-only, off until
  // MONEY_WELCOME_ENABLED=true, never a broadcast or audience send.
  'scripts/send-money-welcome.js',
  'scripts/send-welcome-emails.js',
  // Getting-started series for new accounts (BRO-9316). Owner sign-off
  // 2026-12-14 ("Yes, switch on when ready"). Transactional, one recipient per
  // call, claim-before-send per account and step, off until SERIES_SEND_FROM is
  // set; its failure alerts go through routeAlert.
  'scripts/send-welcome-series.js',
  // Grandfathered — not yet migrated (Sprint 2/3 targets). Remove each line as
  // it's migrated onto owner-alert-router.js.
  'scripts/sync-followers.js',
  'scripts/lib/signup-city-tags.js', // BRO-6929: not a sender. Only GET/POST /contact-properties and PATCH /contacts/{email} to write the `city` property on existing subscribers; no /emails, /broadcasts or /send anywhere in the file. Split out of sync-followers.js (above) so the push logic is unit-testable with a fake http
  'scripts/execute-approved-fix.js',
  'scripts/send-opening-night-broadcast.js',
  'scripts/send-btc-results.js',
  // Entrant-facing BTC confirmation resend (BRO-1325, owner-filed: "send retroactive
  // confirmation emails to all entrants" — its Suggested approach specifies Resend
  // directly). Goes to contest entrants, NOT the owner, so owner-alert-router.js is the
  // wrong path; this is the same product-email family as send-btc-results.js above.
  'scripts/send-btc-confirmation-emails.js',
  'scripts/reconcile-broadcast-state.js',
  'scripts/health-check.js',
  'scripts/check-opening-night-readiness.js',
  'scripts/autonomous-merge.js',
  'scripts/autonomous-deadman.js',
  'scripts/check-secrets-health.js', // GET /domains key-validity probe, not an alert send
  'scripts/newsletter/check-drafts-status.mjs', // GET /broadcasts read-only status probe, never touches /send
  // GET /broadcasts + GET /broadcasts/{id} to reconcile the dedup ledger against what
  // was actually sent (task #1686). Its ONE fetch (resendGet) passes no `method`, so it
  // cannot POST/PATCH, and its only write target is local data/newsletter-state.json —
  // it sends nothing. If a future edit adds a `method:` or a /send|/emails call here,
  // this comment is falsified and the entry must come back out.
  'scripts/newsletter/verify-sent-vs-state.mjs',
  'scripts/lib/resend-owner-emails.js', // GET /emails read-only history reader (BRO-4373; moved out of monitor-scheduled-email-count.js, card #510) — shared by the monitor and check-morning-digest-sent.js, which alert via routeAlert()
  'scripts/send-follow-notifications.js',
  'scripts/newsletter/create-broadcast-draft.mjs',
  'scripts/lib/resend-draft-upsert.js', // not a new sender: the GET/PATCH/POST /broadcasts draft lookup moved out of three allowlisted wrappers (fantasy-weekly-email, send-opening-night-broadcast, create-broadcast-draft) so they share one dedup (BRO-3494/3493); never calls /send
  'scripts/newsletter/send-test.mjs',
  'scripts/newsletter/resend-subject-history.mjs', // BRO-7168: GET-only reads of recent weekly subjects + this week's draft subject for the subject writer; never POST/PATCH/send
  'scripts/money-monthly/send-preview.mjs', // BRO-6773 (owner asked for this monthly money email, 2026-10-31): one transactional /emails POST to the owner, recipient from MONEY_PREVIEW_RECIPIENT/OWNER_EMAIL; no broadcasts or /send anywhere in the file
  'scripts/money-monthly/sync-audience.mjs', // BRO-6773 (same owner request): read-only unless --apply, which POSTs contacts to the separate money audience only; refuses the General audience; no broadcasts or /send
  '.github/workflows/btc-results-preview.yml',
  '.github/workflows/scraper-cost-report.yml',
  '.github/workflows/weekly-stubhub-validate.yml',
  '.github/workflows/weekly-affiliate-report.yml',
  '.github/workflows/investigate-alert.yml',
  '.github/workflows/process-review-submission.yml',
  'scripts/lib/feedback-reply-drafts.js', // BRO-7693: the one path for reader replies. Default is a draft emailed to OWNER_EMAIL only; a reader is emailed only for kinds in FEEDBACK_AUTO_REPLY_KINDS (empty)
  'src/app/api/beat-the-critics/send-picks/route.ts',
  // Player-facing transactional email (draft confirmation with roster, scoring-from
  // date and locked picks), same class as beat-the-critics/send-picks above. Not an
  // owner alert, so owner-alert-router.js is the wrong path. Added with the 2026-27
  // Fantasy League relaunch (BRO-4324); the owner is told in the launch report.
  'src/app/api/fantasy/draft/route.ts',
]);

const SCAN_DIRS = ['scripts', '.github/workflows', 'src'];
const SCAN_EXTENSIONS = new Set(['.js', '.mjs', '.ts', '.tsx', '.yml', '.yaml']);
const SKIP_DIR_NAMES = new Set(['node_modules', '.git', '.next', 'dist', 'build']);

function walk(dir, files) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (SKIP_DIR_NAMES.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, files);
    } else if (SCAN_EXTENSIONS.has(path.extname(entry.name))) {
      files.push(full);
    }
  }
}

function main() {
  readWorkflowFilesOrFailClosed(path.join(REPO_ROOT, '.github', 'workflows'), { includeYaml: true });
  const files = [];
  for (const dir of SCAN_DIRS) walk(path.join(REPO_ROOT, dir), files);

  const violations = [];
  for (const absPath of files) {
    const relPath = path.relative(REPO_ROOT, absPath).split(path.sep).join('/');
    if (relPath === 'scripts/lint-resend-calls.js') continue; // this file's own NEEDLE reference
    if (relPath.endsWith('.test.mjs') || relPath.endsWith('.test.js')) continue; // tests stub the network, never call out for real
    let content;
    try {
      content = fs.readFileSync(absPath, 'utf8');
    } catch {
      continue;
    }
    if (content.includes(NEEDLE) && !ALLOWLIST.has(relPath)) {
      violations.push(relPath);
    }
  }

  if (violations.length > 0) {
    console.error(`::error::${violations.length} file(s) call ${NEEDLE} directly outside the alert-router allowlist:`);
    for (const v of violations) console.error(`  - ${v}`);
    console.error(
      '\nRoute owner-facing alerts through scripts/lib/owner-alert-router.js (routeAlert) instead of ' +
      'hitting Resend directly. If this is a genuine new owner-confirmed product email, add it to ' +
      'ALLOWLIST in scripts/lint-resend-calls.js with a one-line justification.'
    );
    process.exit(1);
  }

  console.log(`OK — no direct ${NEEDLE} callers outside the allowlist (${ALLOWLIST.size} grandfathered/kept files).`);
}

main();
