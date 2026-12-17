#!/usr/bin/env node
/**
 * Send the owner ONE "it's fixed" follow-up per feedback bug that was closed
 * as completed (BRO-7693, BRO-9164). The owner sends the reader reply by hand;
 * nothing goes to a reader.
 *
 * BRO-9164 (feedback #1239): the follow-up is a reply in the report's own
 * owner thread ("Fixed and live"), quotes the closing note, and puts the
 * reader reply, written from that note, in the owner's Gmail Drafts
 * (scripts/lib/gmail-draft.js, drafts only, never send). Before, the reply
 * was a separate Resend email and needs-manual-review reports got nothing,
 * which is how #1239 was fixed in silence.
 *
 * Picks GitHub issues labelled bug-diagnosis, closed as completed on or after
 * LAUNCH_CUTOFF by anyone (auto-fix, approved fix, or by hand), without the
 * reply-drafted label. After the draft is emailed the
 * issue gets reply-drafted, which is the only dedupe state (no ledger).
 *
 * Usage: node scripts/draft-fixed-replies.js [--dry-run] [--cutoff=YYYY-MM-DD] [--issue=N]
 * Env:   GH_TOKEN, RESEND_API_KEY, OWNER_EMAIL; core data checked out (reader store)
 *        optional: GMAIL_CLIENT_ID/_SECRET/_REFRESH_TOKEN (draft in Gmail; else a mailto
 *        button), ANTHROPIC_API_KEY (reply explains the fix; else stock wording)
 */
require('./lib/cli-help').exitOnHelp(module);
require('./lib/llm-usage-install'); // LLM spend meter before any client (BRO-5043)
const fs = require('fs');
const path = require('path');
const https = require('https');
const { loadIssueDiagnosis } = require('./lib/feedback-submitter-store.js');
const { readerFromDiagnosis } = require('./lib/owner-fix-email.js');
const { maskEmail } = require('./lib/pii-scan.js');
const { markReplyDrafted, DRAFTED_LABEL } = require('./lib/feedback-reply-drafts.js');
const { sendOwnerThreadEmail, threadSubject } = require('./lib/owner-email-thread.js');
const { createGmailDraft } = require('./lib/gmail-draft.js');
const FF = require('./lib/fixed-followup.js');

const REPO = process.env.GITHUB_REPO || 'thomaspryor/Broadwayscore';
const BASE = 'https://broadwayscorecard.com';
const LAUNCH_CUTOFF = '2026-11-17';

function ghGet(apiPath, token) {
  return new Promise((resolve, reject) => {
    https.get(`https://api.github.com${apiPath}`, {
      timeout: 30000,
      headers: { Authorization: `Bearer ${token}`, 'User-Agent': 'broadwayscorecard-reply-drafts', Accept: 'application/vnd.github+json' },
    }, (res) => {
      let out = '';
      res.on('data', (c) => (out += c));
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) return reject(new Error(`HTTP ${res.statusCode}: ${out.slice(0, 200)}`));
        try { resolve(JSON.parse(out)); } catch (e) { reject(e); }
      });
    }).on('timeout', function onTimeout() { this.destroy(new Error('GitHub request timed out')); }).on('error', reject);
  });
}

/** Issues that still need a draft. Pure, so the test can pin the selection rules. */
const SKIP_LABELS = new Set(['feedback-digest', 'auto-dispatched', 'duplicate', 'wontfix', 'invalid', 'not-a-bug']);
const GRACE_MIN = 30; // auto-fix emails its own draft right after closing; do not race it
// BRO-9164: needs-manual-review reports used to be skipped outright, so a
// report a session fixed by hand (#1239) never got a follow-up. They are now
// included, from this date only, so turning it on does not flood the owner with
// old closes (backfill: --cutoff=YYYY-MM-DD --include-old-reviewed). Owner chose
// 2026-12-11 to backfill the six missed since #1203 (closed 2026-11-24).
const NEEDS_REVIEW_FROM = '2026-11-24';

