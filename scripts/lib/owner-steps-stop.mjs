#!/usr/bin/env node
// BRO-7994: a closing message that hands the owner a manual step on an outside site (Google console, GitHub settings,
// a DNS registrar, the Claude environment settings) must give steps the owner can follow on a phone: a direct link,
// numbered steps with one action each, exact on-screen names, what they will see when it worked, no jargon.
// Incident 2026-11-21: "In the Google console, add both broadwayscorecard.com addresses as authorized JavaScript
// origins on the web client starting 1084460721483-0vvpc..." with no link. The owner had to ask for a usable version.
//
// Judges only the "You need to:" / ACTION NEEDED FROM YOU block, and only when it asks for a manual action on an outside
// site (reply-only asks pass). Rules and recipes live in owner-steps.js; ids and paths stay CLEARCLOSE's job.
// Measured before wiring: 49 real messages (the incident thread plus 16 closings from 4 other sessions), 10 owner asks,
// 4 flagged (all incident instructions the owner could not use), 0 false positives.
//
// Rollout (CLAUDE.md section 19): one nudge per distinct owner block until OWNER_STEPS_BLOCKING_FROM, then two.
// Decisions that would block are logged to .cache/owner-steps-stop.log. Fails open on any error.
// Bypass: NO-OWNER-STEPS: <15+ chars>. Kill switch OWNER_STEPS_STOP_DISABLE=1. Wired in .claude/hooks/verify-edits.sh
// as [VE:OWNERSTEPS]; pinned by owner-steps-stop.test.mjs.
//
// Second class (owner 2026-12-10): a closing that asks the owner to close / mark Done / move a Linear card, or to approve
// a forced close (card-close-ask.js). Hard rule, not a nudge: checked BEFORE the NO-OWNER-STEPS bypass (that bypass is
// about missing links) and blocks up to CARD_CLOSE_BUDGET times a session instead of the rollout budget. Own kill switch
// CARD_CLOSE_ASK_STOP_DISABLE=1 (OWNER_STEPS_STOP_DISABLE=1 turns off both). Pinned by card-close-ask.test.mjs.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { isMainModule } from './is-main-module.mjs';

const require = createRequire(import.meta.url);
const { lintOwnerSteps, ownerBlock, RECIPES } = require('./owner-steps.js');
const { findCardCloseAsk, CARD_CLOSE_MESSAGE, findCardActAsk, CARD_ACT_MESSAGE } = require('./card-close-ask.js');

export const OWNER_STEPS_BLOCKING_FROM = '2026-11-28';
const BYPASS_RE = /^[ \t>*_-]*NO-OWNER-STEPS(?:\*\*)?[ \t]*:[ \t]*(\S.{14,})$/im;

export const blockBudget = (now = new Date()) => (now.toISOString().slice(0, 10) >= OWNER_STEPS_BLOCKING_FROM ? 2 : 1);

export function blockMessage(problems) {
  return [
    'BLOCKED (BRO-7994): the closing asks the owner to do something by hand on an outside site, and they cannot follow it as written (they are not technical and are often on a phone).',
    ...problems.map((p) => `- ${p.detail}`),
    'Rewrite the "You need to:" part as: a direct link, then numbered steps with one action each, the exact button and box names in quotes, and a final "You\'ll see: ..." line. No technical words or ids.',
    `Ready-made steps: node scripts/lib/owner-steps.js <${Object.keys(RECIPES).join('|')}> prints them.`,
    'If no link can exist and the wording is already plain, write NO-OWNER-STEPS: <15+ chars on why>.',
  ].join('\n');
}

