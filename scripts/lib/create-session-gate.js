#!/usr/bin/env node
'use strict';

/**
 * create-session-gate.js (BRO-8239): every create_session rule in one place, checked in one
 * pass, so a refusal lists every violation with its exact fix instead of one rule per retry.
 * One parent session hit 25 one-at-a-time refusals (2026-11-29/30), partly because the BUDGET
 * refusal said "usually 6h" and the Opus cap then refused 6h. The numbers below are the only
 * source for that text; buildCreateArgs builds a payload from the same constants, so
 * `node scripts/session-model.js BRO-N --create-args` always passes this gate as printed.
 *
 * Rules (history in .claude/hooks/block-prompting-remote-tools.sh):
 *   all sessions:      an explicit full model id (BRO-5228), never Fable, Opus needs a MODEL-REASON: line
 *   Broadwayscore url: exact spelling (BRO-5068)
 *   canonical url:     BUDGET: <1-12>h line (BRO-5673), at most OPUS_MAX_BUDGET_H on Opus (BRO-6684),
 *                      REPORT-BACK: line (BRO-5781), Opus only when the card policy says so (BRO-6684)
 * When the card policy says Sonnet, the Opus-only items are dropped, so the fixes never contradict.
 *
 * CLI (PreToolUse hook body): stdin = hook JSON, stdout = deny JSON or nothing, exit 0.
 * A crash exits non-zero; the bash hook then denies loudly instead of letting every rule lapse.
 * Kill switches: REMOTE_TOOL_BLOCKER_DISABLE=1 (whole hook), OPUS_BUDGET_DISABLED=1 (Opus cap + card policy).
 */

const { OPUS_MAX_BUDGET_H, BUDGET_RE, isOpus, evaluatePolicy, evaluateWithDeadline } = require('./opus-launch-check.js');
const { DISPATCH_SONNET } = require('./models.js');

const CANON_URL = 'https://github.com/thomaspryor/Broadwayscore';
const BUDGET_MIN_H = 1;
const BUDGET_MAX_H = 12;
const DEFAULT_BUDGET_H = 6;
const POLICY_DEADLINE_MS = 5_000;
const VALID_BUDGET_RE = new RegExp(`(^|\\n)\\s*BUDGET:[ \\t]*(${Array.from({ length: BUDGET_MAX_H - BUDGET_MIN_H + 1 }, (_, i) => BUDGET_MAX_H - i).join('|')})h\\b`);
const MODEL_REASON_RE = /(^|\n)\s*MODEL-REASON:[ \t]*\S/;
const REPORT_BACK_RE = /(^|\n)\s*REPORT-BACK:[ \t]*\S/;

/** The BUDGET a session on `model` should carry: the default, lowered to the Opus cap on Opus. */
function defaultBudgetFor(model) {
  return isOpus(model) ? Math.min(DEFAULT_BUDGET_H, OPUS_MAX_BUDGET_H) : DEFAULT_BUDGET_H;
}

/** One sentence for docs and refusals, derived from the constants. */
function budgetRuleText() {
  return `${BUDGET_MIN_H}-${BUDGET_MAX_H}h: ${DEFAULT_BUDGET_H}h on Sonnet, at most ${OPUS_MAX_BUDGET_H}h on Opus`;
}

function reportBackLine(cardId = 'BRO-N') {
  return `REPORT-BACK: as your final action (finished, landed, refused, or stopped at BUDGET), call mcp__claude-code-remote__send_message (never SendMessage, which does not reach the parent) with session_id "@parent" and one line starting REPORT-BACK ${cardId}: then card, outcome, land run URL. If that send is refused, post the same line as a comment on ${cardId} and end. Never ask the owner to paste or relay anything`;
}

// Same normalisation the old jq rule used: non-strings are JSON text, trimmed, lowercased, a [1m] suffix dropped.
function modelClass(rawModel, prompt) {
  const raw = rawModel === undefined || rawModel === null || rawModel === false ? '' : rawModel;
  const m = (typeof raw === 'string' ? raw : JSON.stringify(raw)).toLowerCase().trim().replace(/\[[^\]]*\]$/, '');
  if (m === '') return 'none';
  if (/fable|mythos/.test(m)) return 'fable';
  if (/^claude-(sonnet|haiku)-[0-9]/.test(m)) return 'ok';
  if (!/^claude-opus-[0-9]/.test(m)) return 'bad';
  return MODEL_REASON_RE.test(prompt) ? 'opus-ok' : 'opus';
}