function selectIssuesNeedingDraft(issues, cutoffIso, now = Date.now(), { includeOldReviewed = false } = {}) {
  const cutoff = Date.parse(cutoffIso);
  const reviewedFrom = includeOldReviewed ? cutoff : Math.max(cutoff, Date.parse(`${NEEDS_REVIEW_FROM}T00:00:00Z`));
  const has = (i, name) => (i.labels || []).some((l) => (l.name || l) === name);
  return (issues || []).filter((i) =>
    i && !i.pull_request
    && i.state === 'closed'
    && i.state_reason === 'completed'
    && i.closed_at && Date.parse(i.closed_at) >= cutoff
    && now - Date.parse(i.closed_at) >= GRACE_MIN * 60000
    && (i.labels || []).some((l) => (l.name || l) === 'bug-diagnosis')
    // Whoever closed it (auto-fix, approved fix, or a session by hand), a bug
    // the reader reported and we fixed deserves a draft. Content requests and
    // duplicates are not "pushed a fix" stories: content requests have their
    // own reviews-added draft (verify-feedback-requests-live.js).
    && !(i.labels || []).some((l) => SKIP_LABELS.has(l.name || l))
    && !(i.labels || []).some((l) => (l.name || l) === DRAFTED_LABEL)
    // person-hold-ok: only reads the label; reader reply drafts are an email to real people Tom sends himself
    && (!has(i, 'needs-manual-review') || Date.parse(i.closed_at) >= reviewedFrom));
}

/** Live page link only when the reader's show matches exactly one catalog entry. */
function showLinkFor(showTitle, shows) {
  if (!showTitle) return null;
  const t = String(showTitle).trim().toLowerCase();
  const hits = (shows || []).filter((s) => s && [s.title, s.id, s.slug].some((v) => v && String(v).toLowerCase() === t));
  return hits.length === 1 ? `${BASE}/show/${hits[0].slug || hits[0].id}` : null;
}

function unlabel(n, token) {
  return new Promise((resolve) => {
    const req = https.request(`https://api.github.com/repos/${REPO}/issues/${n}/labels/${DRAFTED_LABEL}`, {
      method: 'DELETE', timeout: 30000,
      headers: { Authorization: `Bearer ${token}`, 'User-Agent': 'broadwayscorecard-reply-drafts', Accept: 'application/vnd.github+json' },
    }, (r) => { r.resume(); r.on('end', () => resolve(r.statusCode < 300)); });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
    req.end();
  });
}

function ghComments(n, token) {
  return ghGet(`/repos/${REPO}/issues/${n}/comments?per_page=100`, token);
}

/** true live, false not yet, null could not tell (no commit, or check unsure). */
function checkLive(sha) {
  if (!sha) return null;
  const { spawnSync } = require('child_process');
  const r = spawnSync(process.execPath, [path.join(__dirname, 'check-prod-deploy.js'), sha], { encoding: 'utf8', timeout: 180000 });
  if (r.status === 0) return true;
  if (r.status === 1) return false;
  return null;
}

