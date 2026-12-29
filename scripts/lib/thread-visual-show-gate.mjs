#!/usr/bin/env node
/**
 * thread-visual-show-gate.mjs (BRO-9346): no visual work reaches the owner from a project thread unchecked.
 *
 * Owner, Dec 14 2026, after a thread showed him a welcome email series with the wrong score badge, icon, star color and
 * mixed poster crops: "This was a really sloppy job overall." Nobody had put it next to the live site or had anyone
 * else look at it. PreToolUse on mcp__hearthbot__post_message and edit_message: a message that attaches (or links) an image file or an
 * Artifact frame is refused unless this session has
 *   1. for each image, a scripts/visual-compare.mjs phone-width (<= 480px) record against broadwayscorecard.com whose
 *      --new or --out is that image, made after it last changed, or a waiver naming it (for an Artifact: any phone
 *      comparison after its last publish); and
 *   2. an independent review after the last of those records that did not error: the /second-opinion, /ship-check or
 *      /code-review skill, or an Agent with subagent_type review-panelist; and
 *   3. a look by ChatGPT or Gemini at the pictures themselves (BRO-10228), which visual-compare.mjs records on the same
 *      row, with one line in the message saying what they said. Claude reviewers missed real problems on 3 of 4 screens.
 * Threads only (CLAUDE_CODE_ENTRYPOINT=remote_projects). Fails open on any error. Kill switch:
 * THREAD_VISUAL_SHOW_GATE_DISABLED=1. Run by .claude/hooks/worktree-enforce.sh (a thread guard already).
 */
import { readFileSync, statSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { isMainModule } from './is-main-module.mjs';

export const IMAGE_RE = /\.(?:png|jpe?g|webp|gif)$/i;
// A markdown link or image to a project image, e.g. [shot](/mnt/project-files/x/a.png): a bare path in prose is not shown.
const IMAGE_IN_TEXT_RE = /\]\((\/mnt\/project-files\/[^\s)]+\.(?:png|jpe?g|webp|gif))\)/gi;
export const REVIEW_SKILLS = new Set(['second-opinion', 'ship-check', 'code-review']);
const PUBLISH_RE = /^mcp__claude-artifacts__(?:publish_version|publish_files|edit_version)$/;
const PHONE_MAX = 480;

export function ledgerPath(env = process.env) {
  return env.VISUAL_COMPARE_LEDGER || join(env.HOME || homedir(), '.claude', 'state', 'visual-compare.jsonl');
}

export function readLedger(sessions, env = process.env) {
  const ids = new Set([].concat(sessions).filter(Boolean));
  const p = ledgerPath(env);
  if (!existsSync(p)) return [];
  return readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter((r) => r && ids.has(r.session) && (r.kind === 'compare' || r.kind === 'waiver'));
}

/** What the message shows: local image files and whether it carries an Artifact frame. */
export function shownVisuals(toolInput) {
  const files = new Set(); let frame = false;
  for (const o of (toolInput && toolInput.attached_outputs) || []) {
    if (o && o.kind === 'file' && IMAGE_RE.test(String(o.ref || ''))) files.add(resolve(o.ref)); // visual-compare.mjs records resolved paths
    if (o && o.kind === 'frame') frame = true;
  }
  for (const m of String((toolInput && toolInput.text) || '').matchAll(IMAGE_IN_TEXT_RE)) files.add(resolve(m[1]));
  return { files: [...files], frame };
}

const ms = (t) => { const n = Date.parse(t || ''); return Number.isFinite(n) ? n : 0; };

/** Timestamps of review calls that did not error, and of Artifact publishes, in the transcript. */
export function transcriptEvents(records) {
  const reviews = []; const publishes = [];
  const failed = new Set();
  for (const r of records) {
    const c = r && r.type === 'user' && r.message && r.message.content;
    if (Array.isArray(c)) for (const b of c) if (b && b.type === 'tool_result' && b.is_error) failed.add(b.tool_use_id);
  }
  for (const r of records) {
    if (!r || r.type !== 'assistant' || !Array.isArray(r.message && r.message.content)) continue;
    for (const b of r.message.content) {
      if (b.type !== 'tool_use' || failed.has(b.id)) continue;
      const inp = b.input || {};
      if (b.name === 'Skill' && REVIEW_SKILLS.has(String(inp.skill || '').split(':').pop())) reviews.push(ms(r.timestamp));
      if ((b.name === 'Agent' || b.name === 'Task') && inp.subagent_type === 'review-panelist') reviews.push(ms(r.timestamp));
      if (PUBLISH_RE.test(b.name)) publishes.push(ms(r.timestamp));
    }
  }
  return { reviews, publishes };
}

/** null when the message may go out, else the reason it may not. */
// /mnt/project-files is a network mount: a file written there gets its final mtime about a second AFTER the write
// returns (seen live: side-by-side written, ledger row at 22:22:38.5, file mtime 22:22:39.7), so a comparison made right
// after the image would never count. A few seconds of slack covers that; a real edit to the image comes far later.
export const MOUNT_SKEW_MS = 10000;

