#!/usr/bin/env node
// shared-art-guard-ok: writes ledgers and reports only (BRO-7390 coverage test)

/**
 * Fetches feedback submissions from Formspree, categorizes them using AI,
 * sends thank-you emails for non-bug feedback, and creates summaries.
 *
 * Runs daily. Uses dedup tracking to avoid re-processing submissions.
 */

import './lib/llm-usage-install.js'; // LLM spend meter: keep it the first import (BRO-5043)
import { Anthropic } from '@anthropic-ai/sdk';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import { diagnoseBug } from './diagnose-feedback-bug.js';

const require = createRequire(import.meta.url);
const { sendReplyOrDraft, makeResendTransport } = require('./lib/feedback-reply-drafts.js');
const { CLAUDE_SONNET } = require('./lib/models');
const { loadPendingDiagnoses, mergePendingDiagnoses } = require('./lib/pending-diagnoses.js');
const { buildCategorizationPrompt, parseCategorizedResponse } = require('./lib/feedback-categorize.js');
const { planContentRequestActions } = require('./lib/content-request-routing.js');
const { countRecentEntries, capFeedbackDispatches } = require('./lib/feedback-run-report.js');
const { buildEntry: buildLedgerEntry, mergeEntries: mergeLedgerEntries } = require('./lib/feedback-request-ledger.js');
const { listShowIdsWithImages } = require('./lib/show-images.js');
const { mergeCorrectionSubmissions } = require('./lib/feedback-digest-correction-merge.js');
const { shouldSendThankYouNow } = require('./lib/feedback-thank-you-gate.js');
const { settleItems, workPath, roomToday, takeForRun } = require('./lib/feedback-needs-work.js');
const { maskEmail, redactEmails } = require('./lib/pii-scan.js');
const submitterStore = require('./lib/feedback-submitter-store.js');
const { fetchEmailedFeedback, givenNamesFrom } = require('./lib/feedback-email-intake.js');
const { settleSpamFlagged } = require('./lib/feedback-spam-rescue.js');
const { settleAmbiguousRequest } = require('./lib/feedback-ambiguity-pick.js');

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const TRACKING_FILE = path.join(__dirname, '../data/audit/processed-feedback.json');
// Diagnoses awaiting GitHub-issue creation. Committed (not ephemeral) because a
// run can be cancelled between diagnosing and issue creation — the submission is
// already marked processed by then, so an uncommitted diagnosis is silently lost
// (Erik Andersen's homepage-filter bug, run 28876301784, 2026-07-07). The
// workflow drains this file after creating issues.
const PENDING_DIAGNOSES_FILE = path.join(__dirname, '../data/audit/pending-bug-diagnoses.json');
// One run's per-submission outcomes, for the owner email. Ephemeral (gitignored):
// it describes a single run, and committing it would put submitter names,
// emails and message text into a public repo.
const RUN_REPORT_FILE = path.join(__dirname, '../data/audit/feedback-run-report.json');
// Open user requests, tracked until they are visible on the live site.
// Committed: it must outlive the run that created it. Carries no submitter
// name/email — only what is needed to verify and describe the ask.
const REQUEST_LEDGER_FILE = path.join(__dirname, '../data/audit/feedback-request-ledger.json');
const MAX_SUBMISSIONS_PER_RUN = 20; // Spam cap
const MAX_DIAGNOSES = 5;

// Initialize Anthropic client
const anthropic = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY,
});

/**
 * Resolve a stable dedup identifier for a Formspree submission.
 *
 * SINGLE SOURCE OF TRUTH — both the de-dup filter and the tracking-save loop
 * MUST use this. They previously diverged: the filter read `_id||id||createdAt`
 * while the save read `_id||id||createdAt||_date`. The Formspree submissions API
 * returns NEITHER `_id`/`id`/`createdAt` — the identifier field is `_date`
 * (an ISO timestamp). So the filter computed `undefined` and never matched,
 * re-sending the thank-you email every run (Louise Penn got 15+ identical
 * "Re: your feedback" emails over ~17h, 2026-06-10/11). Keeping the fallbacks
 * for `_id`/`id`/`createdAt` is harmless future-proofing if the API changes.
 */
/** Catalog ids with a missing-show ask's title and market, as the verifier matches them (BRO-9550). */
function sameTitleIds(action, shows) {
  const { resolveShowMatches } = require('./lib/resolve-show.js');
  const title = action.showTitle || action.title;
  if (!title || !Array.isArray(shows)) return [];
  return resolveShowMatches(title, shows).filter((s) => s && (!action.market || s.category === action.market)).map((s) => s.id);
}

