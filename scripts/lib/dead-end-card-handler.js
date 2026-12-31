'use strict';
/**
 * dead-end-card-handler.js (BRO-8498). Two board states had no automated next step:
 *
 *  1. A card the cloud picker skips as 'paused-repeatedly' (cloud-worker-pick MAX_PAUSES): three
 *     worker pauses with nobody answering keeps it out of every pick, forever. Measured live
 *     2026-11-29: 51 cards, 38 Paused 15-40 days. This gives each ONE of two outcomes:
 *       - park with a reason, when the last pause report names a blocker no worker can lift (a
 *         written decision, the Mac or a credential the cloud lacks, paid spend). The reason is a
 *         PARKED: line, so the board files the card under its parked-* row (owner-hold-sweep takes
 *         the decision ones) instead of a silent "Paused";
 *       - re-scope, once: a comment (not a machine comment, so the picker reads it as an answer and
 *         the card re-enters the pick after the usual cooldown) telling the next worker to take the
 *         smallest finishable slice and split the rest into cards. A second paused-repeatedly after
 *         that comment parks the card ('no-progress'), so there is no loop.
 *  2. A card that claims to be finished but has no runnable acceptance command (stuck-card-closer
 *     'no-evidence', or the recheck's DROPPED rows). When its own Outcome names the test it landed
 *     (a CLASS-GUARD:/PREVENTION: line naming an existing test file) that file becomes a safe-form
 *     VERIFY comment, which the daily closer then runs through the Done gate. The rest are listed in
 *     one close-out batch card for a worker.
 *
 * Everything here is pure (CLAUDE.md rule 15); scripts/handle-dead-end-cards.js does the I/O.
 */

const pick = require('./cloud-worker-pick.js');
const hd = require('./headless-dispatchability.js');
const { parseSessionReportStatus } = require('./linear-session-reporting.js');
const { evaluateVerifiability } = require('./verify-gate.js');
const { MAC_SPECIFIC_RE } = require('./mac-only-marker.js');
const { extractPrRef } = require('./linear-pr-evidence.js');
const { isMergedDeployedChecked } = require('./done-semantics-gate.js');
const { evidenceForDone } = require('./linear-done-gate.js');
const { releaseRunId } = require('./release-run-evidence.js');
const { extractEvidenceRefs } = require('./done-evidence-verify.js');
const { completionBypassedDoneGate } = require('./linear-dead-completion-source.js');

const DAY_MS = 24 * 3600 * 1000;
const PARK_MARKER = '[dead-end-handler BRO-8498]';
const RESCOPE_MARKER = 'RE-SCOPE (dead-end handler, BRO-8498)';
const VERIFY_MARKER = 'Derived by the dead-end handler (BRO-8498)';
const BATCH_TITLE_PREFIX = 'Close-out batch:';
const SELF_TEST_TITLE_RE = /^LIVE-API TEST \(ignore, auto-closes\)/;
const BATCHED_MARKER = 'Listed in a close-out batch (dead-end handler, BRO-8498)';
const RETRACTED_RE = /^[\t ]*VERIFY:[\t ]*retracted[\t ]*\r?$/im;
const MAX_PARKS_PER_RUN = 10;
const MAX_RESCOPES_PER_RUN = 3;
const MAX_VERIFY_PER_RUN = 10;

// Blocker wording in a worker's pause report. Conservative on purpose: unsure means re-scope.
const { findDecisionQuestion } = require('./decision-card-parse.js');
const MAX_SURFACE_PER_RUN = 10;