// BRO-10074. Only interrupt an explicit contradiction within one update.
// References to other tools and general endorsements are not decisions.
function contradictoryHandoff(doc) {
  const idle = /^(?:nothing (?:is )?needed from you|no action (?:is )?needed|you need to:\s*nothing)[.!]?$/i;
  const choose = /^(?:choose|pick|reply|vote|decide|answer|approve)(?: (?:one|both|a (?:ticket )?design))? (?:in|via|by opening) (?:the other|another|a separate) (?:chat|session|thread)[.?!]?$/i;
  const transfer = /^(?:open|go to) linear and take (?:over|it from here)[.?!]?$/i;
  // Keep only ordinary text and emphasis. Do not turn an inline example,
  // link or omitted negation into an imperative by removing it.
  function lineText(node) {
    if (node.type === 'text') return node.value;
    if (node.type === 'break') return '\n';
    if (node.type === 'strong' || node.type === 'emphasis') return node.children.map(lineText).join('');
    return '\0';
  }
  // Quotes can span paragraphs. Keep a placeholder so an example or a
  // qualifier does not disappear just before a wrapped instruction.
  const lines = doc.children.map(node => node.type === 'paragraph'
    ? node.children.map(lineText).join('') : '\x01').join('\n')
    .replace(/“[^”]*”|"[^"]*"/g, '\0').split('\n').map(s => s.trim());
  let handoff = false;
  let noAction = false;
  for (const [i, line] of lines.entries()) {
    if (line === '\x01' || /^(?:SAFE TO ARCHIVE|KEEP OPEN|ACTION NEEDED FROM YOU)\b/i.test(line)) {
      handoff = noAction = false;
      continue;
    }
    if (idle.test(line)) noAction = true;
    // Do not interpret "you no longer need to" + a soft wrap or a
    // separate paragraph following "Example:" as a fresh instruction.
    if (!i || idle.test(lines[i - 1]) || /[.!?]$/.test(lines[i - 1])) {
      const request = line.replace(/^(?:(?:can|could|would|will) you )?(?:please )?/i, '');
      if (choose.test(request) || transfer.test(request)) handoff = true;
    }
    if (handoff && noAction) return true;
  }
  return false;
}

// BRO-10043. One rewrite hint in interactive web Codex only. Limit the grammar
// to a bare paired recommendation, explicit visual question or direct handoff conflict.
// Ignore examples and completed reports. Check the shape of inline Markdown,
// never open a path or infer what the owner approved from the text.
function needsOwnerHint(text, checkHandoff) {
  if (typeof text !== 'string' || text.length > 4096 || Buffer.byteLength(text) > 4096) return false;
  const lines = text.split(/\r?\n/);
  if (lines.length > 200) return false;
  const possibleHandoff = checkHandoff && /\b(?:linear|chat|thread|session)\b/i.test(text) && /\b(?:nothing|no action)\b/i.test(text);
  if (!possibleHandoff && !/\b(?:recommend|approve|ship|release|publish)\b/i.test(text)) return false;
  const images = new Set();
  const links = new Set();
  // Use the site's Markdown parser only on candidates. No file or network reads
  // for link targets. Ignore code, examples and destinations as prose.
  function hasLabel(node) {
    if (node.type === 'text' || node.type === 'inlineCode') return !!node.value.trim();
    return node.children?.some(hasLabel);
  }
  function read(node, inline = false) {
    if (node.type === 'text') return node.value;
    if (node.type === 'break') return '\n';
    if (node.type === 'image' || node.type === 'link') {
      const url = node.url.split('#')[0];
      const source = lines[node.position.start.line - 1];
      if (!/^(?: {4}| {0,3}\t)/.test(source) && /^(?:https?:\/\/|(?:sandbox:)?\/(?!\/))\S/i.test(url)) {
        if (node.type === 'image') images.add(url);
        else if (hasLabel(node)) links.add(url);
      }
      // Omitted labels or qualifiers must not expose an imperative.
      return '\0';
    }
    if (!node.children || node.type === 'blockquote') return inline ? '\0' : '\n';
    const paragraph = node.type === 'paragraph' || node.type === 'heading';
    const body = node.children.map(child => read(child, inline || paragraph)).join('');
    return paragraph ? body + '\n' : body;
  }
  let plain;
  try {
    const doc = require('remark').remark().parse(text);
    if (possibleHandoff && contradictoryHandoff(doc)) return true;
    plain = read(doc).replace(/“[^”]*”|"[^"]*"/g, '\0').trim();
  } catch { return false; } // Also safe before npm ci, or on a Node without require(ESM).

  // Read the first progress heading once for both checks. Keep examples and free-form text intact.
  const body = plain.replace(/^(?:(?:booking|(?:(?:ticket|visual|booking|release|session|preview)[ \t]+)?(?:checks?|previews?|review))[ \t]+·[ \t]+)?step \d+ of \d+\b[. :—-]*/i, '').trimStart();
  // Keep leading qualifiers. Ignore trailing previews, even without a final period.
  const prose = s => s.replace(/[\s\0]+$/, '').trimStart();
  const opening = prose(body.split(
    /\n(?=Nothing (?:is (?:still )?running|needed from you)|Still running|You need to|No action|Next[ :—-]|(?:SAFE TO ARCHIVE|KEEP OPEN)\b)/i,
  )[0]);
  const bare = /^(?:there are )?(?:two|2) (?:separate )?(?:(?:page|site|ticket|design|visual|layout) ){0,2}(?:changes|edits|fixes|options)(?: from the visual reviewer)?[,.!— -]+\s*i recommend both[.!]?$/i;
  let needed = bare.test(opening) ? 2 : 0;
  for (const line of body.split('\n')) {
    const visible = prose(line);
    const request = visible.replace(/^(?:DECISION NEEDED|You need to)\s*[:—-]\s*/i, '');
    const ask = request.match(/^((?:(?:may|can|should) (?:i|we) (?:ship|publish|release)|(?:(?:can|will|could) you )?approve)\b[^.?!]{0,180})\?/i)
      || request.match(/^(which [^.?!]{1,90}) should (?:i|we) (?:ship|publish|release)\?/i)
      || (request !== visible && request.match(/^(approve\b[^.?!]{1,100})(?:\.|$)/i));
    if (!ask) continue;
    // A technical design or access to the editor is not a visual approval.
    const visual = /\b(?:(?:visual|visible) (?:changes?|edits?|options?|fixes?|updates?)|screenshots?)$/i.test(ask[1]) ||
      /\b(?:which|this|the|these|new|both|two|proposed|page) (?:layout|design|redesign)s?(?: (?:options?|changes?|edits?))?$/i.test(ask[1]);
    if (visual) needed = Math.max(needed, /\b(?:two|2|both)\b/i.test(ask[1]) ? 2 : 1);
  }
  return needed > 0 && (images.size < needed || ![...links].some((url) => !images.has(url)));
}

