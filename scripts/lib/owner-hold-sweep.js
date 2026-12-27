'use strict';
/**
 * owner-hold-sweep.js — cards that say they need the owner but carry no real
 * question must not sit forever (BRO-6852, owner decision 2026-11-02, option A).
 *
 * Pure planning only; scripts/owner-hold-sweep.js does the I/O. Nothing here
 * re-derives a rule: selection is board-categories.cardTraits (the two board
 * rows "Says it needs you, but asks nothing" and "Held for you,
 * but no question written"), the owner-only / real-block / risky word lists are
 * the ones headless-dispatchability.js already owns, and "can a worker take it"
 * is asked of the real picker by simulating the release and re-running
 * cardTraits (a released card must come out `ready`, else it is left alone).
 *
 * Outcomes per held card:
 *   release         Claude decides it is worker work: PARKED lines -> UNPARKED,
 *                   an OWNER-CLEARED: comment (the marker commentClearsOwnerGate
 *                   already reads), Backlog/Paused -> Todo.
 *   owner-question  only the owner can supply it (money, login/account, taste,
 *                   irreversible bulk, the Mac) or it was released before and is
 *                   held again. Written only from a question a person or session
 *                   wrote (never a template built from a regex hit); without one
 *                   it is reported as needsQuestion.
 *   leave           a real block (key, date, risky action) or the simulated
 *                   release would still be held (e.g. no safe VERIFY): reported.
 */

const { cardTraits, CATEGORIES } = require('./board-categories.js');
const hd = require('./headless-dispatchability.js');
const { findOwnerDecisions } = require('./owner-decision-notify.js');
const { unparkDescription } = require('./linear-drain-parked.js');
const { answerDeferral, parseNotBeforeMs } = require('./card-not-before.js');

