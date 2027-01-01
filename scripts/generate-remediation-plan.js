#!/usr/bin/env node

/**
 * Generates a remediation plan for bugs that auto-fix couldn't handle.
 *
 * Called from auto-fix-feedback-bug.yml when outcome is skipped/validation-failed.
 * Uses Claude to create a detailed fix plan and saves it to
 * data/pending-fixes/{issue}.json for the worker session that takes the
 * report's card (scripts/file-feedback-card.js).
 *
 * Sends NO email (BRO-10023). The owner used to get an "approve this" or "needs
 * a fix" email from here that fixed nothing, on top of the acknowledgement
 * draft. He now gets one email per report, when it closes
 * (scripts/draft-fixed-replies.js).
 *
 * Env vars:
 *   ISSUE_BODY             - Full GitHub issue body text
 *   ISSUE_NUMBER           - GitHub issue number
 *   FIX_ACTION             - What auto-fix returned (skipped, validation-failed, error)
 *   ANTHROPIC_API_KEY      - Claude API key
 */

import './lib/llm-usage-install.js'; // LLM spend meter: keep it the first import (BRO-5043)
import { Anthropic } from '@anthropic-ai/sdk';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import https from 'https';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
if (require('./lib/cli-help').hasHelpFlag(process.argv.slice(2))) {
  console.log('Usage: node scripts/generate-remediation-plan.js (driven by ISSUE_BODY, ISSUE_NUMBER, FIX_ACTION env vars; see the header comment)');
  process.exit(0);
}
const { GPT54_MINI, CLAUDE_SONNET } = require('./lib/models');
const { sourceFileProblem } = require('./lib/untrusted-text.js');
const { buildVerifierPrompt } = require('./lib/remediation-verifier');
const { buildPlannerPrompt, buildReviewRecordContext } = require('./lib/remediation-planner-prompt');
const { detectSystematicIssue } = require('./lib/systematic-fix-detection.js');
const { pickEditableFields } = require('./lib/feedback-pipeline-fields.js');
const { buildEntry, mergeEntries } = require('./lib/feedback-request-ledger.js');
const { loadIssueDiagnosis, loadStore } = require('./lib/feedback-submitter-store.js');
const Proposal = require('./lib/feedback-proposal.js');
const { dedupePlan } = require('./lib/dedupe-plan-items.js');
const { dropPrematureClose } = require('./lib/premature-close-guard.js');

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.join(__dirname, '..');

// --- Helpers ---

// DIAGNOSIS_JSON plus the reader's name, email and message from the private
// store (BRO-4453: new issues no longer carry them; old ones still do).
function parseDiagnosis(issueBody) {
  return loadIssueDiagnosis(issueBody);
}

function loadJsonSafe(relPath) {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, relPath), 'utf8'));
  } catch { return null; }
}

function loadFile(relPath, maxChars = 50000) {
  try {
    const content = fs.readFileSync(path.join(ROOT, relPath), 'utf8');
    return content.length > maxChars ? content.slice(0, maxChars) + '\n...[truncated]' : content;
  } catch { return null; }
}

function output(key, value) {
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
  }
}

const LEDGER_PATH = path.join(ROOT, 'data/audit/feedback-request-ledger.json');

/**
 * Track a "Manual Fix Needed" content-error ask the same way missing-show/
 * missing-reviews requests already are (task #1440, 2026-08-13 feedback-form
 * audit): so scripts/verify-feedback-requests-live.js can confirm it actually
 * shipped instead of the fix silently never landing after the GitHub issue
 * closes. Only wired for the one content-error shape the diagnosis already
 * extracts structured facts for (see diagnose-feedback-bug.js's awards
 * instructions) — ceremony/category/missingPerson are real data here, not a
 * guess reconstructed from prose, which is the bar the other content-error
 * shapes (wrong critic name, outlet rename, single missing review, rebuilt
 * show record) don't clear yet without their own prompt-side extraction.
 * Fail-soft: a broken ledger write must never crash plan generation.
 */