const PREVIEW_HINT = 'Decision preview: Keep technical work with the agent and choices in this chat. Do not send the owner elsewhere to answer. Explain what changes, where, and why it matters in plain English. If a visual choice is really pending, show a distinct inline screenshot per option and link the affected page separately. Give tradeoffs, your recommendation and the default without a reply. Preserve prior decisions. Never invent evidence, approvals or a new question.';

function previewOnce(input) {
  const id = input.session_id;
  if (input.stop_hook_active || typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) return 0;
  try {
    const key = createHash('sha256').update(id).digest('hex');
    fs.writeFileSync(path.join(os.tmpdir(), 'owner-steps-preview-' + key), '', { flag: 'wx', mode: 0o600 });
    // One attempt per session, even when the output pipe is gone. A failed
    // report must not trigger a loop or consume a different check's budget.
    const hint = PREVIEW_HINT + '\n';
    return fs.writeSync(2, hint) === Buffer.byteLength(hint) ? 2 : 0;
  } catch { return 0; } // Already reminded, or unavailable storage / output.
}

/** PURE Stop-hook decision. -> { decision, reason, message?, key? } */
export function stopHookDecision({ lastMessage = '', env = process.env }) {
  const codexOwner = env.CODEX_HOOK_ADAPTER === '1' && env.CODEX_HOOK_EVENT === 'Stop' && env.BSC_CODEX_OWNER_STOP === '1';
  if (!codexOwner && env.CLAUDE_CODE_REMOTE !== 'true') return { decision: 'allow', reason: 'not a cloud session' };
  if (env.OWNER_STEPS_STOP_DISABLE === '1') return { decision: 'allow', reason: 'OWNER_STEPS_STOP_DISABLE=1' };
  const cardAsk = env.CARD_CLOSE_ASK_STOP_DISABLE === '1' ? null : findCardCloseAsk(lastMessage);
  if (cardAsk) {
    return {
      decision: 'block',
      key: 'card-close-' + createHash('sha1').update(cardAsk).digest('hex').slice(0, 12),
      reason: 'card-close-ask',
      message: `${CARD_CLOSE_MESSAGE}\nOffending ask: ${cardAsk}`,
    };
  }
  const cardAct = env.CARD_CLOSE_ASK_STOP_DISABLE === '1' ? null : findCardActAsk(lastMessage);
  if (cardAct) {
    return {
      decision: 'block',
      key: 'card-act-' + createHash('sha1').update(cardAct).digest('hex').slice(0, 12),
      reason: 'card-act-ask',
      message: `${CARD_ACT_MESSAGE}\nOffending line: ${cardAct}`,
    };
  }
  if (BYPASS_RE.test(lastMessage)) return { decision: 'allow', reason: 'NO-OWNER-STEPS bypass' };
  const problems = lintOwnerSteps(lastMessage);
  if (!problems.length && codexOwner && needsOwnerHint(lastMessage, env.CARD_CLOSE_ASK_STOP_DISABLE !== '1')) {
    return { decision: 'block', reason: 'decision-preview', message: PREVIEW_HINT };
  }
  if (!problems.length) return { decision: 'allow', reason: 'no unusable owner steps' };
  return {
    decision: 'block',
    key: createHash('sha1').update(ownerBlock(lastMessage)).digest('hex').slice(0, 12),
    reason: problems.map((p) => p.code).join(','),
    message: blockMessage(problems),
  };
}

