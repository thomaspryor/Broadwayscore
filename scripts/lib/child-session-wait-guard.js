'use strict';
const { linearCommands } = require('./linear-command.js');
/**
 * Child worker session ending a turn on KEEP OPEN while waiting on CI (BRO-6264).
 *
 * A child has no human and no subscription to the run it fired, so nothing
 * wakes it (BRO-6154 sat ~1 day after dispatching we-historical-tr-probe.yml).
 * The generic WAKELESS gate passed it because any earlier background Bash
 * counts as an armed wake. For a child waiting on CI, a wake only counts if it
 * was armed AFTER the last run the session started: a background poll/Monitor
 * (its exit wakes the turn) or a report-back to @parent.
 *
 * Pure decision; verify-edits.sh feeds it a compact view of the transcript
 * through the CLI at the bottom (stdin JSON -> stdout JSON).
 *
 * Input: { firstPrompt, env, closing, tools: [{idx, name, input, ok, result}],
 *          done: [task ids with a completion notice, after their start] }
 */

// Child sessions are started with a prompt carrying a `BUDGET: <1-12>h` line
// (block-prompting-remote-tools.sh enforces it); a parent id in env also counts.
const CHILD_PROMPT_RE = /(^|\n)\s*BUDGET:[ \t]*(?:[1-9]|1[0-2])h\b/;

// "waiting on CI", "the test run is in progress", "awaiting CI", "once it finishes" ...
const CI_NOUN = '(?:ci|checks?|tests?|workflows?|runs?|land(?:\\.yml| run)?|build|deploy(?:ment)?|actions?)';
const CI_WAIT_RE = new RegExp(
  '\\b' + CI_NOUN + '\\b[^.;\\n]{0,60}?\\b(?:in progress|in flight|is running|still running|running|pending|queued|to (?:finish|complete)|has not finished|hasn.t finished|kicked off)\\b'
  + '|\\b(?:waiting|awaiting|wait)\\b[^.;\\n]{0,40}\\b' + CI_NOUN + '\\b'
  + '|\\bonce (?:it|the (?:run|workflow|tests?|ci|checks?))\\b[^.;\\n]{0,30}\\b(?:finish|complete|pass|land)',
  'i'
);
// A line that says nothing is pending is not a wait.
const NOT_WAITING_RE = /\b(?:nothing|no\b[^.\n]{0,30}\b(?:running|pending)|finished|completed|passed|green|landed|done)\b/i;

// Commands / tools that start something this session will then wait on.
const DISPATCH_CMD_RE = /\bgh\s+workflow\s+run\b|\bgh\s+run\s+rerun\b|\bgh\s+api\b[^\n]*\/(?:dispatches|runs\/\d+\/rerun)|\bgit\b[^\n|;&]*\bpush\b|merge-worktree-to-main|push-with-retry/;
// A background command only counts as a wake if it actually polls a run/deploy.
const POLL_CMD_RE = /\bgh\s+(?:run|api|pr)\b|actions\/runs|wait-for-(?:land|run)|check-prod-deploy|land\.yml/;
const DISPATCH_TOOL_RE = /run_workflow|workflow_dispatch|actions_run_trigger|rerun_workflow|(?:^|__)create_pull_request$/i;

function isChildSession({ firstPrompt = '', env = {} } = {}) {
  return CHILD_PROMPT_RE.test(firstPrompt || '')
    || !!(env.CLAUDE_PARENT_SESSION_ID || env.PARENT_SESSION_ID);
}

function startedRun(t) {
  if (!t || !t.ok) return false;
  if (t.name === 'Bash') return DISPATCH_CMD_RE.test(String((t.input || {}).command || ''));
  return DISPATCH_TOOL_RE.test(String(t.name || ''));
}

// BRO-8582: a wake must be able to fire. A detached launcher (nohup, setsid,
// `( cmd & )`) is not tracked by the harness, and a task past its own timeout
// is dead whether or not its notice was recorded; neither wakes the session.
// `now` and `startedAt` (ms) are optional; without them the age check is skipped.
function isWake(t, done, now = null) {
  if (!t || !t.ok) return false;
  const inp = t.input || {};
  if (t.name === 'Monitor') return liveBackground([t], done, { now }).length === 1;
  if (t.name === 'Bash' && inp.run_in_background) {
    if (!POLL_CMD_RE.test(String(inp.command || '')) || (t.taskId && done.includes(t.taskId))) return false;
    return liveBackground([t], done, { now }).length === 1;
  }
  return false;
}