function submissionId(sub) {
  return sub._id || sub.id || sub.createdAt || sub._date;
}

/**
 * Load dedup tracking data
 */
function loadTracking() {
  try {
    return JSON.parse(fs.readFileSync(TRACKING_FILE, 'utf8'));
  } catch {
    return { processedIds: [], lastChecked: null };
  }
}

/**
 * Save dedup tracking data. The cap must outlast the 7-day fetch window even in a
 * flood, or an evicted message is processed twice.
 */
function saveTracking(data) {
  data.lastChecked = new Date().toISOString();
  if (data.processedIds.length > 5000) {
    data.processedIds = data.processedIds.slice(-5000);
  }
  fs.mkdirSync(path.dirname(TRACKING_FILE), { recursive: true });
  fs.writeFileSync(TRACKING_FILE, JSON.stringify(data, null, 2) + '\n');
}

/**
 * Fetch submissions from Formspree (last 7 days, so an outage or a held flood
 * loses nothing; processedIds stops repeats).
 * Pulls both the main inbox and the Formshield spam folder — Formshield
 * false-flags legit submissions (partnership pitches, URLs, phone numbers),
 * and if we only read the inbox, real messages are silently lost.
 * Spam-flagged rows are tagged with `_isSpam: true` for downstream handling.
 */
async function fetchFormspreeSubmissions() {
  const token = process.env.FORMSPREE_TOKEN;

  if (!token) {
    console.log('FORMSPREE_TOKEN not set. Skipping fetch.');
    return [];
  }

  const since = new Date();
  since.setDate(since.getDate() - 7);
  const sinceParam = since.toISOString();

  async function fetchBucket(isSpam) {
    const qs = `since=${sinceParam}${isSpam ? '&spam=true' : ''}`;
    try {
      const response = await fetch(
        `https://formspree.io/api/0/forms/mojdjwqo/submissions?${qs}`,
        {
          signal: AbortSignal.timeout(60000),
          headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json'
          }
        }
      );

      if (!response.ok) {
        console.error(`Formspree ${isSpam ? 'spam' : 'inbox'} API error: ${response.status} ${response.statusText}`);
        return [];
      }

      const data = await response.json();
      return (data.submissions || []).map(s => ({ ...s, _isSpam: isSpam }));
    } catch (error) {
      console.error(`Error fetching Formspree ${isSpam ? 'spam' : 'inbox'}:`, error.message);
      return [];
    }
  }

  const [inbox, spam] = await Promise.all([fetchBucket(false), fetchBucket(true)]);
  if (spam.length > 0) {
    console.log(`Pulled ${spam.length} spam-flagged submission(s) from Formshield; a model decides which are real (BRO-9550).`);
  }
  return [...inbox, ...spam];
}

/**
 * Filter out already-processed and spam submissions
 */
function filterSubmissions(submissions, tracking) {
  const processedSet = new Set(tracking.processedIds);

  return submissions.filter(sub => {
    const id = submissionId(sub);

    // Already processed
    if (processedSet.has(id)) return false;

    // Honeypot triggered (spam)
    if (sub._gotcha) {
      console.log(`  Skipping spam (honeypot): ${id}`);
      return false;
    }

    // No message = not useful
    if (!sub.message || sub.message.trim().length === 0) {
      console.log(`  Skipping empty message: ${id}`);
      return false;
    }

    return true;
  });
}

/**
 * Categorize feedback using Claude API
 */
async function categorizeFeedback(submissions) {
  if (submissions.length === 0) return [];

  const prompt = buildCategorizationPrompt(submissions);

  console.log('Categorizing feedback with Claude API...\n');

  const message = await anthropic.messages.create({
    model: CLAUDE_SONNET,
    max_tokens: 4000,
    messages: [{ role: 'user', content: prompt }]
  });

  // One item per submission, each saying whether it starts work (BRO-10023).
  return settleItems(parseCategorizedResponse(message.content[0].text), submissions);
}

/**
 * Reply to a reader's feedback. BRO-7693: nothing goes to the reader unless the
 * kind is listed in FEEDBACK_AUTO_REPLY_KINDS (default empty). Otherwise the
 * reply is built as a draft and emailed to OWNER_EMAIL to send by hand.
 * `kind` is the routing kind (e.g. 'missing-reviews'), known only after
 * content routing, so callers flush this after the routing loop.
 */
