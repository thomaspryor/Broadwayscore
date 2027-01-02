#!/usr/bin/env node
/**
 * Send the owner the ONE email a reader report gets, when it closes (BRO-7693,
 * BRO-9164, BRO-10023): what the reader wrote, what happened, and a reply to
 * the reader waiting in his Gmail Drafts (scripts/lib/gmail-draft.js, drafts
 * only, never send). The owner sends the reply by hand.
 *
 * No other script or workflow step emails him about a report. Every reader
 * report closed since FF.ALL_CLOSES_FROM counts: bug or content request, fixed,
 * already on the site or closed without a change, whoever closed it. (#1254, a
 * content request closed as "not planned", got nothing.) Earlier closes keep
 * the older, narrower rule.
 *
 * A report closed without the wider check (scripts/lib/wider-check.js) is
 * reopened once instead of emailed.
 *
 * After the email the issue gets reply-drafted, the only dedupe state.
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
const { loadIssueDiagnosis, loadStore, lookupSubmitter } = require('./lib/feedback-submitter-store.js');
const { readerFromDiagnosis } = require('./lib/owner-fix-email.js');
const { maskEmail } = require('./lib/pii-scan.js');
const { markReplyDrafted, DRAFTED_LABEL } = require('./lib/feedback-reply-drafts.js');
const { buildNeedsReviewDiagnosis, isContentAdditionBody, isReaderAskBody } = require('./lib/feedback-proposal.js');
const { sendOwnerThreadEmail } = require('./lib/owner-email-thread.js');
const { createGmailDraft } = require('./lib/gmail-draft.js');
const FF = require('./lib/fixed-followup.js');
const { groupByReader } = require('./lib/feedback-reader-groups.js');
const WC = require('./lib/wider-check.js');
const { CARDED_LABEL } = require('./lib/parked-feedback.js');
const { holdsEmail, settledUnchanged } = require('./lib/reader-outcome-check.js');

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
      res.on('error', reject);
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) return reject(new Error(`HTTP ${res.statusCode}: ${out.slice(0, 200)}`));
        try { resolve(JSON.parse(out)); } catch (e) { reject(e); }
      });
    }).on('timeout', function onTimeout() { this.destroy(new Error('GitHub request timed out')); }).on('error', reject);
  });
}

/** Issues that still need a draft. Pure, so the test can pin the selection rules. */
const SKIP_LABELS = new Set(['feedback-digest', 'auto-dispatched', 'duplicate', 'wontfix', 'invalid', 'not-a-bug']);
const GRACE_MIN = 10; // let the closer finish writing its note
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
  const drafted = (i) => has(i, DRAFTED_LABEL);
  return (issues || []).filter((i) => (FF.isCoveredClose(i)
    ? Date.parse(i.closed_at) >= cutoff && now - Date.parse(i.closed_at) >= GRACE_MIN * 60000 && !drafted(i)
    : i && !i.pull_request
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
    && (!has(i, 'needs-manual-review') || Date.parse(i.closed_at) >= reviewedFrom)));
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
    }, (r) => { r.resume(); r.on('error', () => resolve(false)); r.on('end', () => resolve(r.statusCode < 300)); });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
    req.end();
  });
}