/** @returns {{block: boolean, reason: string}} */
function childWaitDecision(input) {
  const { firstPrompt, env, closing = '', tools = [], done = [], now = null } = input || {};
  const no = (reason) => ({ block: false, reason });
  if (!isChildSession({ firstPrompt, env })) return no('not a child session');
  if (!/^[\s*_•-]{0,4}(?:KEEP OPEN|NOT SAFE TO EXIT)\b/m.test(closing.split('\n').filter((l) => l.trim()).slice(-1)[0] || '')) {
    return no('closing verdict is not KEEP OPEN');
  }
  // Only the verdict line and "Still running:" lines state what is awaited.
  const waitLines = closing.split('\n').filter((l) => /^[\s*_•-]{0,4}(?:KEEP OPEN|NOT SAFE TO EXIT|Still running)\b/i.test(l));
  if (!waitLines.some((l) => CI_WAIT_RE.test(l) && !NOT_WAITING_RE.test(l.replace(/^[\s*_•-]{0,4}(?:KEEP OPEN|NOT SAFE TO EXIT)\b/i, '')))) {
    return no('KEEP OPEN does not wait on CI or a run');
  }
  let lastRun = -1;
  for (const t of tools) if (startedRun(t) && t.idx > lastRun) lastRun = t.idx;
  // >= : one background command may dispatch the run and then poll it.
  const armed = tools.some((t) => t.idx >= lastRun && isWake(t, done, now));
  if (armed) return no('a wake was armed after the last run this session started');
  return { block: true, reason: 'child session waiting on CI/a run it started with no poll armed after it' };
}

// ─── Jobs still running (CHILDJOBS, BRO-6717) ───────────────────────────────
// BRO-6518 (child of BRO-6498) ended two turns KEEP OPEN on its own ingest
// loop and crawl ("jobs still running ... I'll check back on them"). Those
// ran container-local, outside any background task, so nothing woke it: idle
// 17h, then 19h. A child's KEEP OPEN on jobs needs a live run_in_background
// Bash or Monitor (its exit wakes the turn); otherwise poll in-turn, or hand
// the queue to something durable (a workflow, the tic-daily pending queue).
const JOB_NOUN = '(?:jobs?|loops?|crawls?|crawlers?|ingests?|ingestion|imports?|rescores?|rescoring|reprocess(?:ing)?|batch(?:es)?|queues?|dispatch(?:es)?|scrapes?|scrapers?|scraping|backfills?|shards?|pipelines?)';
const JOBS_WAIT_RE = new RegExp(
  '\\b' + JOB_NOUN + '\\b[^.;\\n]{0,60}?\\b(?:in progress|in flight|is running|are running|still running|still going|running|pending|queued|to (?:finish|complete)|ha(?:s|ve)n.t finished|working through|continues|in the background|mid-?way|underway|not (?:yet )?(?:done|finished|complete(?:d)?))\\b'
  + '|\\b(?:waiting|awaiting|wait)\\b[^.;\\n]{0,40}\\b' + JOB_NOUN + '\\b'
  + '|\\b\\d+\\s+(?:of\\s+\\d+\\s+)?\\w+\\s+(?:left|remaining) to (?:process|ingest|score|fetch|crawl)\\b'
  + '|\\bI(?:.ll| will) (?:check back|check (?:on|in on) (?:them|it|the)|come back|look again|re-?check)\\b',
  'i'
);
// Waiting on a person (the parent, the owner, a review) is not waiting on jobs.
const PERSON_WAIT_RE = /\b(?:wait(?:ing)?|awaiting|hold(?:ing)?)\b[^.;\n]{0,30}\b(?:parent|owner|you\b|your|approv\w*|review\w*|answer|reply|decision)/i;

function verdictKeepOpen(closing) {
  const last = String(closing || '').split('\n').filter((l) => l.trim()).slice(-1)[0] || '';
  return /^[\s*_•-]{0,4}(?:KEEP OPEN|NOT SAFE TO EXIT)\b/m.test(last);
}

/** Clauses of the KEEP OPEN / NOT SAFE / "Still running" lines, verdict tokens dropped. */
function waitClauses(closing) {
  return String(closing || '').split('\n')
    .filter((l) => /^[\s*_•-]{0,4}(?:KEEP OPEN|NOT SAFE TO EXIT|Still running)\b/i.test(l))
    .map((l) => l.replace(/^[\s*_•-]{0,4}(?:KEEP OPEN|NOT SAFE TO EXIT|Still running:?)\s*[—–:,-]?\s*/i, ''))
    .flatMap((l) => l.split(/[;.,]\s*|\s\b(?:and|but|while)\b\s(?=the\b)/i))
    .map((c) => c.trim()).filter(Boolean);
}