const SWEEP_TAG = 'BRO-6852 owner-hold sweep';
const DEFAULT_RELEASE_CAP = 25;
const DEFAULT_QUESTION_CAP = 5;
// The comment a release writes. It must not quote the hold wording: commentClearsOwnerGate
// re-gates a card whose newest comment re-asserts an owner pattern.
const SWEPT_COMMENT_RE = /OWNER-CLEARED\s*:[^\n]*BRO-6852 owner-hold sweep/i;
const PARK_LINES_RE = /^\s*PARKED\s*:(.*)$/gim;
// BRO-9470: also a session's own record of an answer given in chat ("Owner decision (Dec 14, in chat with Claude): ...",
// BRO-8769), which left the card parked "for the owner" three days after he had decided.
const ANSWERED_RE = /^\s*(?:[-*]\s+)?(?:\*\*)?(?:ANSWERED by the owner|owner decision(?:\*\*)?\s*\((?:answered by the owner|(?:[A-Z][a-z]{2,8}\.? \d{1,2}|\d{4}-\d{2}-\d{2})[^)\n]{0,80}\)\s*:))/im;
const OWNER_WORDS_RE = /\b(?:owner'?s?|human|manual\w*|by hand)\b/gi;
// A wait on an event or date the park line names ("blocked until the first import has run"): not the owner's, not a worker's yet.
const EVENT_WAIT_RE = /\b(?:blocked|waits?|waiting|held|hold)\b[^.;]{0,40}\b(?:until|on|for)\b|\buntil\b/i;
// Calls that are the owner's even when the park line does not use the owner-only words: taste, naming,
// pricing, spending, brand, sign-off. An unknown owner-worded reason goes to "needs a question", never to a worker.
const TASTE_MONEY_RE = /\b(?:pric\w*|pay\w*|buy\w*|purchas\w*|domain|budget|cost\w*|subscri\w*|licen[cs]e\w*|pick|choose|colou?rs?|logo|brand\w*|design|taste|tier)\b/i;
const AWAITING_LINE_RE = /owner-judgment|awaiting (?:the )?owner|needs the owner|owner (?:call|decision|sign-?off)/i;
const MACHINE_FILING_RE = /^\s*Filed by owner-alert-router\b/i;
const HOLD_TRAITS = ['parked-owner-wording', 'owner-gated-no-question'];

const commentBodies = (issue) => ((issue && issue.comments && issue.comments.nodes) || []).filter(Boolean)
  .slice().sort((a, b) => (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0));

/** Owner-worded lines of a card with no PARKED line, plus the line after each (the ask usually follows the marker). */
function ownerLines(description) {
  // The alert router's standard filing sentence mentions "the Mac-side pass"; that is machine text, not an owner need.
  const lines = String(description || '').split('\n').filter((l) => !MACHINE_FILING_RE.test(l));
  const out = [];
  lines.forEach((l, i) => { if (hd.OWNER_HOLD_PARK_RE.test(l) || AWAITING_LINE_RE.test(l)) out.push(l, lines[i + 1] || ''); });
  return out.join(' ; ');
}

function parkReasons(description) {
  return [...String(description || '').matchAll(PARK_LINES_RE)].map((m) => m[1].trim()).filter(Boolean);
}

/**
 * PURE. Cards whose board row (first match, as board-report counts them) is one of the
 * two hold rows. Selecting by row, not by trait, keeps machine alerts, real blocks, paused
 * cards and cards someone is working out of the sweep: they belong to other rows.
 */
function selectHolds(issues, { now = new Date(), secret = null } = {}) {
  const nowMs = now.getTime();
  const out = [];
  for (const issue of issues || []) {
    if (!issue || !issue.identifier) continue;
    let res;
    try { res = cardTraits(issue, { nowMs, secret }); } catch { continue; }
    const row = CATEGORIES.find((c) => res.traits.has(c.key));
    if (row && HOLD_TRAITS.includes(row.key)) out.push({ issue, reason: res.reason, row: row.key });
  }
  return out;
}

/** The issue as it would look after a release (what the picker will see). */
function releasedView(issue, now = new Date()) {
  const comment = releaseComment(now);
  return {
    ...issue,
    description: unparkDescription(issue.description, `${SWEEP_TAG} ${now.toISOString().slice(0, 10)}`),
    state: issue.state && issue.state.type === 'backlog' ? { name: 'Todo', type: 'unstarted' } : issue.state,
    comments: { nodes: [...commentBodies(issue), { body: comment, createdAt: now.toISOString() }] },
  };
}

function releaseComment(now = new Date()) {
  return `OWNER-CLEARED: Claude decided this is work a worker can do (${SWEEP_TAG} ${now.toISOString().slice(0, 10)}, scripts/owner-hold-sweep.js). `
    + 'Nothing here needs a login, money or a taste call, so it moves to Todo; if a real choice turns up while working it, write a plain DECISION NEEDED question on the card.';
}

// An owner answer in any recorded form: the answer path's "Owner decision (...)" / "ANSWERED by the
// owner" lines, or a session's "OWNER ANSWER: ..." line.
const OWNER_ANSWER_LINE_RE = /^\s*(?:\*\*)?OWNER ANSWER\s*:/im;
/** PURE. answerDeferral() of the card's newest owner answer (description counts as oldest), or null. */
function newestOwnerAnswerDeferral(issue) {
  const isAnswer = (t) => {
    const clean = String(t).replace(/\\([\\`*_{}[\]()#+\-.!<>~|:])/g, '$1');
    return ANSWERED_RE.test(clean) || OWNER_ANSWER_LINE_RE.test(clean);
  };
  const answers = [{ body: issue.description, createdAt: issue.createdAt }, ...commentBodies(issue)]
    .filter((c) => isAnswer(c.body));
  const latest = answers[answers.length - 1];
  return latest ? answerDeferral(latest.body, { now: latest.createdAt }) : null;
}

/**
 * PURE. What to do with one held card -> { action: 'release'|'owner-question'|'leave', why }.
 */
function classifyHold(issue, { now = new Date(), secret = null } = {}) {
  const reasons = parkReasons(issue.description).map((r) => hd.neutralizeParkReason ? hd.neutralizeParkReason(r, now) : r);
  const text = reasons.join(' ; ');
  // A deferral keeps workers off. Once its date arrives, only a new owner question
  // can resume it; a supplied question must never bypass an active or undated hold.
  const deferral = newestOwnerAnswerDeferral(issue);
  if (deferral) {
    const untilMs = Math.max(deferral.untilMs || 0, parseNotBeforeMs(issue.description) || 0);
    const until = untilMs ? new Date(untilMs).toISOString().slice(0, 10) : 'no date';
    return { action: untilMs && untilMs <= now.getTime() ? 'owner-question' : 'leave', why: `owner-deferred (${until})` };
  }
  // Released before and held again: a person or session put the hold back on purpose.
  if (commentBodies(issue).some((c) => SWEPT_COMMENT_RE.test(String(c.body || '')))) {
    return { action: 'owner-question', why: 're-held-after-release' };
  }
  // An owner answer on the card ends the wait the park line names (the answer path writes these lines).
  const answered = ANSWERED_RE.test(String(issue.description || '')) || commentBodies(issue).some((c) => ANSWERED_RE.test(String(c.body || '')));
  // No PARKED line (a gate from the notes alone): read the owner-worded lines of the card itself.
  const body = text || ownerLines(issue.description);
  if (body && !answered) {
    if (text && hd.isAutomationParked(`PARKED: ${text}`)) return { action: 'leave', why: 'machine-park' };
    const owner = body.match(hd.OWNER_ONLY_PARK_RE) || body.match(TASTE_MONEY_RE);
    if (owner) return { action: 'owner-question', why: `owner-only: "${owner[0]}"` };
    const real = body.match(hd.REAL_BLOCK_PARK_RE) || body.match(EVENT_WAIT_RE) || body.replace(OWNER_WORDS_RE, ' ').match(hd.RISKY_ACTION_PARK_RE);
    if (real) return { action: 'leave', why: `real-block: "${real[0]}"` };
  }
  // The real picker decides whether a worker could take it once released.
  const view = releasedView(issue, now);
  const after = cardTraits(view, { nowMs: now.getTime(), secret });
  if (after.traits.has('ready')) return { action: 'release', why: text ? 'park reason names no owner-only need' : 'gate came from stale wording' };
  return { action: 'leave', why: `still-held-after-release: ${after.reason}` };
}

const PRIORITY_RANK = (p) => (Number.isInteger(p) && p > 0 ? p : 5);
const num = (id) => Number(String(id).replace(/\D+/g, '')) || 0;

/** A question text is acceptable only if the owner emailer would read it as one. */
function validQuestion(identifier, text) {
  const t = String(text || '').trim();
  return /^DECISION NEEDED:/m.test(t) && findOwnerDecisions([{ identifier, description: t }]).length === 1;
}

/**
 * PURE. The whole plan. `questions` maps BRO-N -> a full "DECISION NEEDED: ..." block
 * someone wrote for that card. Releases are capped (highest priority first, then oldest);
 * owner questions are capped per run (the run is daily).
 */
function planSweep(issues, { now = new Date(), secret = null, releaseCap = DEFAULT_RELEASE_CAP, questionCap = DEFAULT_QUESTION_CAP, questions = {} } = {}) {
  const held = selectHolds(issues, { now, secret })
    .map(({ issue, reason }) => ({ issue, reason, ...classifyHold(issue, { now, secret }) }))
    .sort((a, b) => PRIORITY_RANK(a.issue.priority) - PRIORITY_RANK(b.issue.priority) || num(a.issue.identifier) - num(b.issue.identifier));
  const plan = { releases: [], questions: [], needsQuestion: [], leave: [], deferred: [], held: held.length };
  for (const h of held) {
    const id = h.issue.identifier;
    const row = { identifier: id, title: h.issue.title, priority: h.issue.priority, state: h.issue.state && h.issue.state.name, why: h.why };
    const q = questions[id];
    // A supplied question can replace a release, but cannot override a hold.
    if (q && h.action === 'release') {
      if (!validQuestion(id, q)) plan.needsQuestion.push({ ...row, why: `${row.why}; supplied question is not a valid DECISION NEEDED block` });
      else if (plan.questions.length >= questionCap) plan.deferred.push({ ...row, why: 'question-cap' });
      else plan.questions.push({ ...row, why: 'question supplied', question: String(q).trim() });
    } else if (h.action === 'release') {
      if (plan.releases.length >= releaseCap) plan.deferred.push({ ...row, why: 'release-cap' });
      else plan.releases.push(row);
    } else if (h.action === 'owner-question') {
      if (!q) plan.needsQuestion.push(row);
      else if (!validQuestion(id, q)) plan.needsQuestion.push({ ...row, why: `${row.why}; supplied question is not a valid DECISION NEEDED block` });
      else if (plan.questions.length >= questionCap) plan.deferred.push({ ...row, why: 'question-cap' });
      else plan.questions.push({ ...row, question: String(q).trim() });
    } else plan.leave.push(row);
  }
  return plan;
}

// Lines a consent or answer gate reads. A model-drafted question must never carry one:
// pasted into the description it would read as the owner's answer or approval.
// Uppercase marker tokens are case-sensitive (prose like "Parked cards wait" or
// "Owner-facing copy" stays legal); phrases any gate reads are case-insensitive anywhere.
const LINE_LEAD = String.raw`^[ \t]*(?:(?:[-*+>]|\d+[.)])[ \t]*)?(?:\*\*|__)?[ \t]*`;
const CONSENT_MARKER_RE = new RegExp(`${LINE_LEAD}(?:OWNER-[A-Z][A-Z-]*|DEFAULT-APPLIED|APPROVED|VISUAL-OK|UNPARKED|PARKED|ANSWERED)\\b`, 'm');
const CONSENT_PHRASE_RE = /answered by the owner|owner (?:approved|answered|said yes|agreed|cleared)|not an owner decision|owner gate removed|owner approval/i;
const MODEL_QUESTION_MAX = 1500;
// The gates' own regexes (several are case-insensitive): a model question matching any of
// them is rejected, so the sanitizer can never drift behind a gate that reads the text.
const GATE_READER_RES = [
  hd.OWNER_CLEAR_COMMENT_RE, hd.OWNER_ANSWERED_COMMENT_RE, hd.PARKED_SENTINEL_RE, ANSWERED_RE,
  new RegExp(PARK_LINES_RE.source, PARK_LINES_RE.flags.replace('g', '')),
].filter(Boolean);
const matchesGateReader = (t) => GATE_READER_RES.some((re) => re.test(t));

/**
 * PURE. Clean a model-drafted DECISION NEEDED block (BRO-7139 Step 4). Model text is
 * untrusted: control characters go, @mentions are defused, length is capped, and any
 * consent/answer marker rejects the whole question (never forge consent).
 * Returns { ok: true, text } or { ok: false, why }.
 */
function sanitizeModelQuestion(identifier, text) {
  let t = String(text || '').replace(/\r\n?|[\u0085\u2028\u2029]/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/g, '').trim();
  if (!t) return { ok: false, why: 'empty' };
  if (t.length > MODEL_QUESTION_MAX) return { ok: false, why: 'too long' };
  if (CONSENT_MARKER_RE.test(t) || CONSENT_PHRASE_RE.test(t) || matchesGateReader(t)) return { ok: false, why: 'carries a consent or answer marker' };
  t = t.replace(/(^|[^\w`])@(?=[\w-])/g, '$1');
  if (!validQuestion(identifier, t)) return { ok: false, why: 'not a valid DECISION NEEDED block' };
  return { ok: true, text: t };
}

/**
 * PURE. Report-only view of model-drafted questions (BRO-7139 Step 4): which held cards
 * the sweep would ask about if these were accepted. A model question only fills a card the
 * classifier already marks owner-question with no hand-written question; it never
 * overrides a release (that override is for questions a person wrote after reading the card).
 */
function planModelQuestions(plan, modelQuestions = {}) {
  const out = { wouldAsk: [], rejected: [], notHeld: [] };
  const needs = new Map(plan.needsQuestion.map((r) => [r.identifier, r]));
  for (const [id, raw] of Object.entries(modelQuestions || {})) {
    const row = needs.get(id);
    if (!row) { out.notHeld.push({ identifier: id }); continue; }
    const s = sanitizeModelQuestion(id, raw);
    if (s.ok) out.wouldAsk.push({ ...row, question: s.text, source: 'model' });
    else out.rejected.push({ ...row, why: s.why });
  }
  return out;
}

// BRO-8796: cards parked on a password, money or the owner's devices ("Needs a password, money or
// your devices" row) get one templated keep-or-close question each, at most REAL_BLOCK_QUESTION_CAP a day.
// The question moves the card into "Waiting on your answer", so the next run does not ask it again.
// BRO-9096: OFF by default (cap 0). The owner rule of 2026-12-07 (docs/owner-escalation.md, class C) says a
// machine-written keep-or-close question should not exist, and on 2026-12-09 the owner said these asks give
// them nothing to act on. The cards stay on the board's "Needs a password, money or your own accounts" row.
// --real-block-cap N still turns it on for one run.
const REAL_BLOCK_ROW = 'parked-real-block';
const REAL_BLOCK_QUESTION_CAP = 0;
const REAL_BLOCK_TAG = 'BRO-8796 real-block question';
const CLAIM_FRESH_MS = 6 * 3600000;
const CLAIM_RE = /^\s*Claimed by\b/i;

/** PURE. The keep-or-close DECISION NEEDED block for one real-block card, or null when it would not pass the gates. */
function realBlockQuestion(issue, { env = process.env } = {}) {
  const reason = parkReasons(issue.description).join('; ').replace(/\(?https?:\/\/\S*/g, '').replace(/[\\*_`\[\]<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 180);
  // BRO-8930: keep-or-close is only the owner's when the park itself names an owner category (money, an
  // email, their own account ...). Mac-only or credential parks go to the Mac lane or access queue instead.
  const gate = require('./owner-escalation-gate.js');
  const owns = gate.checkOwnerAsk({ question: reason }, { env });
  const category = owns.owner && gate.CATEGORIES.includes(owns.category) ? owns.category : null;
  if (!category && gate.enforced(env) && env.OWNER_ESCALATION_GATE_DISABLED !== '1') return null;
  const title = String(issue.title || issue.identifier).replace(/["\n]/g, ' ').trim().slice(0, 90);
  const text = [
    // person-hold-ok: sweeps holds already gated to owner categories (owner-escalation-gate) and asks to close them
    `DECISION NEEDED: Keep "${title}" waiting for you, or close it?`,
    `Why this is your call: it waits on something only you can give${reason ? ` (${reason})` : ''}.`,
    'Option A - keep it: it stays parked until you do that step / it keeps sitting on the board.',
    'Option B - close it: the board gets lighter / the work is dropped (you can reopen it in Linear).',
    'My recommendation: A if you plan to do the step this month, otherwise B.',
    'Default: it stays parked.',
    ...(category ? [`Owner call: ${category}`] : []),
  ].join('\n');
  const s = sanitizeModelQuestion(issue.identifier, text);
  return s.ok ? s.text : null;
}

/**
 * PURE. Up to `cap` real-block cards to ask about: highest priority first, then oldest. Skips started
 * cards, cards claimed in the last 6h, cards with more than 99 comments (the claim may be hidden) and
 * cards this sweep asked before (someone removed the question: do not nag).
 */
function planRealBlockQuestions(issues, { now = new Date(), secret = null, cap = REAL_BLOCK_QUESTION_CAP, env = process.env } = {}) {
  const nowMs = now.getTime();
  const out = { questions: [], skipped: [], deferred: [] };
  const rows = [];
  for (const issue of issues || []) {
    if (!issue || !issue.identifier) continue;
    let res;
    try { res = cardTraits(issue, { nowMs, secret }); } catch { continue; }
    const row = CATEGORIES.find((c) => res.traits.has(c.key));
    if (row && row.key === REAL_BLOCK_ROW) rows.push(issue);
  }
  rows.sort((a, b) => PRIORITY_RANK(a.priority) - PRIORITY_RANK(b.priority) || num(a.identifier) - num(b.identifier));
  for (const issue of rows) {
    const row = { identifier: issue.identifier, title: issue.title, priority: issue.priority, state: issue.state && issue.state.name };
    const comments = commentBodies(issue);
    const claim = comments.filter((c) => CLAIM_RE.test(String(c.body || ''))).pop();
    let why = null;
    if (newestOwnerAnswerDeferral(issue) && classifyHold(issue, { now, secret }).action === 'leave') why = 'owner-deferred';
    else if (issue.state && issue.state.type === 'started') why = 'started';
    else if (comments.length >= 100) why = 'comments-capped';
    else if (claim && nowMs - (Date.parse(claim.createdAt) || 0) < CLAIM_FRESH_MS) why = 'claimed-recently';
    else if (comments.some((c) => String(c.body || '').includes(REAL_BLOCK_TAG))) why = 'asked-before';
    if (why) { out.skipped.push({ ...row, why }); continue; }
    const question = realBlockQuestion(issue, { env });
    if (!question) { out.skipped.push({ ...row, why: 'question-rejected' }); continue; }
    // Only ask when the question lands the card in "Waiting on your answer" (the owner email reads that row).
    const asked = { ...issue, description: withQuestion(issue.description, question) };
    let lands = false;
    try { lands = cardTraits(asked, { nowMs, secret }).traits.has('waiting-owner'); } catch { lands = false; }
    if (!lands) { out.skipped.push({ ...row, why: 'question-would-not-reach-owner' }); continue; }
    if (out.questions.length >= cap) { out.deferred.push({ ...row, why: 'real-block-cap' }); continue; }
    out.questions.push({ ...row, why: 'real-block keep-or-close', question });
  }
  return out;
}

/** Description with the question appended (and the old gate wording left as is). */
function withQuestion(description, question) {
  return `${String(description || '').trimEnd()}\n\n${String(question).trim()}\n`;
}

module.exports = {
  SWEEP_TAG, DEFAULT_RELEASE_CAP, DEFAULT_QUESTION_CAP, SWEPT_COMMENT_RE,
  selectHolds, classifyHold, newestOwnerAnswerDeferral, planSweep, releasedView, releaseComment, validQuestion, withQuestion,
  sanitizeModelQuestion, planModelQuestions, CONSENT_MARKER_RE, CONSENT_PHRASE_RE,
  REAL_BLOCK_QUESTION_CAP, REAL_BLOCK_TAG, realBlockQuestion, planRealBlockQuestions,
};