function makeComplete() {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  const Anthropic = require('@anthropic-ai/sdk');
  const { CLAUDE_SONNET } = require('./lib/models');
  const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  return async (prompt) => {
    const msg = await client.messages.create({ model: CLAUDE_SONNET, max_tokens: 400, messages: [{ role: 'user', content: prompt }] });
    return (msg.content || []).map((b) => b.text || '').join('').trim();
  };
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const includeOldReviewed = args.includes('--include-old-reviewed');
  const cutoffArg = (args.find((a) => a.startsWith('--cutoff=')) || '').slice(9);
  const onlyIssue = parseInt((args.find((a) => a.startsWith('--issue=')) || '').slice(8), 10) || null;
  const cutoff = cutoffArg || LAUNCH_CUTOFF;
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (!token) { console.log('No GH_TOKEN, nothing to do'); return; }
  if (!dryRun && !process.env.RESEND_API_KEY) { console.log('No RESEND_API_KEY, nothing to do'); return; }
  if (!dryRun && !process.env.OWNER_EMAIL) { console.log('No OWNER_EMAIL, nothing to do'); return; }

  let shows = [];
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(__dirname, '../data/shows.json'), 'utf8'));
    shows = raw.shows || raw;
  } catch { /* no catalog: drafts go without a link */ }

  const issues = await ghGet(`/repos/${REPO}/issues?labels=bug-diagnosis&state=closed&since=${cutoff}T00:00:00Z&per_page=100&sort=updated`, token);
  const todo = selectIssuesNeedingDraft(issues, `${cutoff}T00:00:00Z`, Date.now(), { includeOldReviewed })
    .filter((i) => !onlyIssue || i.number === onlyIssue);
  console.log(`${todo.length} closed-as-completed bug(s) since ${cutoff} need a follow-up`);
  const complete = makeComplete();

  let drafted = 0;
  for (const issue of todo) {
    try {
      const diag = loadIssueDiagnosis(issue.body || '');
      const reader = diag ? readerFromDiagnosis(diag) : { name: null, email: null, show: null, message: null };
      const fixNote = FF.fixNoteFromComments(await ghComments(issue.number, token), issue.closed_at);
      const sha = FF.landedShaFromNote(fixNote);
      const live = checkLive(sha);
      if (!FF.shouldSendNow({ live, sha, closedAt: issue.closed_at })) {
        console.log(`  #${issue.number}: fix ${sha} not live yet, will retry next run`);
        continue;
      }
      const url = live === false ? null : showLinkFor(reader.show, shows);
      const reply = await FF.buildReaderReply({ reader, fixNote, url, complete, reportedAt: issue.created_at, fixedAt: issue.closed_at });
      // Claim first: the label is the only dedupe state, so a label that
      // cannot be set must stop this run from emailing (else every cycle repeats).
      if (!dryRun && !(await markReplyDrafted(issue.number, { token, repo: REPO }))) {
        console.log(`  WARN: #${issue.number} could not be labelled ${DRAFTED_LABEL}; skipping so it is not sent twice`);
        continue;
      }
      let draft = { ok: false, reason: 'no-reader-email' };
      if (reader.email) {
        draft = dryRun ? { ok: false, reason: 'dry-run' } : await createGmailDraft({ to: reader.email, subject: reply.subject, text: reply.text, repliedSinceIso: issue.created_at, threadWithSubmission: true });
      }
      const mail = FF.buildFixedFollowupEmail({ issueNumber: issue.number, reader, fixNote, live, sha, reply, draft });
      const subject = threadSubject({ show: reader.show, issueNumber: issue.number });
      if (dryRun) {
        console.log(`[dry-run] #${issue.number}: ${mail.status}; live=${live}; sha=${sha || '-'}; reader=${reader.email ? maskEmail(reader.email) : 'none'}; explained=${reply.explained}\nSubject: ${subject}\n${reply.text}\n`);
        continue;
      }
      let res;
      try {
        res = await sendOwnerThreadEmail({ issueNumber: issue.number, subject, html: mail.html, text: mail.text });
      } catch (err) { res = { sent: false, reason: err.message }; }
      if (!res.sent) {
        // Release the claim so the next run retries. The Gmail draft is found, not duplicated.
        await unlabel(issue.number, token);
        console.log(`  #${issue.number}: no email (${res.reason}); will retry next run`);
        continue;
      }
      drafted++;
      console.log(`  #${issue.number}: ${mail.status} email sent; gmail draft ${draft.ok ? (draft.existing ? 'already there' : 'created') : draft.alreadyReplied ? 'skipped (owner already replied)' : `not created (${draft.reason})`}${reader.email ? ` for ${maskEmail(reader.email)}` : ''}`);
    } catch (err) {
      console.log(`  #${issue.number}: follow-up failed (${err.message}); will retry next run`);
    }
  }
  console.log(`Sent ${drafted} follow-up(s)`);
}

module.exports = { GRACE_MIN, SKIP_LABELS, NEEDS_REVIEW_FROM, selectIssuesNeedingDraft, showLinkFor, LAUNCH_CUTOFF };
if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