function ghSend(method, apiPath, body, token) {
  return fetch(`https://api.github.com/repos/${REPO}${apiPath}`, {
    method, signal: AbortSignal.timeout(30000), body: body ? JSON.stringify(body) : undefined,
    headers: { Authorization: `Bearer ${token}`, 'User-Agent': 'broadwayscorecard-reply-drafts', Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
  }).then((r) => { if (!r.ok) throw new Error(`GitHub ${method} ${apiPath}: ${r.status}`); });
}

/**
 * Send a report back for the check it was closed without. State and labels go
 * in ONE request: the label is what limits this to one round, so it must never
 * be set on a report that stayed closed. needs-review without `carded` makes
 * card-parked-feedback.js file a card for it on its next run.
 */
async function reopenForWiderCheck(issue, token, send = ghSend) {
  const labels = [...new Set([...(issue.labels || []).map((l) => l.name || l).filter((l) => l !== CARDED_LABEL), WC.NEEDED_LABEL, 'needs-review'])];
  await send('PATCH', `/issues/${issue.number}`, { state: 'open', labels }, token);
  // The card carries the same instructions, so a lost comment costs nothing.
  await send('POST', `/issues/${issue.number}/comments`, { body: WC.REOPEN_COMMENT }, token).catch((e) => console.log(`  #${issue.number}: reopened, comment failed (${e.message})`));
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

/**
 * The first commit on main after the close. Once that is live, a build made
 * after the fix is live, which is what "live" means for a data fix that has no
 * commit of its own in this repo.
 */
async function firstMainCommitAfter(iso, token, get = ghGet) {
  // GitHub lists newest first. Main gets hundreds of commits a day, so the last row of one page is a commit made
  // hours later, and a fix that was live for hours kept reading as "not live yet" (BRO-10427's reader, 2027-01-02).
  const oldest = async (until) => {
    let last = null;
    for (let page = 1; page <= 20; page++) {
      const list = await get(`/repos/${REPO}/commits?sha=main&since=${encodeURIComponent(iso)}${until ? `&until=${encodeURIComponent(until)}` : ''}&per_page=100&page=${page}`, token);
      if (!Array.isArray(list) || !list.length) return last;
      last = list[list.length - 1].sha;
      if (list.length < 100) return last;
    }
    return last;
  };
  return (await oldest(new Date(Date.parse(iso) + 2 * 3600000).toISOString())) || oldest(null);
}

/** Reader reports in a state under either label, newest updates first, each once. */
async function fetchReports(state, sinceIso, token) {
  const byNumber = new Map();
  for (const label of FF.READER_LABELS) {
    for (let page = 1; page <= 10; page++) {
      const batch = await ghGet(`/repos/${REPO}/issues?labels=${label}&state=${state}&since=${sinceIso}&per_page=100&page=${page}&sort=updated`, token);
      for (const i of batch) byNumber.set(i.number, i);
      if (batch.length < 100) break;
    }
  }
  return [...byNumber.values()];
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

  let outcomes = null;
  try { outcomes = JSON.parse(fs.readFileSync(path.join(__dirname, '../data/audit/reader-outcomes.json'), 'utf8')); } catch { /* the check has not run: nothing to wait for */ }
  const store = loadStore();
  const issues = await fetchReports('closed', `${cutoff}T00:00:00Z`, token);
  const todo = selectIssuesNeedingDraft(issues, `${cutoff}T00:00:00Z`, Date.now(), { includeOldReviewed })
    .filter((i) => !onlyIssue || i.number === onlyIssue);
  console.log(`${todo.length} closed report(s) since ${cutoff} need a follow-up`);
  const complete = makeComplete();

  const readerOf = (issue) => {
    const diag = loadIssueDiagnosis(issue.body || '') || buildNeedsReviewDiagnosis(issue.body || '', store);
    return diag ? readerFromDiagnosis(diag) : { name: null, email: null, show: null, message: null };
  };
  // Every unanswered report, so one reader's reports are answered in one reply (feedback-reader-groups.js).
  const reports = [];
  const pending = (issue, reader) => reports.push({ number: issue.number, email: reader.email, sentAt: issue.created_at, ready: false });
  for (const issue of todo) {
    try {
      const reader = readerOf(issue);
      const comments = await ghComments(issue.number, token);
      const fixNote = FF.outcomeNote(WC.withoutWiderCheckLines(comments), issue.closed_at);
      const ended = FF.outcomeKind(issue, fixNote);
      const kind = ended === 'fixed' && settledUnchanged(outcomes, issue) ? 'unchanged' : ended;
      const wider = WC.widerCheckFrom(comments, issue.closed_at);
      if (FF.isCoveredClose(issue) && WC.shouldReopen(issue, kind, fixNote, wider)) {
        console.log(`  #${issue.number}: closed without a wider check; ${dryRun ? 'would reopen' : 'reopening'}`);
        if (!dryRun) await reopenForWiderCheck(issue, token);
        continue;
      }
      if (holdsEmail(outcomes, issue)) {
        console.log(`  #${issue.number}: waiting for the check against the live site`);
        pending(issue, reader);
        continue;
      }
      const sha = kind === 'fixed' ? FF.landedShaFromNote(fixNote) : null;
      let live = null;
      if (kind === 'fixed') {
        if (/^Now live on the site:/.test(fixNote || '')) live = true;
        else if (sha) live = checkLive(sha);
        else {
          const next = await firstMainCommitAfter(issue.closed_at, token);
          live = next ? checkLive(next) : false;
        }
      }
      if (!FF.shouldSendNow({ live, sha, closedAt: issue.closed_at })) {
        console.log(`  #${issue.number}: fix not live yet, will retry next run`);
        pending(issue, reader);
        continue;
      }
      const url = live === false || kind === 'unchanged' ? null : showLinkFor(reader.show, shows);
      reports.push({ number: issue.number, email: reader.email, sentAt: issue.created_at, closedAt: issue.closed_at, ready: true, contentRequest: isContentAdditionBody(issue.body) || isReaderAskBody(issue.body), issue, reader, comments, fixNote, kind, wider, sha, live, url });
    } catch (err) {
      console.log(`  #${issue.number}: follow-up failed (${err.message}); will retry next run`);
      pending(issue, readerOf(issue));
    }
  }
  // Closed minutes ago, or outside --issue: also this reader's, and not answered yet.
  const inTodo = new Set(todo.map((i) => i.number));
  for (const issue of issues) {
    if (!inTodo.has(issue.number) && Date.now() - Date.parse(issue.closed_at) < GRACE_MIN * 60000 && FF.isCoveredClose(issue)) pending(issue, readerOf(issue));
  }
  if (reports.some((r) => r.ready && r.email)) {
    const open = await fetchReports('open', new Date(Date.now() - 30 * 86400000).toISOString(), token).catch((e) => { console.log(`  open reports unreadable (${e.message}); not waiting for any`); return []; });
    for (const issue of open) if (!issue.pull_request && !FF.BATCH_TITLE_RE.test(String(issue.title || ''))) pending(issue, readerOf(issue));
  }
  const { send, wait } = groupByReader(reports);
  for (const w of wait) console.log(`  #${w.report.number}: waiting up to 48h for the same reader's ${w.waitingFor.map((n) => `#${n}`).join(', ')}, to answer them together`);

  let drafted = 0;
  for (const group of send) {
    const { issue, reader, fixNote } = group[0];
    const { kind, live, sha } = FF.groupOutcome(group);
    const names = group.map((g) => `#${g.number}`).join(', ');
    try {
      // One reader's reply to one or more of these reports, and its draft.
      const answer = async (r, parts) => {
        const oldest = parts[0];
        const reply = parts.length > 1
          ? await FF.buildCombinedReply({ reports: parts, complete, reportedAt: oldest.sentAt })
          : await FF.buildReaderReply({ reader: parts[0].reader, fixNote: oldest.fixNote, url: oldest.url, complete, kind: oldest.kind, contentRequest: oldest.contentRequest, reportedAt: oldest.sentAt, fixedAt: oldest.closedAt });
        const draft = !r.email ? { ok: false, reason: 'no-reader-email' }
          : dryRun ? { ok: false, reason: 'dry-run' }
          : await createGmailDraft({ to: r.email, subject: reply.subject, text: reply.text, addition: reply.addition, reports: parts.map((p) => p.number), repliedSinceIso: parts[parts.length - 1].sentAt, threadWithSubmission: true });
        return { reply, draft };
      };
      const { reply, draft } = await answer(reader, group);
      // Other readers whose report was folded into one of these get one reply each too.
      const others = [];
      for (const g of group) {
        for (const id of FF.duplicateReporterIds(g.comments)) {
          const e = lookupSubmitter(store, id);
          const email = e && e.email && e.email.trim().toLowerCase();
          if (!email || email === String(reader.email || '').trim().toLowerCase()) continue;
          let other = others.find((x) => x.email.trim().toLowerCase() === email);
          if (!other) others.push(other = { name: e.name, email: e.email, parts: [] });
          if (!other.parts.some((p) => p.number === g.number)) other.parts.push({ ...g, reader: { name: e.name, email: e.email, show: e.show || g.reader.show, message: e.message } });
        }
      }
      for (const other of others) {
        const a = await answer(other, other.parts);
        other.draft = a.draft;
        other.text = a.reply.text;
      }
      const widerOf = (g) => (WC.needsWiderCheck(g.issue, g.kind, g.fixNote) ? g.wider : null);
      const also = group.slice(1).map((g) => ({ issueNumber: g.number, reader: g.reader, fixNote: g.fixNote, wider: widerOf(g) }));
      const mail = FF.buildFixedFollowupEmail({ issueNumber: issue.number, reader, fixNote, live, sha, reply, draft, kind, others, also, wider: widerOf(group[0]) });
      const subject = `${mail.status}: ${reader.show || 'reader report'}${also.length ? ` and ${also.length} more from the same reader` : ''} (reader report ${names})`;
      if (dryRun) {
        console.log(`[dry-run] ${names}: ${mail.status}; live=${live}; sha=${sha || '-'}; reader=${reader.email ? maskEmail(reader.email) : 'none'}; explained=${reply.explained}\nSubject: ${subject}\n${reply.text}\n`);
        continue;
      }
      // Claim right before the send, after everything that can throw: the label
      // is the only dedupe state, so a label that cannot be set must stop this
      // run from emailing (else every cycle repeats), and a crash while drafting
      // must not leave a report marked as emailed. Gmail drafts are found again,
      // not duplicated, on a retry.
      const claimed = [];
      for (const g of group) if (await markReplyDrafted(g.number, { token, repo: REPO })) claimed.push(g.number);
      if (claimed.length < group.length) {
        for (const n of claimed) await unlabel(n, token);
        console.log(`  WARN: ${names} could not all be labelled ${DRAFTED_LABEL}; skipping so nothing is sent twice`);
        continue;
      }
      let res;
      try {
        res = await sendOwnerThreadEmail({ issueNumber: issue.number, subject, html: mail.html, text: mail.text });
      } catch (err) { res = { sent: false, reason: err.message }; }
      if (!res.sent) {
        // Release the claim so the next run retries. The Gmail draft is found, not duplicated.
        for (const n of claimed) await unlabel(n, token);
        console.log(`  ${names}: no email (${res.reason}); will retry next run`);
        continue;
      }
      drafted++;
      console.log(`  ${names}: ${mail.status} email sent; gmail draft ${draft.otherDraft ? 'skipped (an unsent draft to this reader exists)' : draft.added ? 'added to the one already waiting' : draft.ok ? (draft.existing ? 'already there' : 'created') : draft.alreadyReplied ? 'skipped (owner already replied)' : `not created (${draft.reason})`}${reader.email ? ` for ${maskEmail(reader.email)}` : ''}`);
    } catch (err) {
      console.log(`  ${names}: follow-up failed (${err.message}); will retry next run`);
    }
  }
  console.log(`Sent ${drafted} follow-up(s)`);
}

module.exports = { firstMainCommitAfter, reopenForWiderCheck, GRACE_MIN, SKIP_LABELS, NEEDS_REVIEW_FROM, selectIssuesNeedingDraft, showLinkFor, LAUNCH_CUTOFF };
if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
