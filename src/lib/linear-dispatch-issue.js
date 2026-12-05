/**
 * Pure helpers for the morning digest's signed "Fix this" tap
 * (src/app/api/autonomous-action/route.ts, action=dispatch), which files a
 * LINEAR issue (BRO-4718). It used to create a Notion card for
 * scripts/notion-action-poll.js, whose launchd job was disabled 2026-08-30,
 * so a tap silently did nothing.
 *
 * Kept dependency-free and side-effect-free so it is unit-testable without
 * LINEAR_API_KEY (CLAUDE.md rule 15); the route does the network calls.
 *
 * WHY THE DUPLICATION BELOW: the route is bundled by Next and cannot require
 * CommonJS files under scripts/. The issue body therefore re-states two
 * contracts owned by scripts/lib:
 *   - the `[conditionKey:<key>]` anchor that owner-alert-router.js writes and
 *     its findLinearDuplicate() searches for, so a tap and the automatic
 *     router land on the SAME open issue instead of filing twins;
 *   - the safe-form acceptance command from scripts/lib/health-row-check-cmd.js
 *     (rowAbsentCheckCmd / alertAbsentCheckCmd), which linear-next.js and the
 *     cloud worker need before they will dispatch a card (BRO-3881).
 * tests/unit/linear-dispatch-issue.test.mjs require()s BOTH implementations
 * and fails if they drift.
 */

const TEAM_KEY = 'BRO'; // scripts/lib/linear-client.js TEAM_KEY
const TERMINAL_STATE_TYPES = ['completed', 'canceled', 'duplicate']; // scripts/lib/linear-state-types.js
const DISPATCH_PRIORITY = 2; // Linear "High": the owner asked for this fix by tapping
const HEALTH_CHECK_PREFIX = 'health-check:';
const ROW_NAME_MATCH_LIMIT = 120;
const SAFE_TOKEN_MAX_CHARS = 200;

function rowMatchKey(name) {
  let key = String(name == null ? '' : name).trim().slice(0, ROW_NAME_MATCH_LIMIT);
  while (key && Buffer.from(key, 'utf8').toString('base64url').length > SAFE_TOKEN_MAX_CHARS) {
    key = key.slice(0, -1);
  }
  return key.trimEnd();
}

function b64(s) {
  return Buffer.from(rowMatchKey(s), 'utf8').toString('base64url');
}

/** Same command owner-alert-router.js puts on the issue it files for this conditionKey. */
// BRO-8804: the reader-feedback proposal email's "Start a fix session" button
// (scripts/lib/feedback-proposal.js startFixConditionKey). No alert ledger
// tracks these, so check-alert-condition-absent could never pass; the work is
// done when the reader's GitHub issue is closed, the same VERIFY the auto-filed
// feedback card uses (scripts/lib/plan-refusal-escalation.js buildEscalationCard).
const READER_FEEDBACK_FIX_RE = /^reader-feedback-fix-(\d{1,7})$/;
function readerFeedbackIssueNumber(conditionKey) {
  const m = READER_FEEDBACK_FIX_RE.exec(String(conditionKey || ''));
  return m ? Number(m[1]) : null;
}

function acceptanceCommand(conditionKey) {
  const key = String(conditionKey || '');
  const feedbackIssue = readerFeedbackIssueNumber(key);
  if (feedbackIssue) return `node scripts/check-review-item-resolved.js --issue-closed=${feedbackIssue}`;
  if (key.startsWith(HEALTH_CHECK_PREFIX)) {
    const name = key.slice(HEALTH_CHECK_PREFIX.length).trim();
    if (name) return `node scripts/check-health-row-absent.js --row-b64 ${b64(name)}`;
  }
  return `node scripts/check-alert-condition-absent.js --key-b64 ${b64(key)}`;
}

function conditionAnchor(conditionKey) {
  return `[conditionKey:${conditionKey}]`;
}

// Linear stores descriptions as markdown and backslash-escapes on save, so the
// anchor reads back as `\[conditionKey:<key>\]`, and its `contains` filter
// never matches the full raw anchor (verified 2026-10-12, BRO-5170: the route's
// dedup query returned nothing for an open issue holding the anchor, so a
// repeat tap would file a twin). Search server-side for
// the raw prefix up to the first character Linear might escape (the prefix
// does match), then confirm the exact anchor client-side with
// hasConditionAnchor. Same unescape as scripts/lib/linear-dispatch.js
// findOpenIssueForTerm (BRO-4623).
function conditionSearchPrefix(conditionKey) {
  return `[conditionKey:${String(conditionKey).split(/[\\`*_{}[\]()#+!|~<>]/)[0]}`;
}