function maybeTrackContentFix(diagnosis, issueNumber) {
  if (diagnosis.fixType !== 'data') return false;
  if (!diagnosis.showId || !diagnosis.ceremony || !diagnosis.category || !diagnosis.missingPerson) {
    return false;
  }
  try {
    const raw = fs.existsSync(LEDGER_PATH) ? JSON.parse(fs.readFileSync(LEDGER_PATH, 'utf8')) : { entries: [] };
    const entry = buildEntry(
      {
        kind: 'content-fix',
        contentErrorType: 'wrong-award-co-winner',
        showId: diagnosis.showId,
        showTitle: diagnosis.submitterShow,
        expected: { ceremony: diagnosis.ceremony, category: diagnosis.category, person: diagnosis.missingPerson },
      },
      {
        submissionId: `issue-${issueNumber}`,
        issueNumber: Number(issueNumber) || null,
        requestedAt: new Date().toISOString(),
        message: diagnosis.originalMessage,
        show: diagnosis.submitterShow,
      }
    );
    const { ledger, added } = mergeEntries(raw, [entry]);
    if (added === 0) return false;
    fs.mkdirSync(path.dirname(LEDGER_PATH), { recursive: true });
    fs.writeFileSync(LEDGER_PATH, JSON.stringify(ledger, null, 2) + '\n');
    console.log(`Tracked content-error ask in the request ledger: ${entry.key}`);
    return true;
  } catch (err) {
    console.error('maybeTrackContentFix: failed to update ledger (non-fatal):', err.message);
    return false;
  }
}

// --- Plan verification ---

async function verifyPlanWithGPT(plan, diagnosis, showContext) {
  const openaiKey = process.env.OPENAI_API_KEY;
  if (!openaiKey) {
    console.log('No OPENAI_API_KEY — skipping second-LLM verification');
    return { verified: true, skipped: true };
  }

  const prompt = buildVerifierPrompt(plan, diagnosis, showContext);

  const data = JSON.stringify({
    model: GPT54_MINI, // BRO-7608: gpt-4o-mini anchored on stored values (0/5 on a correct director fix); 5.4-mini 5/5, wrong-production control still fails 5/5
    reasoning_effort: 'none', // same profile as llm-batch.js OPENAI_REQUEST_PROFILES: reasoning must not eat the cap
    max_completion_tokens: 3000, // reasoning model: no temperature, tokens include reasoning
    messages: [{ role: 'user', content: prompt }],
  });

  return new Promise((resolve) => {
    const req = https.request('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${openaiKey}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data),
      },
    }, (res) => {
      let body = '';
      res.on('data', c => body += c);
      res.on('error', (err) => {
        console.log(`Plan verification network error: ${err.message}`);
        resolve({ verified: true, skipped: true });
      });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(body);
          const text = parsed.choices?.[0]?.message?.content || '';
          if (!text) console.log(`Plan verification: empty response (finish_reason=${parsed.choices?.[0]?.finish_reason}, error=${parsed.error?.message})`);
          const jsonMatch = text.match(/\{[\s\S]*\}/);
          if (jsonMatch) {
            const result = JSON.parse(jsonMatch[0]);
            console.log(`Plan verification: ${result.passed ? 'PASSED' : 'FAILED'} (${result.confidence})`);
            if (result.issues?.length > 0) {
              console.log(`  Issues: ${result.issues.join('; ')}`);
            }
            resolve({ verified: result.passed, issues: result.issues || [], confidence: result.confidence });
          } else {
            console.log('Plan verification: could not parse response');
            resolve({ verified: true, skipped: true });
          }
        } catch (err) {
          console.log(`Plan verification error: ${err.message}`);
          resolve({ verified: true, skipped: true });
        }
      });
    });
    req.setTimeout(300000, () => req.destroy(new Error('request timed out after 300s idle')));
    req.on('error', (err) => {
      console.log(`Plan verification network error: ${err.message}`);
      resolve({ verified: true, skipped: true });
    });
    req.write(data);
    req.end();
  });
}

// --- Allowed actions for plans ---

// awards.json excluded: executeApprovedFix has no data-edit handler for it.
const EDITABLE_DATA_FIELDS = pickEditableFields([
  'shows.json', 'commercial.json', 'audience-buzz.json',
]);

// The narrower set offered to the planner LLM. Each must also be in the
// executor's allowlist, or the generated plan is refused at apply time (BRO-6742).
const { ALLOWED_SCRIPTS: EXECUTOR_ALLOWED_SCRIPTS } = require('./lib/run-script-allowlist');
const ALLOWED_SCRIPTS = [
  'rebuild-all-reviews.js',
  'gather-reviews.js',
  'collect-review-texts.js',
  'generate-critic-consensus.js',
  'validate-data.js',
  'fetch-show-images-auto.js',
].filter((name) => EXECUTOR_ALLOWED_SCRIPTS.includes(name));

// --- Show name extraction (mirrors diagnose-feedback-bug.js) ---