// A pause report holds a written question when it has a "DECISION NEEDED:" marker. Whether that
// question is really the owner's is a separate test (isOwnerCall): a technical or recoverable
// question goes back to a worker as a re-scope, not to the owner's list.
const LABEL_SPLIT_RE = /\s+(?=(?:Why (?:this is )?(?:your|the owner['\u2019]s) call:|Option [A-D]\b[^:\n]{0,60}:|My recommendation:|Default:))/;
const OWNER_CALL_RES = [
  /\b(?:spend|paid|budget|dollars?|billing|credits?)\b|\$\d|\bSERP queries\b/i, // money
  /\bservice[ _-]?role\b|\bsecrets?\b|\bapi keys?\b|\bcredentials?\b|\bpasswords?\b|\b(?:service|private) keys?\b/i, // credentials
  /\b(?:vercel|supabase)\s+production\b|\bagainst production\b|\bproduction (?:data|database|writes?)\b/i, // production writes
  /\b(?:emails?|newsletter|publish|public (?:repo|post|announcement)|press release|tweet)\b/i, // real people, public
  /\bstanding rule\b|\bpolicy\b|\bproduct (?:call|direction)\b|\btaste\b|\bbranding\b/i, // policy, taste
];
const IRREVERSIBLE_RE = /\birreversible\b|cannot be undone|\bforce-?push\b|filter-repo|\bpermanently\b|\bnot recoverable\b|\bunrecoverable\b/i;
const RECOVERABLE_RE = /git history keeps|(?<!\bnot |\bnon-?|\bun)\brecoverable\b|(?<!\bnot )can be (?:restored|re-?created|reverted)|(?<!\bnot )\bbacked up\b/i;

/** PURE. The written decision in a pause report as {question, why, options[], recommendation, defaultText}, or null. */
function extractDecisionBlock(body) {
  const t = String(body || '').replace(/\r\n?/g, '\n');
  const m = /DECISION NEEDED:[ \t]*/.exec(t);
  if (!m) return null;
  const flat = t.slice(m.index + m[0].length).replace(/\s*\n\s*/g, ' ').trim();
  const parts = flat.split(LABEL_SPLIT_RE).map((x) => x.trim()).filter(Boolean);
  if (!parts.length) return null;
  const out = { question: parts[0].replace(/\s+(?:Why|Default)\b.*$/, '').trim(), why: null, options: [], recommendation: null, defaultText: null };
  for (const part of parts.slice(1)) {
    let mm;
    if ((mm = /^Why (?:this is )?(?:your|the owner['\u2019]s) call:\s*(.*)$/i.exec(part))) out.why = mm[1];
    else if ((mm = /^Option ([A-D])\b[\s,:-]*(.*)$/i.exec(part))) out.options.push({ key: mm[1].toUpperCase(), text: mm[2] });
    else if ((mm = /^My recommendation:\s*(.*)$/i.exec(part))) out.recommendation = mm[1];
    else if ((mm = /^Default:\s*(.*)$/i.exec(part))) out.defaultText = mm[1].replace(/(\.)\s+[A-Z][\s\S]*$/, '$1');
  }
  if (out.question.length < 8 || /^<.*>$/.test(out.question)) return null;
  return out;
}

/** PURE. The block as lines in the shape the board and the owner email read (one DECISION NEEDED: line first). */
function formatDecisionBlock(block) {
  const c = (x, n = 400) => String(x || '').replace(/\s+/g, ' ').trim().slice(0, n);
  // person-hold-ok: reformats an existing ask only after isOwnerOnlyQuestion passes (money, secret, real-person message, irreversible)
  const lines = [`DECISION NEEDED: ${c(block.question, 300)}`];
  if (block.why) lines.push(`Why this is your call: ${c(block.why)}`);
  for (const o of block.options) lines.push(`Option ${o.key}: ${c(o.text)}`);
  if (block.recommendation) lines.push(`My recommendation: ${c(block.recommendation)}`);
  if (block.defaultText) lines.push(`Default: ${c(block.defaultText, 200)}`);
  return lines.join('\n');
}

/**
 * PURE. Is the written question one only the owner can answer: money, a credential or secret, a
 * production write, a public or real-person message, a standing rule or taste call, or an
 * irreversible step nothing can restore. A technical or recoverable question is not.
 */
function isOwnerCall(text) {
  const t = String(text || '');
  if (OWNER_CALL_RES.some((re) => re.test(t))) return true;
  return IRREVERSIBLE_RE.test(t) && !RECOVERABLE_RE.test(t);
}

// BRO-8925: Mac work and missing credentials used to be one 'cloud-cannot' park, which the board counted
// as the owner's ("needs a password, money or your devices"). Mac work is not the owner's: it gets a
// MAC-ONLY line (the Mac lane, mac-only-marker.js) instead of a PARKED line.
const MAC_CANNOT_RE = /only exists? on the mac|needs the mac|mac drain|mac-only|private ~\/\.claude|~\/\.claude\/hooks|is mac-local/i;
const CLOUD_CANNOT_RE = /absent (?:in|from) (?:the )?cloud|not in this repo|not attached to cloud|(?:cloud|this) (?:session|container|lane|worker)s? (?:has|have) no (?:scraper |api )?(?:credentials|keys)|no scraper (?:credentials|keys)|scraper keys absent|cannot be listed (?:here|from cloud)/i;
const PAID_RE = /bulk (?:paid|scraper)|paid (?:scrape|scraper|dispatch(?:es)?|supply|fetch)|hundreds of dollars|\bSERP lookups\b|max[_-]cost|budget (?:block|cap)/i;

// Words chosen so board-categories files each park under the right row and so
// hd.isAutomationParked (a filer's machine line, auto-unparked after 3 days) never matches.
// decision -> parked-owner-wording (owner-hold-sweep); Mac/credential/spend -> parked-real-block.
// No "owner" in the text: that is owner-hold wording and would be released as worker work.
const PARK_TEXT = Object.freeze({
  decision: 'Waits on a written decision (see the DECISION NEEDED in its last pause report).',
  'cloud-cannot': 'Needs a credential the cloud workers lack (see its last pause report).',
  mac: 'Needs the Mac Studio, which the cloud workers cannot reach (see its last pause report).',
  'paid-spend': 'Needs paid spend beyond a worker budget (see its last pause report).',
  // BRO-10187: this used to say a person has to split or close it, and none ever did (BRO-8432, the failing-jobs
  // row, sat there while the digest listed it). parked-work-judge.js lifts the line, capped, when work is left.
  'no-progress': 'Paused again after a re-scope. The daily parked-work check gives it back to a worker while its problem is still seen.',
});
/** The park line above, old wording or new, in a description with Linear's escapes removed. */
const NO_PROGRESS_LINE_RE = /^\s*PARKED:\s*\[dead-end-handler BRO-8498\]\s*Paused again after a re-scope\b.*$/m;

function sortedComments(comments) {
  return (Array.isArray(comments) ? comments : [])
    .filter((c) => c && Number.isFinite(Date.parse(c.createdAt)))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)); // newest first
}

// Linear stores markdown with backslash escapes ("\\[dead-end-handler BRO-8498\\]"), so every read of the
// park line goes through this first. Missing it made the live cards look unparked.
const unescapeMd = (t) => String(t || '').replace(/\\([\\`*_{}[\]()#+\-.!])/g, '$1');
const hasParkMarker = (description) => unescapeMd(description).includes(PARK_MARKER);

/** The newest pause report that holds a written decision, as a block, or null. */
function surfaceableBlock(comments) {
  for (const c of sortedComments(comments)) {
    if (parseSessionReportStatus(c.body) !== 'paused') continue;
    const b = extractDecisionBlock(c.body);
    // Only a block the board will actually list: an owner call, and a question findDecisionQuestion accepts.
    if (b && isOwnerCall(formatDecisionBlock(b)) && findDecisionQuestion(formatDecisionBlock(b))) return b;
  }
  return null;
}

const isRescope = (c) => String((c && c.body) || '').trimStart().startsWith(RESCOPE_MARKER);

/** PURE. The Mac-only thing a text names (mac-only-marker MAC_SPECIFIC_RE), or ''. */
function macTermIn(text) {
  const m = MAC_SPECIFIC_RE.exec(unescapeMd(text));
  return m ? m[0] : '';
}

/** PURE. 'decision' | 'mac' | 'cloud-cannot' | 'paid-spend' | null for the text of a pause report. */
function classifyBlocker(reportBody) {
  const t = unescapeMd(reportBody);
  const block = extractDecisionBlock(t);
  if (block && isOwnerCall(formatDecisionBlock(block))) return 'decision';
  // BRO-9993: the Mac lane only takes a card naming something only the Mac has (macLaneVerdict). A bare
  // "needs the Mac" falls through to a re-scope, so a cloud worker looks first.
  if (MAC_CANNOT_RE.test(t) && macTermIn(t)) return 'mac';
  if (CLOUD_CANNOT_RE.test(t)) return 'cloud-cannot';
  if (PAID_RE.test(t)) return 'paid-spend';
  return null;
}

/**
 * PURE. What to do with one open card that may be paused-repeatedly.
 * @param {{identifier:string, priority?:number, description?:string, state?:{type?:string,name?:string}}} issue
 * @param {Array<{body:string, createdAt:string}>} comments
 * @returns {{action:'park'|'rescope'|'leave', kind?:string, reason?:string, pauses?:number, lastPause?:string}}
 */
function decidePaused({ issue, comments, nowMs = Date.now() } = {}) {
  const leave = (reason) => ({ action: 'leave', reason });
  if (!issue) return leave('no-issue');
  const description = unescapeMd(issue.description);
  if (hasParkMarker(description)) {
    if (description.includes(PARK_TEXT.decision) && !findDecisionQuestion(description)) {
      const block = surfaceableBlock(comments);
      if (block) return { action: 'surface', kind: 'decision', block };
    }
    return leave('already-parked');
  }
  // Someone else's PARKED hold (not the filer's machine line) already says why it waits.
  if (hd.parkReasons(description).some((r, i) => !hd.isMachineParkLine(r, i))) return leave('has-park-hold');
  const all = sortedComments(comments);
  // The picker's own view of the card: this handler's re-scope comment removed, so the rule that
  // trips (MAX_PAUSES with nobody answering) is evaluated exactly as the picker evaluates it.
  const withoutRescope = all.filter((c) => !isRescope(c));
  const why = pick.pausedHistorySkipReason(withoutRescope, nowMs, { priority: issue.priority, pausedBacklog: pick.isPausedBacklog ? pick.isPausedBacklog({ ...issue, comments: { nodes: all } }) : false });
  if (why !== 'paused-repeatedly') return leave(why || 'not-paused-repeatedly');
  const pauses = withoutRescope.filter((c) => parseSessionReportStatus(c.body) === 'paused');
  const newest = pauses[0];
  const rescope = all.find(isRescope);
  const info = { pauses: pauses.length, lastPause: newest.createdAt };
  if (rescope) {
    // Re-scoped after the newest pause: the card is waiting for a worker to take the slice.
    if (Date.parse(rescope.createdAt) > Date.parse(newest.createdAt)) return leave('rescope-pending');
    // A Mac blocker named after the re-scope goes to the Mac lane, not to a 'no-progress' park.
    // A Mac-only thing named after the re-scope goes to the Mac lane. Without one the Mac would refuse the
    // card and every cloud picker skips it, so it stays a visible 'no-progress' park.
    if (classifyBlocker(newest.body) === 'mac') return { action: 'park', kind: 'mac', macTerm: macTermIn(newest.body), ...info };
    return { action: 'park', kind: 'no-progress', ...info };
  }
  const kind = classifyBlocker(newest.body);
  if (kind) return { action: 'park', kind, ...info, ...(kind === 'decision' ? { block: extractDecisionBlock(newest.body) } : {}), ...(kind === 'mac' ? { macTerm: macTermIn(newest.body) } : {}) };
  return { action: 'rescope', kind: 'rescope', ...info };
}

/** BRO-8925: a 'mac' park is not a park: the card goes to Todo with the mac-only label for the Mac lane. */
function parkGoesToMacLane(kind) { return kind === 'mac'; }

function parkLine(kind, macTerm) {
  // A MAC-ONLY line, not a PARKED one: the cloud picker skips it and the Mac lane takes it (BRO-8925).
  if (kind === 'mac') return `MAC-ONLY: ${PARK_MARKER} ${PARK_TEXT.mac}${macTerm ? ` Mac-only: ${macTerm}.` : ''}`;
  return `PARKED: ${PARK_MARKER} ${PARK_TEXT[kind]} Remove this line once that is settled to reopen it.`;
}

/** PURE. The description with the park line first. */
function parkedDescription(description, kind, block, macTerm) {
  // BRO-9993: the filer's machine PARKED line would make the Mac drain refuse the card. Rewritten, not
  // removed, so the filer's dedup marker survives. A person's PARKED line is left alone.
  let body = String(description || '');
  if (kind === 'mac') {
    let index = 0;
    body = body.replace(/^(\s*(?:[-*>]\s*)?)\**PARKED\**\s*:(.*)$/gim, (line, lead, reason) => (
      hd.isMachineParkLine(unescapeMd(reason), index++) ? `${lead}UNPARKED (BRO-9993 mac hand-off):${reason}` : line));
  }
  const q = kind === 'decision' && block ? `\n\n${formatDecisionBlock(block)}` : '';
  return `${parkLine(kind, macTerm)}${q}\n\n${body}`.trimEnd();
}

/**
 * PURE. A decision park made before the question was written into the description: put the block
 * under the park line so the owner's "Waiting on your answer" list can show it. Idempotent.
 */
function surfacedDescription(description, block) {
  const raw = String(description || '');
  if (!block || findDecisionQuestion(unescapeMd(raw))) return raw;
  // Edit the stored text as it is (it carries Linear's escapes); only the park line is located unescaped.
  const lines = raw.split('\n');
  const i = lines.findIndex((l) => unescapeMd(l).includes(PARK_MARKER));
  if (i < 0) return raw;
  lines.splice(i + 1, 0, '', formatDecisionBlock(block));
  return lines.join('\n');
}

function excerpt(body, max = 400) {
  return String(body || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** PURE. The comment that goes with a park. */
function buildParkComment({ kind, pauses, lastPauseBody }) {
  return [
    `${PARK_MARKER} Parked after ${pauses} worker pauses with no answer (${kind}).`,
    '',
    PARK_TEXT[kind],
    `Last pause report: "${excerpt(lastPauseBody)}"`,
    '',
    'The cloud workers had stopped picking this card up on their own, so it now says why in its description. Remove that line once it is settled to reopen it.',
  ].join('\n');
}

/** PURE. The one-time re-scope comment. Starts with RESCOPE_MARKER, which is not a machine comment. */
function buildRescopeComment({ pauses, lastPauseBody }) {
  return [
    `${RESCOPE_MARKER}: this card was paused ${pauses} times and the picker had stopped taking it.`,
    '',
    `Last pause report: "${excerpt(lastPauseBody)}"`,
    '',
    'Next worker: do not restart the whole card. Take the one smallest piece that can be finished and landed in a single session. File each remaining piece as its own card (`node scripts/linear-brain.js create "<title>" --dispatch --notes "..."`, or `--park "<the real blocker>"` when it needs something a worker lacks), then close this card with PR-EVIDENCE for what landed. If nothing is left a worker can do, report it paused with the blocker named in the first line.',
    'This re-scope happens once per card. If it pauses again it is parked with its reason.',
  ].join('\n');
}

/**
 * PURE. Plan a run over open cards. Parks and re-scopes are capped; P0/P1 first, then oldest pause.
 * @returns {{counts:object, actions:Array, deferred:number}}
 */
function planPaused(issues, nowMs = Date.now(), caps = {}) {
  const maxPark = caps.maxPark ?? MAX_PARKS_PER_RUN;
  const maxRescope = caps.maxRescope ?? MAX_RESCOPES_PER_RUN;
  const maxSurface = caps.maxSurface ?? MAX_SURFACE_PER_RUN;
  const counts = {};
  const candidates = [];
  for (const issue of issues || []) {
    const comments = issue.comments && issue.comments.nodes ? issue.comments.nodes : issue.comments;
    const d = decidePaused({ issue, comments, nowMs });
    const key = d.action === 'leave' ? `leave:${d.reason}` : `${d.action}:${d.kind}`;
    counts[key] = (counts[key] || 0) + 1;
    if (d.action === 'leave') continue;
    const newest = sortedComments(comments).find((c) => !isRescope(c) && parseSessionReportStatus(c.body) === 'paused');
    candidates.push({ issue, ...d, lastPauseBody: newest ? newest.body : '' });
  }
  const rank = (a) => (Number(a.issue.priority) >= 1 && Number(a.issue.priority) <= 2 ? 0 : 1);
  candidates.sort((a, b) => rank(a) - rank(b) || Date.parse(a.lastPause) - Date.parse(b.lastPause));
  let parks = 0; let rescopes = 0; let surfaces = 0; let deferred = 0;
  const actions = [];
  for (const c of candidates) {
    if (c.action === 'surface') { if (surfaces >= maxSurface) { deferred++; continue; } surfaces++; }
    else if (c.action === 'park') { if (parks >= maxPark) { deferred++; continue; } parks++; } else { if (rescopes >= maxRescope) { deferred++; continue; } rescopes++; }
    actions.push(c);
  }
  return { counts, actions, deferred };
}

// ---- population 2: finished-looking cards with no runnable check --------------------------------

const GUARD_LINE_RE = /^\s*(?:[-*>]\s*)?\**(?:CLASS-GUARD|PREVENTION)\**\s*:\s*`?([^\s`]+\.test\.(?:mjs|cjs|js))`?/gim;

/**
 * PURE. A safe-form VERIFY from the card's own Outcome: the test file a CLASS-GUARD:/PREVENTION: line
 * names, when that file exists on main. Nothing else is guessed (a file merely mentioned in prose can
 * pass without proving the fix). The Done gate and the recheck still run the command.
 * @param {{description?:string, comments?:Array<{body:string,createdAt?:string}>}} card
 * @param {(relPath:string)=>boolean} fileExists
 * @returns {{cmd:string, path:string}|null}
 */
function deriveVerifyFromOutcome(card, fileExists) {
  const texts = sortedComments(card && card.comments).map((c) => String(c.body || '')); // newest first
  texts.push(String((card && card.description) || ''));
  // A person who retracted the check (verify-gate: VERIFY: retracted) said no test proves this card.
  if (texts.some((t) => RETRACTED_RE.test(t))) return null;
  for (const text of texts) {
    const matches = [...text.matchAll(GUARD_LINE_RE)].map((m) => m[1].replace(/^\.\//, ''));
    for (const p of matches.reverse()) {
      if (!/^(?:scripts|tests)\//.test(p) || p.includes('..')) continue;
      if (!fileExists(p)) continue;
      const cmd = `node --test ${p}`;
      const v = evaluateVerifiability(`VERIFY: ${cmd}`, []);
      if (v.armed && v.cmd === cmd) return { cmd, path: p };
    }
  }
  return null;
}

/** PURE. The comment that arms a derived VERIFY. */
function buildVerifyComment({ cmd }) {
  return `VERIFY: ${cmd}\n\n${VERIFY_MARKER} from the CLASS-GUARD/PREVENTION line in this card's Outcome. The daily closer runs it through the Done gate.`;
}

/**
 * PURE. Did this Done card close with something the Done gate accepts, or by a --force with a written reason?
 * BRO-9087: 24 cards were listed in close-out batches BRO-8501/8975/9084/10407 as having nothing the gate can
 * verify. 15 had PR-EVIDENCE, 5 a forced close with its reason, 1 a release run, 3 were self-tests. This file kept
 * its own list of accepted proof, so each kind it lacked filed another batch. It now asks the gate. The release
 * verifier is answered yes because the real one ran at the close.
 * @param {{title?:string, description?:string, completedAt?:string, comments?:Array<{body:string,createdAt?:string}>}} card
 */
function closedWithProof(card) {
  if (!card) return false;
  // Oldest first, like the gate: the last PR-EVIDENCE line wins, so a later retraction counts.
  const comments = sortedComments(card.comments).reverse().map((c) => ({ ...c, body: unescapeMd(c.body) }));
  const text = (c) => (c ? c.body : '');
  // 'merged deployed checked' with no commit or PR named is a claim the real verifier refuses.
  const namesLandedWork = (prRef) => {
    const refs = extractEvidenceRefs(prRef.body);
    return refs.commits.length + refs.prs.length + refs.foreign.length > 0;
  };
  // A PR-EVIDENCE line posted after the close (added by a worker, or a retraction) has the last word.
  const closedMs = Date.parse(card.completedAt || '');
  const isLater = (c) => Date.parse(c.createdAt) > closedMs;
  const provenByPr = (prRef) => isMergedDeployedChecked(prRef) && namesLandedWork(prRef);
  const later = extractPrRef(comments.filter(isLater).map(text).join('\n'));
  if (later) return provenByPr(later);
  if (completionBypassedDoneGate({ completedAt: card.completedAt, comments: { nodes: comments } }, { forcedOnly: true })) return true;
  // Settled here, in time order, because picking the release comment below would put it after a newer retraction.
  const pr = extractPrRef([unescapeMd(card.description), ...comments.map(text)].join('\n'));
  if (pr) return provenByPr(pr);
  // The gate reads release evidence from the closing comment only. Another comment can land between that one and
  // the state move, so the closing comment is the newest one citing a run, else the newest one before the close.
  const upTo = comments.filter((c) => !isLater(c));
  const closing = upTo.findLast((c) => releaseRunId(c.body)) || upTo[upTo.length - 1];
  const result = evidenceForDone({
    targetStateType: 'completed',
    title: card.title,
    description: unescapeMd(card.description),
    existingComments: upTo.filter((c) => c !== closing).map(text),
    commentText: text(closing),
    verifyReleaseRun: () => ({ allowed: true, reason: 'checked at close' }),
  });
  // Cards with a live VERIFY never get here, so a command found now was retracted after the close.
  return result.allowed === true && !result.cmd;
}

/**
 * PURE. Sort cards that have no armed check into derivable (comment a VERIFY) and underivable.
 * Cards that already carry a derived-VERIFY comment or a batch marker are skipped. A Done card closed
 * with proof still gets a derived VERIFY when its Outcome names a guard test (a recheck command is
 * worth adding), but it is never batched: the Done gate already had proof for it (BRO-9087).
 * @param {Array<{identifier:string,title?:string,description?:string,comments?:Array}>} cards
 */
function planCloseOut(cards, fileExists, caps = {}) {
  const maxVerify = caps.maxVerify ?? MAX_VERIFY_PER_RUN;
  // Only the Done population: those cards already cleared the Done gate on that evidence. An In Review card here
  // was rejected as 'no-evidence' by the closer, so an evidence line must not hide it (BRO-9087 review).
  const skipProven = caps.skipProven === true;
  const derive = []; const underivable = []; let skipped = 0; let hasEvidence = 0;
  for (const card of cards || []) {
    const comments = Array.isArray(card.comments) ? card.comments : [];
    if (comments.some((c) => { const b = String((c && c.body) || ''); return b.includes(VERIFY_MARKER) || b.includes(BATCHED_MARKER); })) { skipped++; continue; }
    // A live-API self-test card opens and closes itself and has no work product (BRO-8942/8929/8928 in BRO-8975).
    if (SELF_TEST_TITLE_RE.test(String(card.title || ''))) { skipped++; continue; }
    const d = deriveVerifyFromOutcome({ description: card.description, comments }, fileExists);
    if (d && derive.length < maxVerify) derive.push({ card, ...d });
    else if (!d) {
      if (skipProven && closedWithProof({ ...card, comments })) { hasEvidence++; continue; }
      underivable.push(card);
    }
  }
  return { derive, underivable, skipped, hasEvidence };
}

/** PURE. The close-out batch card body for In Review cards whose check cannot be derived. */
function buildCloseOutBatch(cards, now = new Date()) {
  const list = cards.map((c) => `- ${c.identifier}: ${String(c.title || '').slice(0, 100)}`).join('\n');
  return {
    title: `${BATCH_TITLE_PREFIX} ${cards.length} card(s) with no runnable check (${now.toISOString().slice(0, 10)})`,
    body: [
      'These cards are In Review (idle 3+ days) or were closed in the last day, and carry nothing the Done gate can verify (no PR-EVIDENCE or RELEASE-EVIDENCE line, no safe-form VERIFY, no recorded --force reason, no CLASS-GUARD test named in the Outcome).',
      'Worker: for each card, read its Outcome. If the work landed, add a PR-EVIDENCE line (merged commit URL) or a VERIFY command and close it Done through linear-brain. If it did not land, move it to Todo with a comment saying what is left. A closed card with no way to check it: add a VERIFY command or a RECHECK-AFTER stamp.',
      '',
      list,
      '',
      'Filed by the dead-end handler (BRO-8498).',
    ].join('\n'),
  };
}

module.exports = {
  MAX_SURFACE_PER_RUN, NO_PROGRESS_LINE_RE, hasParkMarker, unescapeMd, extractDecisionBlock, formatDecisionBlock, isOwnerCall, surfacedDescription,
  BATCHED_MARKER,
  PARK_MARKER, RESCOPE_MARKER, VERIFY_MARKER, BATCH_TITLE_PREFIX, PARK_TEXT,
  MAX_PARKS_PER_RUN, MAX_RESCOPES_PER_RUN, MAX_VERIFY_PER_RUN,
  classifyBlocker, decidePaused, planPaused, parkLine, parkGoesToMacLane, parkedDescription, buildParkComment, buildRescopeComment,
  deriveVerifyFromOutcome, buildVerifyComment, planCloseOut, buildCloseOutBatch, closedWithProof,
};