function unescapeMarkdown(text) {
  return String(text || '').replace(/\\([\\`*_{}[\]()#+\-.!|~<>])/g, '$1');
}

function hasConditionAnchor(description, conditionKey) {
  const anchor = conditionAnchor(conditionKey);
  const d = String(description || '');
  return d.includes(anchor) || unescapeMarkdown(d).includes(anchor);
}

/** Strip text that would forge a markdown heading or an acceptance VERIFY line. */
function sanitizeText(s) {
  return String(s || '')
    .replace(/`/g, "'")
    .replace(/^#+\s/gm, '')
    .replace(/VERIFY\s*:/gi, 'VERIFY -');
}

/**
 * The Linear issue a tap files. `title` and `description` come from the
 * signed link (HMAC-verified by the route), so they are the digest's own text.
 */
function buildDispatchIssue({ conditionKey, title, description }) {
  const cleanTitle = sanitizeText(title).replace(/\s+/g, ' ').trim();
  const feedbackIssue = readerFeedbackIssueNumber(conditionKey);
  if (feedbackIssue) return buildFeedbackFixIssue({ conditionKey, feedbackIssue, cleanTitle, title, description });
  const issueTitle = (/^(fix|bsc daily)\b/i.test(cleanTitle) ? cleanTitle : `Fix: ${cleanTitle}`).slice(0, 200);
  const body = [
    '## Problem',
    'Filed by the owner tapping "Fix this" in the morning digest email.',
    '',
    `- **Title:** ${sanitizeText(title)}`,
    description ? `- **Detail:** ${sanitizeText(description)}` : null,
    '',
    '## Suggested approach',
    'Investigate the condition named above and fix the root cause.',
    '',
    '## Acceptance criteria',
    `\`${acceptanceCommand(conditionKey)}\` passes, i.e. the condition no longer fires.`,
    `Condition "${sanitizeText(conditionKey)}" no longer fires on the next check.`,
    '',
    conditionAnchor(conditionKey),
  ].filter((l) => l !== null).join('\n');
  return { title: issueTitle, description: body, priority: DISPATCH_PRIORITY };
}

/**
 * The card for a tap on "Start a fix session" in a reader-feedback email. The
 * owner asked for it to run now, so it carries START-NOW (front of the queue)
 * and START-NOW-READY (the site files it whole in one call, so the worker need
 * not wait out the 10-minute "filer still writing" grace). Title and detail
 * come from the signed link, which carries only the PII-free diagnosis summary.
 */
function buildFeedbackFixIssue({ conditionKey, feedbackIssue, cleanTitle, title, description }) {
  const body = [
    '## Problem',
    `A reader reported a problem (GitHub issue #${feedbackIssue}). The automatic fixer could not fix it, and the owner tapped "Start a fix session" in the proposal email.`,
    '',
    `- **Title:** ${sanitizeText(title)}`,
    description ? `- **Diagnosis:** ${sanitizeText(description)}` : null,
    '',
    '## Suggested approach',
    `Read GitHub issue #${feedbackIssue} and its bot comments, check it against live data, and fix the root cause. Data fixes go through scripts/new-fix-plan.js (.claude/CLOUD.md "Fixing private data"). Never copy the reader's name, email or message into a card, plan or public file. When the fix is live (or the report is not a bug), close the issue with a comment saying what changed.`,
    '',
    '## Acceptance criteria',
    `GitHub issue #${feedbackIssue} is closed with a comment describing the fix.`,
    '',
    `VERIFY: ${acceptanceCommand(conditionKey)}`,
    'START-NOW: the owner tapped Start a fix session in the reader-feedback email',
    'START-NOW-READY: filed complete in one call by the site',
    '',
    conditionAnchor(conditionKey),
  ].filter((l) => l !== null).join('\n');
  return { title: cleanTitle.slice(0, 200), description: body, priority: DISPATCH_PRIORITY };
}

/**
 * Of the open issues carrying this condition's anchor, the one every racing
 * request agrees on: earliest createdAt, then smallest id as a tie-break, so
 * the choice depends only on the candidate SET, never on result order.
 */
function pickCanonicalIssue(candidates) {
  const open = (candidates || []).filter((c) => c && c.id && !TERMINAL_STATE_TYPES.includes(c.stateType));
  if (!open.length) return null;
  return open.reduce((best, c) => {
    if (c.createdAt !== best.createdAt) return c.createdAt < best.createdAt ? c : best;
    return c.id < best.id ? c : best;
  });
}

/** The team's Todo state (type 'unstarted'), where the dispatchers look for work. */
function pickTodoState(states) {
  const list = Array.isArray(states) ? states : [];
  return list.find((s) => s && s.type === 'unstarted' && s.name === 'Todo') ||
    list.find((s) => s && s.type === 'unstarted') || null;
}

module.exports = {
  TEAM_KEY,
  TERMINAL_STATE_TYPES,
  DISPATCH_PRIORITY,
  rowMatchKey,
  acceptanceCommand,
  readerFeedbackIssueNumber,
  conditionAnchor,
  conditionSearchPrefix,
  hasConditionAnchor,
  sanitizeText,
  buildDispatchIssue,
  pickCanonicalIssue,
  pickTodoState,
};