function logHit(entry) {
  try {
    const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '.cache');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'owner-steps-stop.log'), JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n');
  } catch { /* best effort */ }
}

export const SESSION_BUDGET = 3;
// The card-close ask keeps blocking past the nudge budget, but still fails open eventually so a stop can never loop forever.
export const CARD_CLOSE_BUDGET = 5;

export function main(argv, { env = process.env, now = new Date(), stdin = null } = {}) {
  if (!argv.includes('--stop-hook')) { process.stderr.write('usage: owner-steps-stop.mjs --stop-hook  (reads the Stop hook JSON on stdin)\n'); return 0; }
  let input = {};
  try { input = JSON.parse(stdin ?? (fs.readFileSync(0, 'utf8') || '{}')); } catch { return 0; }
  const d = stopHookDecision({ lastMessage: input.last_assistant_message || '', env });
  if (d.decision !== 'block') return 0;
  if (d.reason === 'decision-preview') return previewOnce(input);
  const counter = path.join(os.tmpdir(), `owner-steps-stop-${createHash('sha1').update(String(input.transcript_path || input.session_id || '') + '\u0000' + d.key).digest('hex').slice(0, 12)}`);
  let n = 0;
  try { n = parseInt(fs.readFileSync(counter, 'utf8'), 10) || 0; } catch { /* first block */ }
  const cardClose = d.reason === 'card-close-ask' || d.reason === 'card-act-ask';
  const budget = cardClose ? CARD_CLOSE_BUDGET : blockBudget(now);
  logHit({ session: input.session_id || null, blocked: n < budget, n, budget, reason: d.reason });
  if (n >= budget) return 0;
  // A per-session cap too: the per-block key changes on every rewrite, so a block the linter can never accept (no link
  // exists) would otherwise be refused on every stop (ship-check).
  const sessionCounter = path.join(os.tmpdir(), `owner-steps-stop-s${cardClose ? 'c' : ''}-${createHash('sha1').update(String(input.transcript_path || input.session_id || '')).digest('hex').slice(0, 12)}`);
  let s = 0;
  try { s = parseInt(fs.readFileSync(sessionCounter, 'utf8'), 10) || 0; } catch { /* first block */ }
  if (s >= (cardClose ? CARD_CLOSE_BUDGET : SESSION_BUDGET)) return 0;
  try { fs.writeFileSync(counter, String(n + 1)); fs.writeFileSync(sessionCounter, String(s + 1)); } catch { /* best effort */ }
  process.stderr.write(d.message + '\n');
  return 2;
}

if (isMainModule(import.meta.url)) {
  let code = 0;
  try { code = main(process.argv.slice(2)); } catch (e) { process.stderr.write(`owner-steps-stop: internal error (failing open): ${e && e.message}\n`); code = 0; }
  process.exitCode = code;
}