function extractShowNamesFromMessage(message) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/shows.json'), 'utf8'));
    const shows = raw.shows || raw;
    const lower = message.toLowerCase();
    const matched = new Set();
    for (const show of shows) {
      const titleLower = show.title.toLowerCase();
      if (titleLower.length >= 4 && lower.includes(titleLower)) {
        matched.add(show.title);
      }
    }
    return Array.from(matched);
  } catch { return []; }
}

function loadAllShowData(showsArray, title) {
  return showsArray.filter(s => s.title.toLowerCase() === title.toLowerCase());
}

// --- Main ---

async function main() {
  const issueBody = process.env.ISSUE_BODY;
  const issueNumber = process.env.ISSUE_NUMBER;
  const fixAction = process.env.FIX_ACTION || 'skipped';

  if (!issueBody || !issueNumber) {
    console.error('Missing ISSUE_BODY or ISSUE_NUMBER');
    output('plan_created', 'false');
    return;
  }

  // 1. Parse diagnosis from issue body
  // Needs-review issues carry no DIAGNOSIS_JSON (BRO-7847): build a
  // diagnosis-shaped object from the submission id and the private store so
  // they get a proposal email too.
  const diagnosis = parseDiagnosis(issueBody) || Proposal.buildNeedsReviewDiagnosis(issueBody, loadStore(process.env.FEEDBACK_SUBMITTERS_PATH || undefined));
  if (!diagnosis) {
    console.log('No DIAGNOSIS_JSON found — cannot generate plan');
    output('plan_created', 'false');
    return;
  }

  // An idea or a question is not a bug to plan a data fix for, and the planner
  // could even close it as "already fixed". It goes to a worker (BRO-10023).
  if (Proposal.isReaderAskBody(issueBody)) {
    console.log(`#${issueNumber} is a reader idea or question: no plan, a worker takes it`);
    output('plan_created', 'false');
    return;
  }

  console.log(`Generating remediation plan for issue #${issueNumber}`);
  console.log(`  Diagnosis: ${diagnosis.summary}`);
  console.log(`  Fix type: ${diagnosis.fixType}, Auto-fix result: ${fixAction}`);

  // 2. Build context for Claude
  const showsData = loadJsonSafe('data/shows.json');
  const shows = showsData?.shows || showsData || [];

  // Issue numbers and times only. card-parked-feedback.js reads the
  // already-fixed rows to finish a close this run could not do.
  const proposalLedger = Proposal.loadLedger();
  const submittedAt = diagnosis.submittedAt || diagnosis.submissionId || null;
  const recordOutcome = (kind) => {
    Proposal.recordSent(proposalLedger, issueNumber, { sentAt: new Date().toISOString(), submittedAt, kind });
    Proposal.saveLedger(proposalLedger);
    output('proposal_sent', 'true'); // gates the ledger commit step
  };

  // Content-addition asks: if the show is already in the catalog, say so and
  // let the workflow close the issue with a comment (#1190, #1124 pattern).
  if (diagnosis.needsReview && Proposal.isContentAdditionBody(issueBody)) {
    const routed = Proposal.routerAlreadyInCatalog(diagnosis.originalMessage, diagnosis.submitterShow, shows);
    const matches = routed.length ? routed : Proposal.selectAutoCloseMatch(diagnosis.originalMessage, diagnosis.submitterShow, shows);
    if (matches.length > 0) {
      recordOutcome('already-fixed');
      output('already_fixed', 'true');
      output('already_fixed_urls', matches.map((m) => m.url).join(' '));
      output('plan_created', 'false');
      return;
    }
  }

  // Find relevant shows — prefer the canonical multi-show showIds[] (issue
  // #515: a report can name more than one show), fall back to the legacy
  // singular showId, then to extracting names from the message text.
  let relevantShows = [];
  const diagShowIds = Array.isArray(diagnosis.showIds) ? diagnosis.showIds.filter(Boolean) : [];
  if (diagShowIds.length > 0) {
    for (const id of diagShowIds) {
      const show = shows.find(s => s.id === id);
      if (show) relevantShows.push(show);
    }
  } else if (diagnosis.showId) {
    const show = shows.find(s => s.id === diagnosis.showId);
    if (show) relevantShows.push(show);
  }

  // When showId is null, extract show names from the original message
  if (relevantShows.length === 0 && diagnosis.originalMessage) {
    const extractedNames = extractShowNamesFromMessage(diagnosis.originalMessage);
    console.log(`  Extracted show names from message: ${extractedNames.join(', ') || '(none)'}`);
    const seen = new Set();
    for (const name of extractedNames) {
      const matches = loadAllShowData(shows, name);
      for (const m of matches) {
        if (!seen.has(m.id)) {
          seen.add(m.id);
          relevantShows.push(m);
        }
      }
    }
    if (relevantShows.length > 0) {
      console.log(`  Found ${relevantShows.length} matching shows: ${relevantShows.map(s => `${s.title} (${s.id})`).join(', ')}`);
    }
  }

  let contextParts = [];

  // Show data for all relevant shows
  const commercial = relevantShows.length > 0 ? loadJsonSafe('data/commercial.json') : null;
  const reviewsData = relevantShows.length > 0 ? loadJsonSafe('data/reviews.json') : null;
  const allReviews = reviewsData?.reviews || reviewsData || [];

  for (const show of relevantShows) {
    const showContext = { ...show };
    contextParts.push(`## Show Data: ${show.title} (${show.id})\n\`\`\`json\n${JSON.stringify(showContext, null, 2)}\n\`\`\``);

    // Commercial data
    const slug = show.slug || show.id;
    if (commercial?.shows?.[slug]) {
      contextParts.push(`## Commercial Data: ${show.title}\n\`\`\`json\n${JSON.stringify(commercial.shows[slug], null, 2)}\n\`\`\``);
    }

    // Review records with file names and urls (BRO-8209): the planner needs them to plan a review-field-edit.
    const reviewTextsDir = path.join(ROOT, 'data/review-texts');
    const recordCtx = buildReviewRecordContext(show, allReviews, { reviewTextsDir: fs.existsSync(reviewTextsDir) ? reviewTextsDir : null, focusText: `${diagnosis.originalMessage || ''} ${diagnosis.summary || ''} ${diagnosis.whatsHappening || ''}` });
    if (recordCtx) contextParts.push(recordCtx);
  }

  // Relevant source code based on fix type
  if (diagnosis.fixType === 'code' || diagnosis.fixType === 'config') {
    // The names come from a model that read a stranger's message, and the plan is public.
    for (const f of (Array.isArray(diagnosis.relevantFiles) ? diagnosis.relevantFiles : []).slice(0, 3)) {
      if (sourceFileProblem(ROOT, f)) continue;
      const content = loadFile(f, 30000);
      if (content) contextParts.push(`## ${f}\n\`\`\`\n${content}\n\`\`\``);
    }
  }

  const allowedFieldsList = Object.entries(EDITABLE_DATA_FIELDS)
    .map(([file, fields]) => `  ${file}: ${fields.join(', ')}`)
    .join('\n');

  // 3. Call Claude to generate remediation plan
  const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

  const prompt = buildPlannerPrompt({
    diagnosis, fixAction, contextParts, allowedFieldsList, allowedScripts: ALLOWED_SCRIPTS,
  });

  let plan;
  try {
    const message = await anthropic.messages.create({
      model: CLAUDE_SONNET,
      max_tokens: 4000,
      messages: [{ role: 'user', content: prompt }],
    });

    const text = message.content[0].text;
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) throw new Error('No JSON in Claude response');
    plan = JSON.parse(jsonMatch[0]);
    dedupePlan(plan); // BRO-9457: no identical steps/actions in the approval email
    // BRO-9458: a closing announcement sets closingDate, never status=closed before that date.
    const showsFile = loadJsonSafe('data/shows.json');
    const closeGuard = dropPrematureClose(plan, showsFile ? (showsFile.shows || showsFile) : null);
    if (closeGuard.dropped.length) console.log(`Dropped premature status=closed: ${JSON.stringify(closeGuard.dropped)}`);
  } catch (err) {
    console.error('Claude API error:', err.message);
    output('plan_created', 'false');
    return;
  }

  if (!plan.canCreatePlan) {
    console.log(`Cannot create plan: ${plan.reason}`);
    output('plan_created', 'false');

    const tracked = maybeTrackContentFix(diagnosis, issueNumber);
    output('ledger_updated', tracked ? 'true' : 'false');

    // BRO-7600: the dispatchable card is filed by the workflow's own
    // 'File dispatchable card' step (scripts/file-feedback-card.js), the single
    // filer for every needs-manual-review path. It needs LINEAR_API_KEY, which
    // this step deliberately does not hold.
    output('plan_refused', 'true');
    output('plan_refusal_reason', String(plan.reason || '').replace(/\s+/g, ' ').slice(0, 300));
    recordOutcome('needs-fix');
    return;
  }

  // 3b. Verify plan with GPT-4o (second-LLM fact-check)
  const showContextForVerification = contextParts.filter(p => p.startsWith('## Show Data') || p.startsWith('## Review Records')).join('\n\n');
  const verification = await verifyPlanWithGPT(plan, diagnosis, showContextForVerification);

  // 4. Save plan to data/pending-fixes/
  const planFile = path.join(ROOT, 'data/pending-fixes', `${issueNumber}.json`);
  const planId = crypto.randomUUID();
  const planData = {
    issueNumber: parseInt(issueNumber),
    planId,
    status: 'pending',
    createdAt: new Date().toISOString(),
    // diagnosis.summary/whatsHappening are LLM paraphrases that routinely
    // quote the reporter verbatim — they stay OUT of this PUBLIC-repo file
    // (they live in the GitHub issue and the approval email).
    diagnosis: {
      fixType: diagnosis.fixType,
      confidence: diagnosis.confidence,
      showId: diagnosis.showId,
      showSlug: diagnosis.showSlug,
      showIds: diagShowIds.length > 0 ? diagShowIds : (diagnosis.showId ? [diagnosis.showId] : []),
    },
    // PII stays OUT of the persisted plan file — data/pending-fixes/ is
    // committed to the PUBLIC repo (it was gitignored 2026-03-08 for exactly
    // this reason, which silently broke plan persistence: every approval email
    // since then pointed at a plan file that was never committed, so the
    // Approve button dispatched an executor that found nothing). Name, email
    // and message are ALL redacted; the executor re-derives them from the
    // GitHub issue's DIAGNOSIS_JSON at execute time for the thank-you email.
    // They live only in the approval email itself (built from the in-memory
    // diagnosis below).
    submitter: {
      name: null,
      email: null,
      show: diagnosis.submitterShow || null,
      message: '',
    },
    plan: {
      summary: plan.summary,
      steps: plan.steps,
      riskLevel: plan.riskLevel,
      actions: plan.actions,
    },
    verification: {
      passed: verification.verified,
      skipped: verification.skipped || false,
      issues: verification.issues || [],
      confidence: verification.confidence || null,
    },
  };

  fs.writeFileSync(planFile, JSON.stringify(planData, null, 2) + '\n');
  console.log(`Plan saved to ${planFile}`);

  // 5. A plan whose edits already hold in current data means there is nothing left to do.
  const applied = Proposal.checkPlanAlreadyApplied(plan, shows);
  recordOutcome(applied.fixed ? 'already-fixed' : 'needs-fix');
  if (applied.fixed) output('already_fixed', 'true');

  output('plan_created', 'true');
  console.log('Remediation plan generated successfully');

  // 6. Systematic issue detection — scan for similar patterns across the dataset
  try {
    const systematic = dedupePlan(detectSystematicIssue(plan, shows));
    if (systematic && systematic.totalMatches > 0) {
      console.log(`\nSystematic issue detected: ${systematic.totalMatches} similar entries across ${systematic.showCount} shows`);

      // Save systematic plan under its own planId, so applying the spot plan can
      // never execute the systematic one, or vice versa. The card names both.
      const sysPlanId = `${issueNumber}-systematic`;
      const sysPlanUuid = crypto.randomUUID();
      const sysPlanFile = path.join(ROOT, 'data/pending-fixes', `${sysPlanId}.json`);
      const sysPlanData = {
        issueNumber: sysPlanId,
        planId: sysPlanUuid,
        parentIssue: parseInt(issueNumber),
        status: 'pending',
        createdAt: new Date().toISOString(),
        isSystematic: true,
        diagnosis: {
          summary: `Systematic: ${systematic.summary}`,
          whatsHappening: systematic.description,
          fixType: 'data',
          confidence: 'high',
          showId: null,
          showSlug: null,
        },
        submitter: planData.submitter,
        plan: {
          summary: systematic.summary,
          steps: systematic.steps,
          riskLevel: systematic.riskLevel,
          actions: systematic.actions,
        },
        verification: { passed: true, skipped: true, issues: [], confidence: null },
      };

      fs.writeFileSync(sysPlanFile, JSON.stringify(sysPlanData, null, 2) + '\n');
      console.log(`Systematic plan saved to ${sysPlanFile}`);

    } else {
      console.log('\nNo systematic issue detected');
    }
  } catch (err) {
    console.error('Systematic detection failed (non-fatal):', err.message);
  }
}

// Systematic issue detection lives in scripts/lib/systematic-fix-detection.js
// (extracted 2026-07-31 with tests, after the inline version's same-value
// generalization proposed closing all 147 open shows from one status flip).

main().catch(err => {
  console.error('Fatal error:', err);
  output('plan_created', 'false');
});