async function sendThankYouEmail(email, name, category, showName, { kind, message, submittedAt = null } = {}) {
  const resendKey = process.env.RESEND_API_KEY;
  if (!resendKey || !email) return false;

  // Only messages with nothing to do get a reply now; the rest hear back when
  // the work closes, so a receipt never promises any.
  const emailType = category === 'Praise' ? 'praise' : 'acknowledged';

  try {
    const res = await sendReplyOrDraft({
      kind,
      type: emailType,
      reader: { name, email, show: showName },
      originalMessage: message,
      transport: makeResendTransport(resendKey),
      // BRO-9302: also a Gmail draft in the reader's Formspree thread.
      gmailDraft: require('./lib/gmail-draft.js').createGmailDraft,
      submittedAt,
    });
    if (res.sent) {
      console.log(`  ${res.mode === 'auto' ? 'Sent' : 'Drafted to owner:'} ${emailType} reply for ${maskEmail(email)}`);
    } else {
      console.log(`  No ${emailType} reply for ${maskEmail(email)} (${res.reason})`);
    }
    return res.sent;
  } catch (err) {
    console.error(`  Failed to send email for ${maskEmail(email)}: ${err.message}`);
    return false;
  }
}

/**
 * Generate markdown summary
 */
function generateSummary(submissions, categorized, bugDiagnoses = []) {
  // BRO-9550: spam-flagged items are settled by a model before this, never listed for a person.
  if (submissions.length === 0) return '';

  const summary = [];

  summary.push('# Feedback Digest');
  summary.push('');
  summary.push(`**Period**: ${new Date().toLocaleDateString()}`);
  summary.push(`**Inbox Submissions**: ${submissions.length}`);
  summary.push('');
  summary.push('---');
  summary.push('');

  if (submissions.length === 0) {
    summary.push('*No new inbox submissions this period.*');
    return redactEmails(summary.join('\n'));
  }

  // Group by category
  const byCategory = {
    'Bug': [], 'Feature Request': [], 'Content Error': [],
    'Praise': [], 'Other': []
  };

  categorized.forEach((cat) => {
    const submission = submissions[cat.submissionNumber - 1];
    if (!byCategory[cat.category]) byCategory[cat.category] = [];
    byCategory[cat.category].push({ ...cat, submission });
  });

  // High priority items first
  const highPriority = categorized.filter(c => c.priority === 'High');
  if (highPriority.length > 0) {
    summary.push('## High Priority Items');
    summary.push('');
    highPriority.forEach((item) => {
      const sub = submissions[item.submissionNumber - 1];
      summary.push(`### ${item.category}: ${submitterStore.scrubPublicText(item.summary, sub)}`);
      summary.push('');
      summary.push(`**Submission id**: ${submissionId(sub) || 'unknown'}`);
      if (sub.show) summary.push(`**Show**: ${sub.show}`);
      summary.push('');
      summary.push(`**Recommended Action**: ${submitterStore.scrubPublicText(item.recommendedAction, sub)}`);
      summary.push('');
      summary.push('---');
      summary.push('');
    });
  }

  // All items by category
  summary.push('## All Submissions by Category');
  summary.push('');

  Object.entries(byCategory).forEach(([category, items]) => {
    if (items.length === 0) return;

    summary.push(`### ${category} (${items.length})`);
    summary.push('');

    items.forEach((item) => {
      const sub = item.submission;
      summary.push(`**${item.priority} Priority**: ${submitterStore.scrubPublicText(item.summary, sub)}`);
      summary.push('');
      summary.push(`- **Submission id**: ${submissionId(sub) || 'unknown'}`);
      if (sub.show) summary.push(`- **Show**: ${sub.show}`);
      summary.push(`- **Action**: ${submitterStore.scrubPublicText(item.recommendedAction, sub)}`);

      const diag = bugDiagnoses.find(d => d.item.submissionNumber === item.submissionNumber && d.diagnosis);
      if (diag) {
        summary.push(`- **Diagnosis**: ${submitterStore.scrubPublicText(diag.diagnosis.summary, sub)} (${diag.diagnosis.confidence} confidence) — see separate bug-diagnosis issue`);
      }

      summary.push('');
    });

    summary.push('');
  });

  summary.push('---');
  summary.push('');
  summary.push('*Categorized by automated system*');

  // LLM-written summaries can quote an address; this text is public.
  return redactEmails(summary.join('\n'));
}