// A background Bash that only launches a detached process (nohup/setsid/
// disown, or `&` with no `wait`) exits at once; the real job is untracked.
// Its completion notice is sometimes never recorded, so without this it would
// read as live forever (the _live_work "errs live" case in verify-edits.sh).
const LAUNCHER_RE = /(?:^|[;&|(\n]\s*)(?:nohup|setsid)\b|\bdisown\b|spawn-detached/;
// Background Bash defaults to a 30 min timeout and caps at 2h; past it the
// task is dead whether or not its notice was recorded. (Was 10 min, which made
// a 25-min watch with no explicit timeout read as dead; BRO-7109.)
const BG_DEFAULT_MS = 1800000;
const BG_MAX_MS = 7200000;

function isDetached(cmd) {
  const c = String(cmd || '').replace(/&&|\|\||\|&|&>|\d?>&\d?/g, ' ');
  if (LAUNCHER_RE.test(c)) return true;
  // A bare `&` detaches unless the same command waits for it. `( cmd & )` is a
  // subshell that detaches the same way (BRO-8582: the BRO-8544 worker's
  // `(node ... > out 2>&1 &) ; sleep 1` read as a live waiter).
  return /&\s*(?:\)\s*)?(?:$|;|\n|\becho\b)/.test(c) && !/(?:^|[\s;&|(])wait(?:\s|;|$)/.test(c); // the shell builtin, not `wait-for-land`
}

/**
 * Background Bash / Monitor tasks still running: no completion notice, no
 * TaskStop, not a detached launcher, not past their own timeout.
 * `now` and each tool's `startedAt` (ms) are optional; without them the age
 * check is skipped (the safe direction for a gate).
 */
function liveBackground(tools = [], done = [], { cmdRe = null, now = null } = {}) {
  return tools.filter((t) => {
    if (!t || !t.ok) return false;
    const inp = t.input || {};
    const cmd = String(inp.command || '');
    const bg = t.name === 'Monitor' || (t.name === 'Bash' && inp.run_in_background);
    if (!bg || (t.taskId && done.includes(t.taskId))) return false;
    if (t.name === 'Bash' && isDetached(cmd)) return false;
    if (now != null && t.startedAt != null) {
      const limit = Math.min(Number(inp.timeout || inp.timeout_ms) || (t.name === 'Monitor' ? BG_MAX_MS : BG_DEFAULT_MS), BG_MAX_MS);
      if (now - t.startedAt > limit) return false;
    }
    return !cmdRe || cmdRe.test(cmd);
  });
}

/** @returns {{block: boolean, reason: string}} */
function childJobsDecision(input) {
  const { firstPrompt, env, closing = '', tools = [], done = [], now = null } = input || {};
  const no = (reason) => ({ block: false, reason });
  if (!isChildSession({ firstPrompt, env })) return no('not a child session');
  if (!verdictKeepOpen(closing)) return no('closing verdict is not KEEP OPEN');
  // "hasn't finished" / "not yet done" are waits, not completions.
  const settled = (c) => NOT_WAITING_RE.test(c.replace(/\b(?:has|have|is|are)\s*n[o']?t(?:\s+yet)?\s+(?:finished|completed|done)\b|\bnot (?:yet )?(?:finished|completed|done)\b/gi, ' '));
  if (!waitClauses(closing).some((c) => JOBS_WAIT_RE.test(c) && !settled(c) && !PERSON_WAIT_RE.test(c))) {
    return no('KEEP OPEN does not wait on jobs this session runs');
  }
  if (liveBackground(tools, done, { now }).length) return no('a background task or Monitor is live');
  return { block: true, reason: 'child session ends KEEP OPEN on running jobs with no live background task or Monitor' };
}

// ─── Dead wait on a person, a card or a date (DEADWAIT, BRO-7918) ───────────
// 2026-11-18..20: BRO-7741, 7816, 7780 and 7817 each ended "KEEP OPEN: waiting
// for the session that started me to start a fresh worker" / "waiting for the
// follow-up card" / "card stays Paused until the recheck". Nothing was armed:
// the parent was often ended (send_message -> session_inactive), the board
// queue is weeks deep, a RECHECK-AFTER date wakes nobody. Every card was in
// fact finished by someone else; the owner could not tell whether to archive.
// Applies to ALL sessions. A KEEP OPEN whose stated wait is on a parent,
// another session, a fresh worker, a follow-up card, the board or a recheck
// date needs a running background wait (liveBackground) or another live wake;
// otherwise the work belongs to the card or the parent and the session ends
// SAFE TO ARCHIVE naming that owner.
const DEAD_TARGET_RE = new RegExp([
  '@parent\\b|\\b(?:the|my|its) parent\\b(?! (?:director|folder|path|class|node|commit|dir|element|object))|\\bparent (?:session|worker|agent|system)\\b',
  '\\bsession that (?:started|created|spawned|launched|sent|dispatched|assigned|asked|tasked|gave)\\b',
  '\\bstart(?:ed)? (?:a |the )?(?:new|fresh) one\\b',
  '\\b(?:whoever|whatever session) (?:started|created|spawned) me\\b',
  '\\b(?:a |the |another |next )?(?:fresh|new|follow-?up|next|another|separate|board|dedicated) (?:worker|session)s?\\b',
  '\\bboard (?:worker|queue)\\b|\\bworker queue\\b|\\b(?:on|for|until) the board\\b',
  '\\bfollow-?up (?:card|issue|ticket|task)\\b|\\bheld card\\b|\\bnot-before\\b',
  '\\bcard (?:stays|remains|is|stay) (?:paused|parked|held|open|in progress)\\b',
  '\\b(?:paused|parked|held) until\\b',
  '\\bRECHECK-AFTER\\b|\\bre-?check(?:s|ed)?\\b',
  '\\banother session\\b|\\bother session\\b',
].join('|'), 'i');
// "waiting for the parent's answer" after a real question to @parent is the flow CLOUD.md prescribes.
// An interactive session waiting for the owner's next message is woken by that message (not dead).
const OWNER_WAIT_RE = /\b(?:once|until|when|after) (?:you|the owner)\b|\byou (?:reply|answer|respond|message|say|decide)\b|\bkeep chatting\b/i;
const ANSWER_WAIT_RE = /\b(?:answer|repl(?:y|ies)|response|decision|question|reply)\b/i;

/** The KEEP OPEN verdict line(s) and "Still running" lines, whole (not clause-split). */
function waitLines(closing) {
  return String(closing || '').split('\n')
    .filter((l) => /^[\s*_•-]{0,4}(?:KEEP OPEN|NOT SAFE TO EXIT|Still running)\b/i.test(l))
    .map((l) => l.replace(/^[\s*_•-]{0,4}(?:KEEP OPEN|NOT SAFE TO EXIT|Still running:?)\s*[—–:,-]?\s*/i, '').trim())
    .filter(Boolean);
}

const { undeliveredDecision } = require('./undelivered-message.js');
const DEAD_NOTHING_RE = /^(?:nothing|no\b)/i;

/**
 * @returns {{block: boolean, reason: string, target?: string}}
 * Input: { closing, tools, done, now, otherLive, anchor, parentIds, env, noVerify }
 */
function deadWaitDecision(input) {
  const { closing = '', tools = [], done = [], now = null, otherLive = false, anchor = -1,
    parentIds = [], env = {}, noVerify = false } = input || {};
  const no = (reason) => ({ block: false, reason });
  if (noVerify) return no('NO-VERIFY bypass');
  if (!verdictKeepOpen(closing)) return no('closing verdict is not KEEP OPEN');
  // BRO-7924: an errored/refused send_message and a KEEP OPEN that still waits on that session.
  const und = undeliveredDecision({ closing, tools, liveWake: !!otherLive || ((input && input.liveChildren) || []).length > 0 || liveBackground(tools, done, { now }).length > 0, parentIds });
  if (und.block) return { block: true, target: 'undelivered message to ' + und.target, reason: und.reason };
  const hit = waitLines(closing).filter((l) => !DEAD_NOTHING_RE.test(l)).find((l) => DEAD_TARGET_RE.test(l));
  if (!hit) return no('KEEP OPEN does not wait on a parent, session, card or date');
  if (OWNER_WAIT_RE.test(hit)) return no('waiting on the owner next message, which wakes the session');
  if (otherLive) return no('a background Agent, PR subscription or self-bound trigger will wake it');
  if (liveBackground(tools, done, { now }).length) return no('a background task or Monitor is live');
  if (ANSWER_WAIT_RE.test(hit)) {
    const parents = new Set(['@parent', ...parentIds.map(String),
      String((env || {}).CLAUDE_PARENT_SESSION_ID || ''), String((env || {}).PARENT_SESSION_ID || '')].filter(Boolean));
    const asked = tools.some((t) => t && t.ok && t.idx > anchor && REMOTE_SEND_RE.test(String(t.name || ''))
      && parents.has(String((t.input || {}).session_id || '')) && /\?(?=\s|$)|DECISION NEEDED|\bquestion\b/i.test(String((t.input || {}).message || '')));
    if (asked) return no('waiting on the answer to a question already sent to @parent');
  }
  return { block: true, target: hit.slice(0, 120),
    reason: 'KEEP OPEN waits on a parent, another session, a fresh worker, a follow-up card, the board or a recheck date, and nothing is running that would wake this session' };
}

// ─── Parent waiting on a child (CHILDWATCH, BRO-6717) ───────────────────────
// The BRO-6518 parent ended KEEP OPEN on its child's report-back; an idle
// child sends neither a report nor a failure event, so the parent never woke.
// A parent whose KEEP OPEN waits on a live child needs a live
// `child-idle-watch.js watch --session <that child>` background task (it
// wakes the parent within 30 min to check get_session).
const WATCH_CMD_RE = /child-idle-watch(?:\.js)?\s+watch\b/;
const CHILD_WAIT_RE = /\b(?:child(?:ren)?|workers?|helpers?|sub-?sessions?|session's report[- ]?back|(?:session|cse)_[0-9A-Za-z]{10,})\b/i;
const { SAFE_WATCH_MINUTES } = require('./child-idle-watch.js');

/** BRO-7378: log-only first-look advice; unknown ages/durations stay silent. */
function firstWatchAdvisories({ ids = [], childCreatedAt = {}, watches = [], now = null } = {}) {
  if (!Number.isFinite(now)) return [];
  // Limit flags to this watch invocation so another command's --minutes or
  // another child's timer cannot stand in for this child's first look.
  const timers = watches.flatMap((t) => [...String(t.input.command).matchAll(/child-idle-watch(?:\.js)?\s+watch\b([^;&|\n]*)/g)]
    .map((m) => {
      const flag = (name) => {
        const match = m[1].match(new RegExp(`(?:^|\\s)--${name}(?:\\s+|=)(?:"([^"]*)"|'([^']*)'|([^\\s]+))(?=\\s|$)`));
        return match ? match[1] ?? match[2] ?? match[3] : undefined;
      };
      return { id: flag('session'), minutes: Number(flag('minutes') ?? SAFE_WATCH_MINUTES) };
    }));
  return ids.flatMap((id) => {
    const created = childCreatedAt[id];
    if (!Number.isFinite(created) || now < created || now - created >= 10 * 60000) return [];
    const matching = timers.filter((t) => t.id === id);
    if (!matching.length || !matching.every((t) => t.minutes > 6 && t.minutes <= 115)) return [];
    return [`fresh child ${id} has only watches over 6 minutes; use child-idle-watch.js watch --session ${id} --minutes 3 for the first look`];
  });
}

/** @returns {{block: boolean, reason: string, advisories?: string[]}} */
function parentWatchDecision(input) {
  const { closing = '', tools = [], done = [], liveChildren = [], childCreatedAt = {}, now = null } = input || {};
  const no = (reason) => ({ block: false, reason });
  if (!liveChildren.length) return no('no live child session');
  if (!verdictKeepOpen(closing)) return no('closing verdict is not KEEP OPEN');
  if (!waitClauses(closing).some((c) => CHILD_WAIT_RE.test(c) && !NOT_WAITING_RE.test(c))) {
    return no('KEEP OPEN does not wait on a child session');
  }
  const ids = liveChildren.map((c) => (String(c).match(/\b(?:session|cse)_[0-9A-Za-z]{10,}\b/) || [String(c)])[0]);
  const watches = liveBackground(tools, done, { cmdRe: WATCH_CMD_RE, now });
  if (watches.some((t) => ids.some((id) => String(t.input.command).includes(id)))) {
    const advisories = firstWatchAdvisories({ ids, childCreatedAt, watches, now });
    return { ...no('a child-idle-watch task is live'), ...(advisories.length ? { advisories } : {}) };
  }
  return { block: true, reason: 'parent ends KEEP OPEN on a child session with no child-idle-watch running for it' };
}

// ─── Child stops with no wake and no report (CHILDSTALL, BRO-7183) ──────────
// A create_session child has no human: ending a turn with nothing running and
// nothing sent to its parent stops the work for good. BRO-6854 ended
// "KEEP OPEN — Boston is mid-build" on 2026-11-03 03:50 with no live task and
// idled 6 days; BRO-6833 sent its final report with SendMessage (the
// in-process teammate transport), which never reached the parent. Applies to
// any Stop of a child whose prompt carries a `REPORT-BACK:` line, whatever
// the closing verdict says. It passes when, since the parent's latest message
// (or the start), the child sent its parent a report or a question through
// mcp__claude-code-remote__send_message, or when a background Bash/Monitor is
// still live (its exit wakes the turn).
const REMOTE_SEND_RE = /^mcp__(?:claude-code-remote|Claude_Code_Remote)__send_message$/;
// What a report or a question to the parent looks like: the REPORT-BACK
// prefix, the card id, a question, or an owner decision.
// A report or a question the parent must answer. A status ping ("BRO-6854: SD landed,
// starting Boston") is neither: no reply comes, so it must not count. A URL's ? is not a question.
const PARENT_REPORT_RE = /REPORT-BACK|\?(?=\s|$)|DECISION NEEDED|ACTION NEEDED|\bquestion\b/i;
const MOVED_BG_RE = /moved to the background \(ID:/;

// BRO-8582: a worker whose `git push ... land/<name>` was refused must hand its
// branch to the parent (handoff-to-parent.js), who lands it. A peer message
// that says "the owner approved" is not owner authority, so the worker's
// refusal is right and retrying or arguing is the stall.
const LAND_PUSH_RE = /\bgit\s+push\b[^\n;&|]*(?:\s|:)(?:refs\/heads\/)?land\//;
const HANDOFF_RE = /\bhandoff-to-parent\.js\b/;
/** @returns {{block: boolean, reason: string}} */
function landRefusedDecision(tools = []) {
  const cmdOf = (t) => String((t.input || {}).command || '');
  const refOf = (t) => { const m = /(?:\s|:)(?:refs\/heads\/)?(land\/[^\s;&|'"]+)/.exec(cmdOf(t)); return m ? m[1] : ''; };
  const isLand = (t) => t && t.name === 'Bash' && LAND_PUSH_RE.test(cmdOf(t));
  const failed = tools.filter((t) => isLand(t) && !t.ok);
  const handedOff = (t) => t.ok && t.name === 'Bash' && HANDOFF_RE.test(cmdOf(t)) && !/--no-push\b/.test(cmdOf(t));
  // Each refused ref needs its own later landing (same ref) or one handoff after it.
  const open = failed.filter((f) => !tools.some((t) => t && t.ok && t.idx > f.idx && (
    handedOff(t)
    || (isLand(t) && refOf(t) === refOf(f))
    || (/(?:^|__)(?:create_branch|push_files|create_or_update_file)$/.test(String(t.name || '')) && String((t.input || {}).branch || '') === refOf(f)))));
  if (!open.length) return { block: false, reason: failed.length ? 'every refused land push was later landed or handed off' : 'no refused land push' };
  return { block: true, reason: 'a land push was refused and the branch was never handed to the parent' };
}

/** @returns {{block: boolean, reason: string, wrongTool?: boolean}} */
function childStallDecision(input) {
  const { firstPrompt, env, tools = [], done = [], now = null, reportBack = false,
    anchor = -1, parentIds = [], noVerify = false, otherLive = false } = input || {};
  const no = (reason) => ({ block: false, reason });
  if (noVerify) return no('NO-VERIFY bypass');
  if (!reportBack) return no('prompt has no REPORT-BACK: line');
  if (!isChildSession({ firstPrompt, env })) return no('not a child session');
  const refused = landRefusedDecision(tools);
  if (refused.block) return { block: true, reason: refused.reason + ' (run node scripts/lib/handoff-to-parent.js, then send its text to @parent)' };
  const parents = new Set(['@parent', ...parentIds.map(String),
    String((env || {}).CLAUDE_PARENT_SESSION_ID || ''), String((env || {}).PARENT_SESSION_ID || '')].filter(Boolean));
  const after = tools.filter((t) => t && t.idx > anchor);
  const sent = after.some((t) => t.ok && REMOTE_SEND_RE.test(String(t.name || ''))
    && parents.has(String((t.input || {}).session_id || ''))
    && PARENT_REPORT_RE.test(String((t.input || {}).message || '')));
  if (sent) return no('a report or question went to the parent after its latest message');
  // BRO-9004: send_message refused (parent elevated, session_inactive): the same REPORT-BACK line as a card comment is the fallback.
  const carded = after.some((t) => t && t.ok !== false && (
    (t.name === 'Bash' && /linear-brain\.js\s+(?:update|comment)\b[\s\S]*--comment/.test(String((t.input || {}).command || '')) && /REPORT-BACK/.test(String((t.input || {}).command || '')))
    || (/save_comment$/.test(String(t.name || '')) && /REPORT-BACK/.test(String((t.input || {}).body || '')))));
  if (carded) return no('REPORT-BACK posted as a card comment (BRO-9004 fallback)');
  // A foreground Bash past its timeout is moved to the background and
  // notifies on exit, the same as run_in_background (default 30 min cap).
  const asBg = tools.map((t) => (t && t.name === 'Bash' && !(t.input || {}).run_in_background
    && MOVED_BG_RE.test(String(t.result || '')) ? { ...t, input: { ...t.input, run_in_background: true, timeout: 0 } } : t));
  if (liveBackground(asBg, done, { now }).length) return no('a background task or Monitor is live');
  if (otherLive) return no('a background Agent, PR subscription or self-bound trigger will wake it');
  const wrongTool = after.some((t) => t && t.name === 'SendMessage');
  return { block: true, wrongTool,
    reason: 'child session ends its turn with nothing live and no report or question sent to @parent'
      + (wrongTool ? ' (SendMessage was used; it does not reach the parent)' : '') };
}

// OPENCLAIM (BRO-7183 phase 2): a session with no human (a routine reading
// docs/cloud-routines/, or a prompt saying no human is watching) that claimed
// a card in this firing must close, report or hand it off before it stops.
// Nothing else ever comes back for it (BRO-7074 sat In Progress 34h).
// A routine's own directive, not any mention: a human session that quotes a routine doc must not match.
const NO_HUMAN_RE = /^\s*New [\w-]+ firing\b|\bRead docs\/cloud-routines\/\S+\.md\b[^\n]*\bfollow\b|\bfollow docs\/cloud-routines\/\S+\.md\b|\bno human is (?:watching|in the session)\b/i;
const CLOSING_STATE_RE = /^(?:Done|In Review|Paused|Duplicate|Todo|Backlog|Canceled|Cancelled)$/i;
const CREATED_RE = /\b(BRO-\d+)\b/;

/** @returns {{block: boolean, reason: string, cards?: string[]}} */
function openClaimDecision(input) {
  const { firstPrompt = '', tools = [], done = [], now = null, anchor = -1, ocAnchor = null, noVerify = false, otherLive = false } = input || {};
  const no = (reason) => ({ block: false, reason });
  if (noVerify) return no('NO-VERIFY bypass');
  if (!NO_HUMAN_RE.test(String(firstPrompt))) return no('a human may be in the session');
  const after = tools.filter((t) => t && t.idx > (ocAnchor == null ? anchor : ocAnchor) && t.ok);
  const claimed = new Set();
  const closed = new Set();
  for (const t of after) {
    if (t.name === 'Bash') {
      for (const { script, verb, args } of linearCommands((t.input || {}).command)) {
        const session = script === 'linear-session.js';
        const id = session ? args.issue : args._[0];
        const validId = /^BRO-\d+$/i.test(String(id || ''));
        if ((session && verb === 'claim' && (validId || args.title)) || (!session && verb === 'create' && args.self)) {
          const claimedId = session && validId ? id : (String(t.result || '').match(CREATED_RE) || [])[1];
          if (claimedId) claimed.add(claimedId.toUpperCase());
        }
        if (validId && ((session && /^(?:report|release)$/.test(verb)) || (!session && verb === 'update' && CLOSING_STATE_RE.test(args.state)))) {
          closed.add(id.toUpperCase());
        }
      }
    } else if (/save_issue$/.test(String(t.name || ''))) {
      const { id, state } = t.input || {};
      if (/^BRO-\d+$/i.test(String(id || '')) && CLOSING_STATE_RE.test(String(state || '').trim())) closed.add(String(id).toUpperCase());
    }
  }
  const open = [...claimed].filter((id) => !closed.has(id));
  if (!open.length) return no('no card claimed in this firing is left open');
  if (after.some((t) => /create_session$/.test(String(t.name || '')))) return no('a child session took the work');
  if (liveBackground(tools, done, { now }).length || otherLive) return no('a background task, Monitor or trigger will wake it');
  return { block: true, cards: open, reason: `no-human session stops with ${open.join(', ')} claimed and still open` };
}

/**
 * The child gates, first block wins. CHILDSTALL runs when `stall` is set;
 * the three KEEP OPEN gates run unless `keepOpen` is false. `skip` lists
 * codes already blocked in this Stop chain (or switched off); they are not
 * re-evaluated.
 * @returns {{block: boolean, code: string|null, reason: string, advisories?: string[]}}
 */
function decideAll(input) {
  const skip = new Set((input && input.skip) || []);
  const reasons = [];
  const advisories = [];
  const gates = [];
  // The older KEEP OPEN gates go first: their messages name the exact wait.
  // CHILDSTALL (BRO-7183) is the catch-all for any closing.
  if (!input || input.keepOpen !== false) {
    gates.push(['CHILDWAIT', childWaitDecision], ['CHILDJOBS', childJobsDecision], ['CHILDWATCH', parentWatchDecision], ['DEADWAIT', deadWaitDecision]);
  }
  if (input && input.stall) gates.push(['CHILDSTALL', childStallDecision]);
  if (input && input.openClaim) gates.push(['OPENCLAIM', openClaimDecision]);
  for (const [code, fn] of gates) {
    if (skip.has(code)) continue;
    const r = fn(input);
    advisories.push(...(r.advisories || []));
    if (r.block) return { block: true, code, reason: r.reason, wrongTool: !!r.wrongTool, cards: r.cards, target: r.target,
      ...(advisories.length ? { advisories } : {}) };
    reasons.push(code + ': ' + r.reason);
  }
  return { block: false, code: null, reason: reasons.join('; '), ...(advisories.length ? { advisories } : {}) };
}

// Only relinquish a transcript claim when Linear proves a later, distinct
// session claimed it. Missing identity, incomplete comments and read errors
// retain the original blocking decision.
async function resolveOpenClaims(input, { selfRef, readComments } = {}) {
  const result = decideAll(input);
  if (result.code !== 'OPENCLAIM') return result;
  const { claimSessionRef, isSessionSpecificRef } = require('./linear-session-reporting.js');
  const { latestClaimComment } = require('./claim-holder-guard.js');
  selfRef = selfRef || claimSessionRef();
  if (!isSessionSpecificRef(selfRef)) return result;
  try {
    const read = readComments || (async (ids) => {
      const { graphql } = require('./linear-client.js');
      const { buildIssueCommentsByNumberQuery } = require('./linear-dispatch.js');
      const pages = await Promise.all(Array.from({ length: Math.ceil(ids.length / 50) }, (_, i) =>
        graphql(buildIssueCommentsByNumberQuery({ includeArchived: true }),
          { teamKey: 'BRO', numbers: ids.slice(i * 50, i * 50 + 50).map((id) => Number(id.slice(4))) },
          { maxAttempts: 1, timeoutMs: 3000 })));
      return new Map(pages.flatMap((page) => ((page.issues && page.issues.nodes) || [])
        .map((issue) => [issue.identifier, (issue.comments && issue.comments.nodes) || []])));
    });
    let timer;
    const comments = await Promise.race([
      read(result.cards),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('claim lookup timed out')), 4000); timer.unref(); }),
    ]).finally(() => clearTimeout(timer));
    const open = result.cards.filter((id) => {
      const nodes = comments.get(id);
      if (!Array.isArray(nodes)) return true;
      const latest = latestClaimComment(nodes);
      const own = latestClaimComment(nodes.filter((c) => String(c.body).startsWith(`Claimed by ${selfRef} at `)));
      const holder = latest && (String(latest.body).match(/^Claimed by (.+?) at /) || [])[1];
      return !(own && holder && isSessionSpecificRef(holder) && holder !== selfRef
        && Date.parse(latest.createdAt) > Date.parse(own.createdAt));
    });
    return open.length ? { ...result, cards: open, reason: `no-human session stops with ${open.join(', ')} claimed and still open` }
      : { block: false, code: null, reason: 'claimed cards were reclaimed by another session' };
  } catch (_) {
    return result;
  }
}

module.exports = { BG_DEFAULT_MS, landRefusedDecision, isWake,
  childWaitDecision, childJobsDecision, parentWatchDecision, deadWaitDecision, DEAD_TARGET_RE, firstWatchAdvisories, childStallDecision, openClaimDecision, decideAll, resolveOpenClaims, NO_HUMAN_RE,
  isChildSession, liveBackground, isDetached, CI_WAIT_RE, JOBS_WAIT_RE, CHILD_PROMPT_RE, WATCH_CMD_RE,
};

if (require.main === module) {
  let raw = '';
  process.stdin.on('data', (d) => { raw += d; });
  process.stdin.on('end', async () => {
    try {
      const input = JSON.parse(raw || '{}');
      input.env = input.env || process.env;
      process.stdout.write(JSON.stringify(input.all ? await resolveOpenClaims(input) : childWaitDecision(input)));
    } catch (e) {
      process.stderr.write('child-session-wait-guard: failing open: ' + e.message + '\n');
      process.stdout.write(JSON.stringify({ block: false, code: null, reason: 'fail-open: ' + e.message }));
    }
  });
}