function misspelledBroadwayscore(url) {
  const m = /github\.com[:/]+([^/]+)\/([^/?#]+?)(\.git)?(\/.*)?$/.exec(url.toLowerCase().trim());
  return !!m && `${m[1]}/${m[2]}` === 'thomaspryor/broadwayscore' && url !== CANON_URL;
}

/** The pasteable line: BUDGET first (VALID_BUDGET_RE), then what the worker does when it runs out. */
function budgetLine(h) {
  return `BUDGET: ${h}h (at the budget: land what is done, report on the card, file the rest, and end)`;
}

function budgetMissingFix(h) {
  return `add a \`BUDGET: <hours>h\` line (${budgetRuleText()}) so it stops on its own (BRO-5673). Paste this as its own prompt line (BRO-8239): ${budgetLine(h)}`;
}

/**
 * The rules that need no network. Each violation: { id, fix, opusOnly? }.
 * @param {object} toolInput - create_session tool_input
 */
function syncViolations(toolInput, env = process.env) {
  const ti = toolInput || {};
  const prompt = typeof ti.prompt === 'string' ? ti.prompt : String(ti.prompt ?? '');
  const url = typeof ti.source_url === 'string' ? ti.source_url : '';
  const out = [];
  const how = 'take `model` from `node scripts/session-model.js BRO-N` (no card: `--no-card`)';
  switch (modelClass(ti.model, prompt)) {
    case 'none': out.push({ id: 'model-missing', fix: `pass an explicit \`model\`: without one the session inherits yours (usually Opus) and skips the card model policy (BRO-5228); ${how}` }); break;
    case 'fable': out.push({ id: 'model-fable', fix: `worker sessions never run on Fable (scripts/lib/bsc-next-model.js); ${how}` }); break;
    case 'bad': out.push({ id: 'model-not-full-id', fix: `\`model\` must be a full id such as ${DISPATCH_SONNET} (claude-sonnet-<version> or claude-opus-<version>), never "sonnet"/"opus"; ${how}` }); break;
    case 'opus': out.push({ id: 'opus-model-reason', opusOnly: true, fix: 'an Opus session needs a `MODEL-REASON: <why>` prompt line (session-model.js `modelReason`, or the owner asked); otherwise use Sonnet (BRO-5228)' }); break;
    default: break;
  }
  if (misspelledBroadwayscore(url)) {
    out.push({ id: 'source-url', fix: `\`source_url\` must be exactly "${CANON_URL}" (https, capital B, no .git, no trailing slash); any other form starts the session in /home/user without the project's commands or Stop hooks (BRO-5068)` });
  }
  if (url === CANON_URL) {
    const budget = defaultBudgetFor(ti.model);
    if (!VALID_BUDGET_RE.test(prompt)) {
      out.push({ id: 'budget-missing', fix: budgetMissingFix(budget), budgetH: budget });
    } else if (isOpus(ti.model) && env.OPUS_BUDGET_DISABLED !== '1') {
      const b = BUDGET_RE.exec(prompt);
      if (b && Number(b[2]) > OPUS_MAX_BUDGET_H) {
        out.push({ id: 'opus-budget-cap', opusOnly: true, fix: `an Opus worker session may run at most BUDGET: ${OPUS_MAX_BUDGET_H}h (this one says ${b[2]}h); long Opus sessions used up the weekly limit (BRO-6684). Change the line to: BUDGET: ${OPUS_MAX_BUDGET_H}h` });
      }
    }
    if (!REPORT_BACK_RE.test(prompt)) {
      out.push({ id: 'report-back', fix: `add a \`REPORT-BACK:\` line, so this session learns it finished without the owner messaging it (BRO-5781). Paste: ${reportBackLine()}` });
    }
  }
  return out;
}

/**
 * Every violation, the card-policy one included (network, bounded by POLICY_DEADLINE_MS, fails open).
 * @param {object} input - PreToolUse hook JSON
 * @param {object} deps - { getIssue, loadBudget, env } as opus-launch-check.evaluatePolicy takes
 */
async function allViolations(input, deps) {
  const env = deps.env || process.env;
  const ti = (input && input.tool_input) || {};
  let out = syncViolations(ti, env);
  if (ti.source_url === CANON_URL && isOpus(ti.model)) {
    const policy = await evaluateWithDeadline(input, deps, deps.deadlineMs || POLICY_DEADLINE_MS, evaluatePolicy);
    if (policy && policy.deny) {
      // The fix is Sonnet: Opus-only items would contradict it; a Sonnet BUDGET may run DEFAULT_BUDGET_H.
      out = out.filter((v) => !v.opusOnly).map((v) => (v.id === 'budget-missing' ? { ...v, fix: budgetMissingFix(DEFAULT_BUDGET_H), budgetH: DEFAULT_BUDGET_H } : v));
      out.unshift({ id: 'opus-card-policy', fix: `${policy.deny.replace(/^Blocked: /, '')} Otherwise pass model "${DISPATCH_SONNET}" and drop the MODEL-REASON line` });
    }
  }
  return out;
}

function denyText(violations) {
  const n = violations.length;
  const list = violations.map((v, i) => `${i + 1}. ${v.fix}`).join('\n');
  return `Blocked: this create_session breaks ${n} rule${n === 1 ? '' : 's'}. Fix ${n === 1 ? 'it' : 'all of them'} in one retry:\n${list}\nFastest fix: \`node scripts/session-model.js BRO-N --create-args\` prints a whole create_session payload that passes this gate as printed (.claude/CLOUD.md 'Starting a worker session').`;
}

/**
 * A create_session payload for these cards that passes this gate unchanged.
 * @param {object} o
 * @param {Array<{identifier:string,title?:string}>} o.issues - exactly one card
 * @param {string} o.model - full model id (sessionModelFor)
 * @param {string} o.modelReason - session-model.js modelReason
 */
function buildCreateArgs({ issues, model, modelReason }) {
  // One card per session: the fanout guard (session-fanout-guards.mjs targetCard) checks one claimed card.
  if (!Array.isArray(issues) || issues.length !== 1) throw new Error('buildCreateArgs takes exactly one card (one worker per card)');
  const ids = issues.map((i) => i.identifier);
  const lead = issues[0];
  const short = String(lead.title || 'card work').replace(/\s+/g, ' ').trim();
  const title = `${lead.identifier}: ${short.length > 70 ? `${short.slice(0, 69)}…` : short}`;
  const lines = [
    `Card: ${ids[0]}. Claim it first: \`node scripts/linear-session.js claim --issue=${ids[0]}\`. Read the card and its newest comments: they say what done means.`,
    'Work in a worktree made with `git worktree add -b <branch> .claude/worktrees/<name> origin/main` (never EnterWorktree). Land with `git push origin HEAD:refs/heads/land/<name>`, follow the land run to main, re-run the card\'s VERIFY on main, then close the card.',
    'Never call create_session, send_later or create_trigger. Never end a turn waiting on CI or its jobs: poll in-turn. If a skill is "Unknown", follow `.claude/commands/<name>.md`.',
  ];
  lines.push(budgetLine(defaultBudgetFor(model)));
  if (isOpus(model)) lines.push(`MODEL-REASON: ${modelReason}`);
  lines.push(reportBackLine(ids[0]));
  return { model, source_url: CANON_URL, title, tags: ids.map((id) => id.toLowerCase()), prompt: lines.join('\n') };
}

module.exports = {
  CANON_URL, BUDGET_MIN_H, BUDGET_MAX_H, DEFAULT_BUDGET_H, OPUS_MAX_BUDGET_H,
  defaultBudgetFor, budgetRuleText, budgetLine, reportBackLine, modelClass, syncViolations, allViolations, denyText, buildCreateArgs,
};

if (require.main === module) {
  (async () => {
    let input;
    try { input = JSON.parse(require('fs').readFileSync(0, 'utf8')); } catch { process.exit(0); } // unparseable: fail open, as the hook does
    let deps = { getIssue: async () => null, loadBudget: async () => null };
    const ti = (input && input.tool_input) || {};
    if (ti.source_url === CANON_URL && isOpus(ti.model)) {
      try {
        require('./load-env').loadEnv();
        deps = {
          getIssue: (id) => require('./linear-client.js').getIssue(id),
          loadBudget: () => require('./opus-budget.js').loadOpusBudget(),
        };
      } catch { /* policy check fails open */ }
    }
    const v = await allViolations(input, deps);
    if (v.length) {
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: denyText(v) } }) + '\n');
    }
    process.exit(0);
  })().catch((err) => {
    process.stderr.write(`[create-session-gate] ${err && err.stack ? err.stack : err}\n`);
    process.exit(1);
  });
}