/** First names from our show credits, to tell a signature from a show title. null when core data is missing: only "Thanks, <name>" counts then. */
function loadGivenNames() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(__dirname, '../data/shows.json'), 'utf8'));
    return givenNamesFrom(raw.shows || raw);
  } catch { return null; }
}

/**
 * Main execution
 */
async function main() {
  console.log('Fetching feedback submissions...\n');

  try {
    // Load dedup tracking
    const tracking = loadTracking();

    const formSubmissions = await fetchFormspreeSubmissions();
    console.log(`Fetched ${formSubmissions.length} submissions from Formspree\n`);
    // BRO-10282: readers also write to us by email; those used to reach nobody but the owner.
    const emailed = await fetchEmailedFeedback({
      knownReaders: Object.values(submitterStore.loadStore().entries).map((e) => e && e.email),
      processedIds: tracking.processedIds,
      givenNames: loadGivenNames(),
    });
    for (const line of emailed.log) console.log(line);
    const allSubmissions = [...formSubmissions, ...emailed.submissions];

    // Filter out already-processed and spam
    const newFiltered = filterSubmissions(allSubmissions, tracking);

    // Spam-flagged items (Formshield) are settled by a model (BRO-9550): a confident "real" joins the
    // normal pipeline below, the rest are spam and marked processed, and an unanswered one waits for the
    // next run. None goes to a person (they used to fill a digest issue asking for a hand rescue).
    // With no room left today they wait unread, or every held run would pay to judge them again.
    const room = roomToday(submitterStore.loadStore());
    const spamSettled = await settleSpamFlagged(room > 0 ? newFiltered.filter(s => s._isSpam) : [], async (prompt) => {
      const reply = await anthropic.messages.create({ model: CLAUDE_SONNET, max_tokens: 200, messages: [{ role: 'user', content: prompt }] });
      return reply.content && reply.content[0] ? reply.content[0].text : '';
    });
    for (const line of spamSettled.log) console.log(`  spam-flagged ${line}`);
    const spamFlagged = spamSettled.spam;
    // Same-run corrections/follow-ups (same submitter, same show, within
    // 5 min of each other) are merged into one submission BEFORE
    // categorization — every downstream issue body embeds exactly one
    // submission.message, so an unmerged correction is silently discarded
    // (card #1427, GH #567: a "wrong outlet" correction sent 3 min after the
    // original never reached any issue). The same-submitter requirement
    // keeps two DIFFERENT users' reports about a popular show from being
    // wrongly collapsed. See scripts/lib/feedback-digest-correction-merge.js.
    const newSubmissions = mergeCorrectionSubmissions([...newFiltered.filter(s => !s._isSpam), ...spamSettled.rescued]);
    const rescuedIds = new Set(spamSettled.rescued.map(submissionId));
    console.log(`${newSubmissions.length} new inbox submission(s) (${spamSettled.rescued.length} rescued from the spam filter), ${spamFlagged.length} spam, ${spamSettled.unsettled.length} spam-flagged left for the next run\n`);

    // Output for workflow to know if there are submissions (either kind)
    if (process.env.GITHUB_OUTPUT) {
      const has = (newSubmissions.length + spamFlagged.length) > 0;
      fs.appendFileSync(process.env.GITHUB_OUTPUT, `has_submissions=${has}\n`);
      // The Feedback Digest GitHub issue is pure noise for routine feedback
      // (bugs become their own deduped bug-diagnosis issues; praise/features
      // get submitter thank-yous). The ONLY genuinely owner-actionable digest
      // case is a Formshield spam-flagged item needing a manual "Not Spam"
      // rescue — so the workflow gates the digest issue on this.
      // BRO-9550: spam-flagged items are settled above, so nothing is left for the digest issue.
      fs.appendFileSync(process.env.GITHUB_OUTPUT, `has_spam_flagged=false\n`);
    }

    // Leftover diagnoses from a cancelled run still need their issues created —
    // surface them to the workflow even when there's nothing new to process.
    const pendingDiagnoses = loadPendingDiagnoses(PENDING_DIAGNOSES_FILE);
    if (process.env.GITHUB_OUTPUT) {
      // Undiagnosed (diagnosis:null) leftovers count too — the workflow now
      // creates a needs-review fallback issue for them instead of dropping.
      const hasPending = pendingDiagnoses.some(d => d && d.submission && d.item);
      fs.appendFileSync(process.env.GITHUB_OUTPUT, `has_pending_diagnoses=${hasPending}\n`);
      if (hasPending) console.log(`${pendingDiagnoses.length} pending diagnosis(es) from a previous run awaiting issue creation`);
    }

    if (newSubmissions.length === 0 && spamFlagged.length === 0) {
      console.log('No new submissions. Exiting.');
      saveTracking(tracking);
      return;
    }

    // Spam cap
    // Past the daily limit the rest stay unprocessed for a later run, and the owner is told.
    const { taken: submissions, heldForFlood } = takeForRun(newSubmissions, { room, perRun: MAX_SUBMISSIONS_PER_RUN });
    if (heldForFlood > 0) console.log(`::warning::${heldForFlood} reader message(s) held: today's limit on started work is reached`);
    if (newSubmissions.length > MAX_SUBMISSIONS_PER_RUN) {
      console.log(`WARNING: ${newSubmissions.length} submissions exceed cap of ${MAX_SUBMISSIONS_PER_RUN}. Processing first ${MAX_SUBMISSIONS_PER_RUN} only.`);
    }

    // Categorize (inbox plus any spam-flagged items the model rescued above)
    const categorized = submissions.length > 0 ? await categorizeFeedback(submissions) : [];
    if (submissions.length > 0) console.log('Categorization complete\n');

    // Replies for non-bug categories. Pair via submissionNumber, not array
    // position: the model can reorder or omit rows, and a positional pairing
    // would send user A's acknowledgement to user B. BRO-7693: the reply mode
    // depends on the routing kind, which is only known after content routing,
    // so this loop only collects; the replies are flushed after routing.
    const pendingReplies = [];
    for (const cat of categorized) {
      const sub = submissions[cat.submissionNumber - 1];
      if (!sub) continue;

      // Only a message with nothing to do gets a reply now. Everything else
      // becomes an issue and gets its reply when the issue closes.
      if (!shouldSendThankYouNow(cat)) continue;

      if (sub.email && !sub._followUp) { // "Thanks!" to the owner's own mail needs no reply
        pendingReplies.push({ cat, sub, emailCategory: cat.category });
      }
    }

    // Diagnose bugs and content errors. MAX_DIAGNOSES caps LLM diagnosis
    // attempts only — content requests cost no LLM call and must not consume
    // the budget (five "add my show" rows would otherwise starve every real
    // bug in the batch into silent oblivion).
    const bugDiagnoses = [];
    const newLedgerEntries = [];
    let dispatchesToday = 0;
    try { dispatchesToday = countRecentEntries(JSON.parse(fs.readFileSync(REQUEST_LEDGER_FILE, 'utf8'))); } catch { /* no ledger yet */ }
    let diagnosisAttempts = 0;

    // Catalog + on-disk image evidence for content-request routing. Loaded
    // lazily and defensively: shows.json is core data (checked out by the
    // workflow's checkout-core-data step) and public/images/shows is tracked,
    // but a missing/unreadable either way must degrade to "park for review",
    // never crash the run and strand the whole batch.
    let shows = [];
    let showIdsMissingImages = null;
    let reviewCountsByShowId = null;
    if (categorized.some((c) => c.contentRequest)) {
      try {
        const showsRaw = JSON.parse(fs.readFileSync(path.join(__dirname, '../data/shows.json'), 'utf8'));
        shows = showsRaw.shows || showsRaw;
      } catch (err) {
        // Degrading to an empty catalog makes EVERY request unroutable, which
        // parks it — safe, but indistinguishable from "nothing was routable"
        // unless we say so loudly. Without this the routing rate could drop to
        // zero in a broken checkout and look like normal quiet.
        console.error(
          `::warning::Could not load shows.json for content routing (${err.message}) — ` +
          `ALL content requests this run will park unrouted, not because they were unroutable.`
        );
      }
      try {
        // Files, not directory names: the fetcher creates <id>/ before it knows
        // whether any candidate will verify, so a failed show leaves an EMPTY
        // directory. Counting that as coverage hides the show from this router —
        // the same blind spot that let Brainiac Live reach the live homepage
        // with "Images coming soon". See scripts/lib/show-images.js.
        const covered = listShowIdsWithImages(path.join(__dirname, '../public/images/shows'));
        showIdsMissingImages = new Set(shows.filter((s) => s && s.id && !covered.has(s.id)).map((s) => s.id));
      } catch (err) {
        // Leaves showIdsMissingImages null = "unknown", which the router turns
        // into imageAbsenceVerified:null. listShowIdsWithImages THROWS rather
        // than returning {} on an unreadable root precisely so this stays
        // unknown — degrading to an empty covered-set would declare every show
        // in the catalogue imageless.
        console.error(`Could not read image dirs for content routing: ${err.message} — image absence stays UNVERIFIED for this run.`);
      }
      try {
        // Per-show review counts gate the missing-reviews route: gather-reviews
        // spends scraping credits, so "you're missing reviews for X" only
        // auto-dispatches when X is genuinely thin (see
        // REVIEW_COUNT_AUTOGATHER_CEILING). reviews.json is core data, checked
        // out by the workflow's checkout-core-data step alongside shows.json.
        const reviewsRaw = JSON.parse(fs.readFileSync(path.join(__dirname, '../data/reviews.json'), 'utf8'));
        const allReviews = reviewsRaw.reviews || reviewsRaw;
        reviewCountsByShowId = new Map();
        for (const r of allReviews) {
          const id = r && (r.showId || r.show_id);
          if (!id) continue;
          reviewCountsByShowId.set(id, (reviewCountsByShowId.get(id) || 0) + 1);
        }
      } catch (err) {
        // Stays null = "unknown", which the router treats as "route it anyway"
        // (absent evidence must not silently park a real request). Say so
        // loudly: the credit-spend ceiling is not enforced this run.
        console.error(
          `::warning::Could not load reviews.json for content routing (${err.message}) — ` +
          `review-gap asks will route WITHOUT the review-count ceiling this run.`
        );
        reviewCountsByShowId = null;
      }
    }

    for (const item of categorized) {
      const sub = submissions[item.submissionNumber - 1];
      if (!sub) continue;
      if (sub._rescuedFromSpam || (sub._mergedSubmissionIds || []).some((id) => rescuedIds.has(id))) item.spamRescued = true;
      const route = workPath(item, { diagnosisAttempts, maxDiagnoses: MAX_DIAGNOSES });
      if (route === 'none') continue;

      if (route === 'content') {
        // Content-addition requests aren't code bugs — diagnoseBug would
        // hallucinate file-level diagnoses, so they still carry a null
        // diagnosis and skip auto-fix.
        //
        // What changed 2026-08-01 (GH #505 + its resubmitted twin): a null
        // diagnosis used to mean "park as needs-review and stop". Nothing
        // consumed that label and the repo un-watches itself, so the request
        // died there. Now we also compute a concrete ACTION PLAN — which real
        // workflow, with which inputs — and hand it to the workflow step to
        // dispatch. Planning is pure and deterministic
        // (scripts/lib/content-request-routing.js), so the dispatch target is
        // auditable rather than re-derived by a model each run.
        //
        // Unroutable asks still fall through to the needs-review issue: the
        // plan always returns at least one action, so nothing goes silent.
        let contentActions = [];
        try {
          const plan = (pickedShowIds) => planContentRequestActions({
            message: sub.message,
            show: sub.show,
            shows,
            showIdsMissingImages,
            reviewCountsByShowId,
            pickedShowIds,
          });
          contentActions = plan([]);
          // BRO-9550: a title that matches several productions is settled by a model pick, not parked
          // for a person; a pick it cannot make confidently leaves the router's result as it was.
          const picked = await settleAmbiguousRequest({
            actions: contentActions, message: sub.message, show: sub.show, shows, replan: plan,
            ask: async (prompt) => {
              const reply = await anthropic.messages.create({ model: CLAUDE_SONNET, max_tokens: 200, messages: [{ role: 'user', content: prompt }] });
              return reply.content && reply.content[0] ? reply.content[0].text : '';
            },
          });
          if (picked.outcome !== 'none') console.log(`  ambiguous title: ${picked.outcome} (${picked.notes.join('; ')})`);
          contentActions = picked.actions;
          // A message the spam filter flagged and a model rescued never spends credits on its own say-so:
          // its text could be written to talk the model round. It goes to the automatic proposal run instead.
          if (item.spamRescued) {
            contentActions = contentActions.map((a) => (a.workflow
              ? { kind: 'unroutable', reason: `${a.kind} ask from a message the spam filter flagged; not auto-dispatched` }
              : a));
          }
        } catch (err) {
          // A planner crash must never eat the user's report.
          console.error(`  Routing failed, parking instead: ${err.message}`);
          contentActions = [{ kind: 'unroutable', reason: `router error: ${err.message}` }];
        }
        // The form is anonymous and each action starts a paid run (BRO-9799).
        contentActions = capFeedbackDispatches(contentActions, { startedToday: dispatchesToday + newLedgerEntries.length });
        const dispatchable = contentActions.filter((a) => a.workflow);
        // The workflow step in process-feedback.yml drains `contentActions`
        // from data/audit/pending-bug-diagnoses.json and calls
        // createWorkflowDispatch per dispatchable action (task #722). This
        // script only plans — it never dispatches directly, so it can't
        // itself confirm the dispatch landed; say "will dispatch" not "did."
        console.log(
          `Content request (no diagnosis): ${submitterStore.scrubPublicText(item.summary, sub)}\n` +
          `  actions: ${contentActions.map((a) => a.kind).join(', ') || 'none'}` +
          (dispatchable.length
            ? ` → ${dispatchable.length} action(s) will be dispatched by the workflow step`
            : ' → parking for review')
        );

        // Track every dispatchable ask through to "live on the site". A
        // dispatch is intent, not a fix — scripts/verify-feedback-requests-live.js
        // checks production and emails the owner when the show/reviews/image
        // actually appear, or when a request has been stuck for days.
        for (const action of dispatchable) {
          newLedgerEntries.push(buildLedgerEntry(action, {
            existingShowIdsAtRequest: action.kind === 'missing-show' ? sameTitleIds(action, shows) : undefined,
            submissionId: submissionId(sub),
            issueNumber: null, // set later by the workflow step, which creates it
            requestedAt: new Date().toISOString(),
            message: sub.message,
            show: sub.show,
          }));
        }

        bugDiagnoses.push({ item, submission: sub, diagnosis: null, contentActions });
        continue;
      }

      // Ideas, questions, reports the model tried to relabel and anything past
      // the diagnosis cap go straight to a worker: a null diagnosis becomes a
      // needs-review issue and then a worker card.
      if (route === 'worker') {
        console.log(`Straight to a worker: ${submitterStore.scrubPublicText(item.summary, sub)}`);
        bugDiagnoses.push({ item, submission: sub, diagnosis: null });
        continue;
      }
      diagnosisAttempts++;

      console.log(`Diagnosing: ${submitterStore.scrubPublicText(item.summary, sub)}`);
      try {
        const diagnosis = await diagnoseBug(sub.message, sub.show || null, sub.category || null);
        bugDiagnoses.push({ item, submission: sub, diagnosis });
        console.log(`  ${diagnosis.confidence} confidence: ${submitterStore.scrubPublicText(diagnosis.summary, sub)}`);
      } catch (err) {
        console.error(`  Diagnosis failed: ${err.message}`);
        bugDiagnoses.push({ item, submission: sub, diagnosis: null });
      }
    }

    // Flush the replies collected above. Draft-to-owner by default (BRO-7693).
    let emailsSent = 0;
    for (const { cat, sub, emailCategory } of pendingReplies) {
      const sent = await sendThankYouEmail(sub.email, sub.name, emailCategory, sub.show, {
        kind: null,
        message: sub.message,
        submittedAt: sub._date || sub.createdAt || null,
      });
      if (sent) { emailsSent++; cat.replyPrepared = true; }
    }
    if (emailsSent > 0) {
      console.log(`Prepared ${emailsSent} reader repl${emailsSent === 1 ? 'y' : 'ies'} (drafts go to the owner)\n`);
    }

    if (bugDiagnoses.length > 0) {
      console.log(`\nDiagnosed ${bugDiagnoses.filter(d => d.diagnosis).length}/${bugDiagnoses.length} bugs\n`);
    }

    // Write diagnoses for workflow to create separate issues. Merge with any
    // leftovers from a cancelled run (deduped by submission ID) so nothing is
    // dropped; the workflow's issue-creation step drains this file.
    // BRO-4453: the pending file is committed to the PUBLIC repo whenever an
    // entry is left over, so it carries redacted submissions only. The
    // reader's name, email and message go to the private store
    // (data/feedback-submitters.json, pushed to the core-data repo by the
    // workflow before any issue or auto-fix dispatch exists).
    const merged = mergePendingDiagnoses(pendingDiagnoses, bugDiagnoses, submissionId);
    const { storeChanged } = submitterStore.writePendingWithPrivateReaders(merged, { pendingPath: PENDING_DIAGNOSES_FILE });
    // Gates the workflow's push of the store to the private repo.
    if (storeChanged && process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, 'submitter_store_changed=true\n');
    if (process.env.GITHUB_OUTPUT && merged.some(d => d && d.submission && d.item)) {
      fs.appendFileSync(process.env.GITHUB_OUTPUT, `has_pending_diagnoses=true\n`);
    }

    // Persist the request ledger. Committed (unlike the run report) because it
    // has to survive across runs — the whole point is checking days later
    // whether the request reached production. It carries no submitter name or
    // email for that reason; the message text is kept because the "now live"
    // email quotes what they actually asked for.
    if (newLedgerEntries.length > 0) {
      let existingLedger = { entries: [] };
      try {
        existingLedger = JSON.parse(fs.readFileSync(REQUEST_LEDGER_FILE, 'utf8'));
      } catch { /* first run — start empty */ }
      const { ledger: mergedLedger, added } = mergeLedgerEntries(existingLedger, newLedgerEntries);
      fs.mkdirSync(path.dirname(REQUEST_LEDGER_FILE), { recursive: true });
      fs.writeFileSync(REQUEST_LEDGER_FILE, JSON.stringify(mergedLedger, null, 2) + '\n');
      console.log(`Request ledger: +${added} tracked to live-on-site verification`);
    }

    // --- Owner-visible run report (2026-08-05) ---------------------------
    // The owner must be told what happened to EVERY submission, routed or not.
    // Until now the only outcomes that reached a human were: a thank-you to the
    // submitter (skipped entirely when they leave the email field blank) and a
    // GitHub issue in a repo this same workflow deliberately un-watches. A
    // request could therefore be fetched, categorized, issued and parked with
    // zero notification to anyone — which is exactly what happened to GH #543
    // ("Please finish the reviews for 3 Summers of Lincoln", 2026-08-05) and to
    // #505 before it.
    //
    // This file is the script's half of the report: everything knowable before
    // dispatch. process-feedback.yml's issue step appends the half only it
    // knows (issue numbers, per-dispatch success/failure), then
    // scripts/notify-feedback-outcomes.js emails the merged result. Ephemeral
    // by design — it describes one run, so it is never committed.
    const runReport = categorized.map((cat) => {
      const sub = submissions[cat.submissionNumber - 1] || {};
      const planned = bugDiagnoses.find((d) => d.submission === sub);
      return {
        submissionId: submissionId(sub) || null,
        name: sub.name || null,
        email: sub.email || null,
        show: sub.show || null,
        message: sub.message || null,
        category: cat.category || null,
        contentRequest: cat.contentRequest === true,
        needsWork: cat.needsWork === true,
        nothingToDo: cat.nothingToDo || null,
        replyPrepared: cat.replyPrepared === true,
        priority: cat.priority || null,
        summary: cat.summary || null,
        plannedActions: planned?.contentActions || [],
        diagnosed: Boolean(planned?.diagnosis),
        // Filled in by the workflow step; absent here means "not yet known".
        issueNumber: null,
        dispatches: [],
      };
    });
    fs.mkdirSync(path.dirname(RUN_REPORT_FILE), { recursive: true });
    fs.writeFileSync(RUN_REPORT_FILE, JSON.stringify({
      generatedAt: new Date().toISOString(),
      inboxCount: submissions.length,
      spamFlaggedCount: spamFlagged.length,
      heldForFlood,
      items: runReport,
    }, null, 2) + '\n');
    if (process.env.GITHUB_OUTPUT) {
      fs.appendFileSync(process.env.GITHUB_OUTPUT, `has_run_report=true\n`);
    }

    const summary = generateSummary(submissions, categorized, bugDiagnoses);

    if (summary) {
      console.log('=== SUMMARY ===');
      console.log(summary);
      console.log('===============\n');
    }

    // Write summary to file for GitHub Actions
    const summaryPath = path.join(__dirname, '../.feedback-summary.md');
    fs.writeFileSync(summaryPath, summary || '');

    // Mark all processed submissions (inbox + spam-flagged) in tracking so
    // we don't re-surface the same spam-flagged items every run. A merged
    // correction submission carries the IDs of every original submission it
    // absorbed (_mergedSubmissionIds) — marking only the primary's ID would
    // leave the correction looking "unprocessed" and refetch it next run.
    for (const sub of [...submissions, ...spamFlagged]) {
      const ids = sub._mergedSubmissionIds && sub._mergedSubmissionIds.length
        ? sub._mergedSubmissionIds
        : [submissionId(sub)];
      for (const id of ids) {
        if (id && !tracking.processedIds.includes(id)) {
          tracking.processedIds.push(id);
        }
      }
    }
    saveTracking(tracking);

    console.log(`Tracking updated (${tracking.processedIds.length} total IDs)`);

  } catch (error) {
    console.error('Error processing feedback:', error);
    process.exit(1);
  }
}

main();