export function verdict({ toolInput, records, ledger, mtime = (f) => { try { return statSync(f).mtimeMs; } catch { return 0; } } }) {
  const { files, frame } = shownVisuals(toolInput);
  if (!files.length && !frame) return null;
  const { reviews, publishes } = transcriptEvents(records);
  const isPhone = (r) => r.kind === 'compare' && (r.phone === true || Number(r.width) <= PHONE_MAX);
  // Evidence must be about THIS work: a comparison whose new work or side-by-side output is the attached image, or a
  // waiver naming it, made after the image last changed. An Artifact has no file, so a phone comparison made after its
  // last publish counts for it.
  const covering = []; const uncovered = []; const looks = [];
  for (const f of files) {
    const since = mtime(f);
    const hit = ledger.filter((r) => ms(r.at) + MOUNT_SKEW_MS >= since && ((isPhone(r) && (r.new === f || r.out === f)) || (r.kind === 'waiver' && (r.for || []).includes(f))));
    if (hit.length) { covering.push(...hit); looks.push([f.split('/').pop(), hit]); } else uncovered.push(f.split('/').pop());
  }
  if (frame) {
    const since = Math.max(0, ...publishes);
    const hit = ledger.filter((r) => ms(r.at) >= since && (isPhone(r) || r.kind === 'waiver'));
    if (hit.length) { covering.push(...hit); looks.push(['the Artifact', hit]); } else uncovered.push('the Artifact');
  }
  const what = [...files.map((f) => f.split('/').pop()), ...(frame ? ['the Artifact'] : [])].join(', ');
  if (uncovered.length) {
    return `This message shows the owner visual work (${uncovered.join(', ')}) that was never put side by side with the live site at phone width since it last changed. `
      + 'Run: node scripts/visual-compare.mjs --live=<broadwayscorecard.com page with the same component> [--selector=<css>] --new=<your png/html/url> --width=390 --out=/mnt/project-files/<dir>/compare.png, '
      + 'open the result and fix every mismatch (badges, icons, colors, crops, copy). Only if nothing on the site is comparable: node scripts/visual-compare.mjs --waive="<why>" --for=<paths>.';
  }
  // The review must come after ALL of the evidence, so it saw the final side-by-side of every item.
  // Running it again on the same new picture (to answer what ChatGPT and Gemini said) does not make the review stale.
  const firstSeen = (r) => Math.min(ms(r.at), ...ledger.filter((x) => r.look?.digest && x.look?.digest === r.look.digest && x.kind === r.kind && x.live === r.live && x.selector === r.selector).map((x) => ms(x.at)));
  const checkedAt = Math.max(...covering.map(firstSeen));
  if (!reviews.some((t) => t >= checkedAt)) {
    return `The side-by-side for ${what} has no independent review after it. Run /second-opinion (or an Agent with subagent_type review-panelist) `
      + 'on the comparison image and the new work, at phone width, fix what it finds, then send.';
  }
  return outsideLookProblem(looks, String((toolInput && toolInput.text) || ''));
}

const LOOK_CMD = 'node scripts/visual-compare.mjs (same command as before; --context="<what changed>" helps)';
/** BRO-10228: null when ChatGPT or Gemini saw every picture and the message says what they said, else why it is held. */
export function outsideLookProblem(looks, text) {
  if (process.env.THREAD_OUTSIDE_LOOK_DISABLED === '1') return null;
  const told = /\bChatGPT\b/i.test(text) && /\bGemini\b/i.test(text);
  for (const [name, rows] of looks) {
    const look = rows.filter((r) => r.look).sort((a, b) => ms(a.at) - ms(b.at)).map((r) => r.look).pop();
    if (!look) return `ChatGPT and Gemini have not looked at ${name}. Run it again so they do: ${LOOK_CMD}${name === 'the Artifact' ? ', with a screenshot of the Artifact as --new or in --for' : ''}. A review by Claude does not replace this.`;
    const saw = ['chatgpt', 'gemini'].some((k) => look[k] && look[k].looked === true);
    if (saw && look.ok !== true) return `${name}: ${look.why || 'the outside look is not settled'}. Then run ${LOOK_CMD}.`;
    if (!saw && !told) return `Neither ChatGPT nor Gemini could look at ${name}. Run ${LOOK_CMD} once more; if both stay down, say in the message that neither ChatGPT nor Gemini could look.`;
    const down = [['chatgpt', 'ChatGPT'], ['gemini', 'Gemini']].filter(([k]) => !look[k]?.looked).map(([, n]) => n);
    if (down.length && told && !(down.length === 2 ? /\bneither\b[^.!?]{0,40}\blook/i : new RegExp(`\\b${down[0]}\\b[^.!?]{0,30}\\b(?:could not|couldn['’]t|did not|didn['’]t|was (?:not able|unable) to)(?: get to)? (?:look|see|review|be reached)`, 'i')).test(text)) {
      return `${down.join(' and ')} could not look at ${name} (${[...new Set(down.map((n) => look[n.toLowerCase()]?.error).filter(Boolean))].join('; ').slice(0, 200)}). The message must say so${down.length === 2 ? ': "neither ChatGPT nor Gemini could look"' : `, for example "${down[0]} could not look"`}.`;
    }
  }
  return told ? null : 'Say in one plain line what ChatGPT and Gemini said about these pictures (visual-compare.mjs printed a line you can use), then send.';
}

export function readTranscript(path) {
  if (!path || !existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

if (isMainModule(import.meta.url)) {
  try {
    if (process.env.CLAUDE_CODE_ENTRYPOINT !== 'remote_projects' || process.env.THREAD_VISUAL_SHOW_GATE_DISABLED === '1') process.exit(0);
    const input = JSON.parse(readFileSync(0, 'utf8'));
    // visual-compare.mjs keys rows by CLAUDE_CODE_SESSION_ID; the hook input names the session too. Either matches.
    const sessions = [input.session_id, process.env.CLAUDE_CODE_SESSION_ID];
    const why = verdict({ toolInput: input.tool_input || {}, records: readTranscript(input.transcript_path), ledger: readLedger(sessions) });
    if (why) { process.stderr.write(`BLOCKED (thread visual-show gate, BRO-9346): ${why}\n`); process.exit(2); }
  } catch (e) { process.stderr.write(`thread-visual-show-gate: skipped (${e.message})\n`); /* fail open */ }
  process.exit(0);
}
