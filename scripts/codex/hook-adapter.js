#!/usr/bin/env node
'use strict';
// scripts/codex/hook-adapter.js: run Claude's own hooks for a Codex session.
//
// BRO-4745 (owner, 2026-10-05): a Codex worker must follow the same guards
// Claude does. Codex (0.160+) fires the same hook events with nearly the same
// stdin payload (tool_name "Bash" + tool_input.command), so instead of a
// second copy of every guard, .codex/hooks.json points each event at this
// adapter, which reads .claude/settings.json at run time and runs every
// matching Claude hook command unchanged. A hook added for Claude therefore
// applies to Codex with no extra wiring, and nothing can drift.
//
// Two shape differences are bridged here:
//   1. Codex edits files with apply_patch (one envelope, many files). Claude
//      hooks expect Edit/Write with tool_input.file_path, so each file in the
//      patch becomes its own Edit/Write payload, and any block wins.
//   2. transcript_path points at a Codex rollout, which Claude's transcript
//      readers cannot parse. We write a Claude-shaped shadow transcript (user
//      and assistant text from the rollout, tool calls from a sidecar this
//      adapter appends to on every tool event) and hand the hooks that path.
//
// Usage (from .codex/hooks.json): node scripts/codex/hook-adapter.js --event PreToolUse

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SHADOW_DIR = process.env.CODEX_HOOK_ADAPTER_SHADOW_DIR || path.join(os.tmpdir(), 'codex-shadow');
const USER_SETTINGS = process.env.CODEX_HOOK_ADAPTER_USER_SETTINGS || path.join(os.homedir(), '.claude', 'settings.json');
const SHADOW_MAX_AGE_MS = 2 * 24 * 3600 * 1000;
// .codex/hooks.json gives the adapter 600s; stop short of it so a slow guard is
// reported according to the hook's failure policy before Codex kills us.
const BUDGET_MS = 570 * 1000;

// apply_patch envelope -> [{ op: 'add'|'update'|'delete', file, added }]
function parseApplyPatch(text) {
  const out = [];
  let cur = null;
  for (const raw of String(text || '').split('\n')) {
    const line = raw.replace(/\r$/, '');
    const m = /^\*\*\* (Add|Update|Delete) File: (.+?)\s*$/.exec(line);
    if (m) {
      cur = { op: m[1].toLowerCase(), file: m[2], added: [] };
      out.push(cur);
      continue;
    }
    const mv = /^\*\*\* Move to: (.+?)\s*$/.exec(line);
    if (mv && cur) { out.push({ op: 'add', file: mv[1], added: cur.added }); continue; }
    if (cur && line.startsWith('+')) cur.added.push(line.slice(1));
  }
  return out;
}

// Translate only the guard's input, never the arguments sent to the connector.
// The GitHub app uses repository_full_name and defaults file writes to the
// repository's default branch. An omitted branch on Broadwayscore means main.
const GITHUB_WRITES = new Map([
  ['create_file', 'create_or_update_file'], ['update_file', 'create_or_update_file'],
  ['delete_file', 'delete_file'], ['create_or_update_file', 'create_or_update_file'],
  ['create_branch', 'push_files'], ['update_ref', 'push_files'], ['push_files', 'push_files'],
  ['enable_auto_merge', 'enable_pr_auto_merge'], ['enable_pr_auto_merge', 'enable_pr_auto_merge'],
  ['create_pull_request', 'create_pull_request'], ['merge_pull_request', 'merge_pull_request'],
]);

// One Codex tool event -> the Claude-shaped tool events it stands for.
// apply_patch paths are relative to the session cwd; Claude's Edit/Write always
// carry absolute paths, and guards such as worktree-enforce.sh rely on that.
function toClaudeToolEvents(toolName, toolInput, cwd) {
  const input = typeof toolInput === 'string' ? { command: toolInput } : (toolInput || {});
  const github = /^mcp__codex_apps__github_(\w+)$/.exec(toolName);
  const action = github && GITHUB_WRITES.get(github[1]);
  if (action) {
    if (input.repository_full_name !== undefined && typeof input.repository_full_name !== 'string') return [];
    const names = input.repository_full_name === undefined
      ? [input.owner, input.repo] : input.repository_full_name.split('/');
    if (names.length !== 2 || !names.every(s => typeof s === 'string' && s.trim() && !s.includes('/'))) return [];
    const [owner, repo] = names;
    // Guard-only copy. A missing target may mean the default branch, so treat
    // it as main. Never mutate the connector request or infer file contents.
    const target = ['create_branch', 'update_ref'].includes(github[1]) ? input.branch_name : input.branch;
    const branch = typeof target === 'string' && target.trim() ? target : 'main';
    return [{ tool_name: `mcp__github__${action}`, tool_input: {
      ...input, owner, repo, branch,
    } }];
  }
  // The app testing gate checks for the actual image read and reviewer launch.
  if (toolName === 'view_image' && input.path) {
    return [{ tool_name: 'Read', tool_input: { file_path: path.resolve(cwd || '.', input.path) } }];
  }
  if (toolName === 'spawn_agent' && input.message) {
    return [{ tool_name: 'Agent', tool_input: { prompt: input.message, subagent_type: input.agent_type || 'general-purpose' } }];
  }
  if (toolName === 'apply_patch') {
    const patch = input.command || input.patch || input.input || '';
    const abs = (f) => (cwd && !path.isAbsolute(f) ? path.resolve(cwd, f) : f);
    return parseApplyPatch(patch).map((f) => (f.op === 'add'
      ? { tool_name: 'Write', tool_input: { file_path: abs(f.file), content: f.added.join('\n') } }
      : { tool_name: 'Edit', tool_input: { file_path: abs(f.file), old_string: '', new_string: f.added.join('\n') } }));
  }
  // write_stdin types into a running shell, so a `git push` sent that way must
  // meet the same Bash guards.
  if (toolName === 'exec_command' || toolName === 'shell' || toolName === 'write_stdin') {
    const cmd = input.command || input.cmd || input.chars;
    return [{ tool_name: 'Bash', tool_input: { command: Array.isArray(cmd) ? cmd.join(' ') : String(cmd || '') } }];
  }
  return [{ tool_name: toolName, tool_input: input }];
}

// Claude matcher semantics: empty or "*" matches everything, otherwise an
// anchored regex over the tool name ("Bash|Edit", "mcp__github__(a|b)").
function matcherMatches(matcher, value) {
  if (!matcher || matcher === '*') return true;
  try { return new RegExp(`^(?:${matcher})$`).test(value || ''); } catch { return matcher === value; }
}

function timeoutSeconds(hook) {
  const seconds = Number(hook.timeout);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : 60;
}

// Claude runs user-level (~/.claude/settings.json) and project hooks together.
// On the Mac several project hooks self-skip because a user-level copy exists,
// so reading only the project file would drop those guards for Codex.
// Identical commands run once, as Claude dedupes them.
function loadSettings(files, warnings = [], projectStops) {
  const merged = { hooks: {} };
  const seen = new Map();
  for (const file of files) {
    let s;
    try { s = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
      if (e.code !== 'ENOENT') warnings.push(`cannot read ${file} (${e.code || 'invalid settings'}), its guards did not run`);
      continue;
    }
    if (file === path.join(REPO_ROOT, '.claude', 'settings.json') &&
        (!s?.hooks || typeof s.hooks !== 'object' || !Object.keys(s.hooks).length || Array.isArray(s.hooks))) {
      warnings.push(`cannot read ${file} (no project hooks), its guards did not run`);
      continue;
    }
    for (const [event, groups] of Object.entries(s.hooks || {})) {
      for (const g of groups || []) {
        const hooks = (g.hooks || []).map(h => ({ ...h })).filter((h) => {
          const k = `${event}\0${g.matcher || ''}\0${h.command}`;
          const first = seen.get(k);
          // Keep the surviving object when the same command is also in user settings.
          if (event === 'Stop' && file === path.join(REPO_ROOT, '.claude', 'settings.json')) {
            projectStops?.add(first || h);
          }
          if (first) {
            // An advisory user copy must never mask a mandatory project guard.
            first.timeout = Math.min(timeoutSeconds(first), timeoutSeconds(h));
            if (h.onFailure === 'block') first.onFailure = 'block';
            return false;
          }
          seen.set(k, h);
          return true;
        });
        if (hooks.length) (merged.hooks[event] = merged.hooks[event] || []).push({ ...g, hooks });
      }
    }
  }
  return merged;
}

function claudeHooksFor(settings, event, matchValue) {
  const out = [];
  for (const group of (settings.hooks && settings.hooks[event]) || []) {
    if (matchValue !== undefined && !matcherMatches(group.matcher, matchValue)) continue;
    for (const h of group.hooks || []) if (h.type === 'command' && h.command) out.push(h);
  }
  return out;
}

// A user can paste the exact setup or hook text. Only the CLI can set the
// outer provenance for every content item. Count ambiguous rows as usual.
function isRecapContext(p) {
  const meta = p.internal_chat_message_metadata_passthrough?.content_item_metadata;
  if (p.role !== 'user' || !Array.isArray(meta) || !meta.length || meta.length !== p.content.length) return false;
  if (meta.every(m => m?.provenance?.type === 'agents_md' || m?.provenance?.type === 'harness')) return true;

  // Codex adds each loaded skill as its own user-role message after the question.
  // Only the CLI's single-part instruction counts as context for the recap.
  if (meta.length !== 1 || meta[0]?.provenance?.type !== 'skills') return false;
  const part = p.content[0];
  if (part?.type !== 'input_text' || typeof part.text !== 'string') return false;
  const block = part.text.trim().replaceAll('\r\n', '\n');
  if (block.includes('\r')) return false;
  const lines = block.split('\n');
  if (lines.length < 5 || lines[0] !== '<skill>' || lines.pop() !== '</skill>') return false;
  if (!/^<name>([^<>]+)<\/name>$/.exec(lines[1])?.[1].trim()) return false;
  if (!/^<path>([^<>]+)<\/path>$/.exec(lines[2])?.[1].trim()) return false;
  const body = lines.slice(3).join('\n');
  return Boolean(body.trim()) && !body.includes('<skill>') && !body.includes('</skill>');
}

function rolloutMessages(rolloutPath, ownerStop) {
  const out = [];
  let text;
  try { text = fs.readFileSync(rolloutPath, 'utf8'); } catch { return out; }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let r; try { r = JSON.parse(line); } catch { continue; }
    const p = r.payload || {};
    if (r.type !== 'response_item' || p.type !== 'message') continue;
    if (p.role !== 'user' && p.role !== 'assistant') continue;
    const body = (p.content || []).map((c) => c && c.text).filter(Boolean).join('\n');
    if (!body || (p.role === 'user' && /^<(environment_context|user_instructions|skills_instructions)/.test(body))) continue;
    const message = { ts: r.timestamp || '', role: p.role, text: body, id: p.id };
    if (ownerStop && isRecapContext(p)) message.bscRecapContext = true;
    out.push(message);
  }
  return out;
}

function readSidecar(sidecarPath) {
  const seen = new Set();
  const out = [];
  let text;
  try { text = fs.readFileSync(sidecarPath, 'utf8'); } catch { return out; }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let r; try { r = JSON.parse(line); } catch { continue; }
    if (seen.has(r.key)) continue; // every hook process for one event appends; keep one
    seen.add(r.key);
    out.push(r);
  }
  return out;
}

// Claude transcript lines, ordered by timestamp (rollout and sidecar share ISO time).
function buildShadowLines(messages, toolEvents, lastAssistantMessage) {
  const items = [];
  for (const m of messages) {
    const line = { type: m.role, timestamp: m.ts, message: { id: m.id, role: m.role, content: [{ type: 'text', text: m.text }] } };
    if (m.bscRecapContext === true) line.bscRecapContext = true;
    items.push({ ts: m.ts, line });
  }
  for (const e of toolEvents) {
    if (e.kind === 'tool_use') {
      items.push({ ts: e.ts, line: { type: 'assistant', timestamp: e.ts, message: { id: e.id, role: 'assistant', content: [{ type: 'tool_use', id: e.id, name: e.name, input: e.input }] } } });
    } else if (e.kind === 'tool_result') {
      items.push({ ts: e.ts, line: { type: 'user', timestamp: e.ts, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: e.id, content: e.content, ...(e.is_error ? { is_error: true } : {}) }] } } });
    }
  }
  items.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
  const lines = items.map((i) => i.line);
  const lastText = [...messages].reverse().find((m) => m.role === 'assistant');
  if (lastAssistantMessage && (!lastText || lastText.text !== lastAssistantMessage)) {
    const ts = new Date().toISOString();
    lines.push({ type: 'assistant', timestamp: ts, message: { id: 'codex-last', role: 'assistant', content: [{ type: 'text', text: lastAssistantMessage }] } });
  }
  return lines;
}

// Sidecar rows for one tool call. PreToolUse only shows the pending call to its
// hooks; the call is persisted at PostToolUse, so a call a guard denied never
// appears in later transcripts as if it had run.
function callId(payload) {
  if (payload.tool_use_id) return String(payload.tool_use_id);
  const h = crypto.createHash('sha1').update(JSON.stringify([payload.turn_id, payload.tool_name, payload.tool_input])).digest('hex');
  return `codex-${h.slice(0, 16)}`;
}

// Did the call fail? Claude marks failed results is_error, and guards such as
// verify-edits.sh ignore errored calls as evidence. Codex's payload carries
// only the output, so read the exit status from the rollout's completion
// record for this call, or from apply_patch's "Exit code: N" preamble.
function callFailed(payload) {
  const resp = typeof payload.tool_response === 'string' ? payload.tool_response : '';
  const m = /^Exit code: (-?\d+)/.exec(resp);
  if (m) return Number(m[1]) !== 0;
  let text; try { text = fs.readFileSync(payload.transcript_path, 'utf8'); } catch { return undefined; }
  const id = payload.tool_use_id;
  if (!id || !text.includes(id)) return undefined;
  for (const line of text.split('\n')) {
    if (!line.includes(id) || !line.includes('item_completed')) continue;
    let r; try { r = JSON.parse(line); } catch { continue; }
    const item = (r.payload && r.payload.item) || {};
    if (item.id !== id) continue;
    if (item.status === 'failed') return true;
    if (typeof item.exit_code === 'number') return item.exit_code !== 0;
  }
  return undefined;
}

// Sidecar rows for one tool call. PreToolUse only shows the pending call to its
// hooks; the call is persisted at PostToolUse, so a call a guard denied never
// appears in later transcripts as if it had run.
function toolRows(payload, claudeEvents, withResult, failed) {
  const ts = new Date().toISOString();
  const rows = [];
  const base = callId(payload);
  claudeEvents.forEach((ev, i) => {
    const id = `${base}#${i}`;
    rows.push({ key: `u:${id}`, kind: 'tool_use', ts, id, name: ev.tool_name, input: ev.tool_input });
    if (withResult) {
      const content = typeof payload.tool_response === 'string' ? payload.tool_response : JSON.stringify(payload.tool_response || '');
      rows.push({ key: `r:${id}`, kind: 'tool_result', ts, id, content, ...(failed ? { is_error: true } : {}) });
    }
  });
  return rows;
}

function pruneShadowDir(now = Date.now()) {
  let names; try { names = fs.readdirSync(SHADOW_DIR); } catch { return; }
  for (const f of names) {
    const p = path.join(SHADOW_DIR, f);
    try { if (now - fs.statSync(p).mtimeMs > SHADOW_MAX_AGE_MS) fs.unlinkSync(p); } catch { /* raced */ }
  }
}

// Tool events can fire in parallel, so each call gets its own snapshot (removed
// once its hooks finish). Other events share one stable path per session:
// verify-edits.sh keys its Stop-chain state on the transcript path.
function writeShadowTranscript(payload, perCall) {
  const sid = String(payload.session_id || `unknown-${process.ppid}`).replace(/[^A-Za-z0-9_-]/g, '');
  fs.mkdirSync(SHADOW_DIR, { recursive: true, mode: 0o700 });
  const sidecar = path.join(SHADOW_DIR, `${sid}.tools.jsonl`);
  const shadow = path.join(SHADOW_DIR, perCall ? `${sid}.${payload.hook_event_name}.${callId(payload).replace(/[^A-Za-z0-9_-]/g, '')}.jsonl` : `${sid}.jsonl`);
  return { sidecar, shadow, perCall, build(pending = [], ownerStop = false) {
    const lines = buildShadowLines(rolloutMessages(payload.transcript_path, ownerStop), [...readSidecar(sidecar), ...pending], payload.last_assistant_message);
    const tmp = `${shadow}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, lines.map((l) => JSON.stringify(l)).join('\n') + (lines.length ? '\n' : ''), { mode: 0o600 });
    fs.renameSync(tmp, shadow);
    return shadow;
  } };
}

// A hook may also require a refusal when it cannot complete (BRO-9626).
function blockingOutput(res, hook = {}) {
  if (hook.onFailure === 'block' && res.timedOut) return { reason: 'A required guard timed out. Retry after checking the guard.' };
  if (res.status === 2) return { reason: (res.stderr || res.stdout || 'blocked by hook').trim() };
  if (hook.onFailure === 'block' && res.status !== 0) {
    // A failed check can leave sensitive, incomplete output on either stream.
    return { reason: 'A required guard failed to complete. Check the guard before retrying.' };
  }
  const out = (res.stdout || '').trim();
  if (!out.startsWith('{')) return null;
  let j; try { j = JSON.parse(out); } catch { return null; }
  const hso = j.hookSpecificOutput || {};
  // "ask" would prompt a person in Claude; a Codex run has nobody to ask.
  if (j.decision === 'block' || j.continue === false || hso.permissionDecision === 'deny' || hso.permissionDecision === 'ask') {
    return { reason: j.reason || hso.permissionDecisionReason || j.stopReason || 'blocked by hook', json: j };
  }
  return null;
}

function contextText(res) {
  const out = (res.stdout || '').trim();
  if (!out) return '';
  if (out.startsWith('{')) {
    try {
      const j = JSON.parse(out);
      return (j.hookSpecificOutput && j.hookSpecificOutput.additionalContext) || j.systemMessage || '';
    } catch { /* plain text */ }
  }
  return out;
}

// Resolves to { status, stdout, stderr, timedOut } like spawnSync. Resolves
// when the hook process exits (plus a short drain), not when its pipes close:
// a hook that leaves a background child holding stdout must not stall us.
// A timeout kills the hook's process group. blockingOutput applies its policy.
function runHook(hook, payload, env, cwd, timeoutMs) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let done = false;
    let child;
    const finish = (status, timedOut = false) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { child.stdout.destroy(); child.stderr.destroy(); } catch { /* gone */ }
      resolve({ status, stdout, stderr, timedOut });
    };
    try { child = spawn('bash', ['-c', hook.command], { cwd, env, detached: true }); } catch (e) {
      resolve({ status: 1, stdout: '', stderr: String(e.message), timedOut: false });
      return;
    }
    const timer = setTimeout(() => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } }
      finish(null, true);
    }, Math.max(1000, timeoutMs));
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (e) => { stderr += e.message; finish(1); });
    child.on('close', (code) => finish(code));
    child.on('exit', (code) => setTimeout(() => finish(code), 250));
    child.stdin.on('error', () => { /* hook exited without reading stdin */ });
    child.stdin.end(JSON.stringify(payload));
  });
}

function hookName(hook) {
  const m = /([\w.-]+\.(?:sh|mjs|js|py))/.exec(hook.command);
  return m ? m[1] : hook.command.slice(0, 60);
}

// The unattended runner (scripts/codex/daily-runner.js) is not an interactive
// session: it never lands, closes cards or ends a turn for the owner, and the
// runner itself commits, tests and gets an independent review. So Claude's
// session-lifecycle gates (Stop = verify-edits.sh, SessionStart bootstrap,
// PreCompact, prompt hooks) and its push/merge landing gates do not run there.
// verify-edits.sh blocked runner attempts and Codex answered with nested
// ship-checks. Every tool guard not named here (broadcast, worktree, infra-plan
// review, skill redaction, main guard, ...) still runs, and a new one applies
// to the runner by default.
const RUNNER_SKIPPED_TOOL_HOOKS = new Set([
  'pre-push-visual-gate.sh', 'pre-push-review-gate.sh', 'pre-push-land-preflight.sh', 'pre-merge-review-gate.sh',
]);
// BRO-7636: what stands in for each skipped hook on the runner (a hook skipped with no named
// replacement is a silent parity gap). Each value names a symbol that must exist in daily-runner.js;
// tests/unit/codex-parity.test.mjs checks both directions.
const RUNNER_HOOK_REPLACEMENTS = {
  'pre-push-visual-gate.sh': 'uiHold',
  'pre-push-review-gate.sh': 'runCheck',
  'pre-push-land-preflight.sh': 'landPreflight',
  'pre-merge-review-gate.sh': 'runCheck',
};
const TOOL_EVENTS = new Set(['PreToolUse', 'PostToolUse']);

// Runner profile: the runner's worktree is always <repo>/.claude/worktrees/codex-runner,
// and Codex runs this adapter from the session's git toplevel, so the adapter's own
// location says whether this is a runner attempt. Deliberately no env switch: nothing a
// session exports can turn the gates off.
function isRunnerProfile(repoRoot = REPO_ROOT) {
  return path.basename(repoRoot) === 'codex-runner' && path.basename(path.dirname(repoRoot)) === 'worktrees'
    && path.basename(path.dirname(path.dirname(repoRoot))) === '.claude';
}

// BRO-9929. The reminder is interactive only. Numbered runner slots retain
// all their normal hooks. Never use this predicate for hook exemptions.
function isRunnerSlot(root) {
  return isRunnerProfile(root) || (
    /^codex-runner-[1-9]\d*$/.test(path.basename(root))
    && isRunnerProfile(path.join(path.dirname(root), 'codex-runner'))
  );
}

/** True when a runner-profile Codex run skips this Claude hook. */
function runnerSkipsHook(hookEvent, hook) {
  if (!TOOL_EVENTS.has(hookEvent)) return true;
  return RUNNER_SKIPPED_TOOL_HOOKS.has(hookName(hook));
}

function emitBlock(hookEvent, reason) {
  if (hookEvent === 'PreToolUse') {
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }) + '\n');
  } else {
    process.stdout.write(JSON.stringify({ decision: 'block', reason }) + '\n');
  }
}

async function main() {
  const evIdx = process.argv.indexOf('--event');
  const event = evIdx > 0 ? process.argv[evIdx + 1] : null;
  let payload;
  try { payload = JSON.parse(fs.readFileSync(0, 'utf8') || '{}'); } catch {
    if (event === 'PreToolUse') emitBlock(event, 'Unreadable tool event. The project guards could not check this call.');
    return;
  }
  const hookEvent = event || payload.hook_event_name;
  if (!hookEvent) process.exit(0);
  const runner = isRunnerProfile();
  // Nothing runs for a session event in the runner profile: skip before any I/O.
  if (runner && !TOOL_EVENTS.has(hookEvent)) return;
  if (hookEvent === 'PreToolUse' && !payload.tool_name) {
    emitBlock(hookEvent, 'Missing tool name. The project guards could not check this call.');
    return;
  }
  // Debug the routing only. Payloads may contain private conversations and keys.
  if (process.env.CODEX_HOOK_ADAPTER_LOG) {
    const route = { hook_event_name: hookEvent, tool_name: payload.tool_name };
    try { fs.appendFileSync(process.env.CODEX_HOOK_ADAPTER_LOG, JSON.stringify(route) + '\n', { mode: 0o600 }); } catch { /* debug only */ }
  }

  const projectSettings = path.join(REPO_ROOT, '.claude', 'settings.json');
  const warnings = [];
  const projectStops = new Set();
  const settings = loadSettings([USER_SETTINGS, projectSettings], warnings, projectStops);
  if (!fs.existsSync(projectSettings) || warnings.some(w => w.startsWith('cannot read ' + projectSettings + ' '))) {
    const detail = 'Cannot read project guards. Check .claude/settings.json.';
    if (TOOL_EVENTS.has(hookEvent) || hookEvent === 'Stop') emitBlock(hookEvent, detail);
    else process.stderr.write(detail + '\n');
    return;
  }

  const cwd = payload.cwd && fs.existsSync(payload.cwd) ? payload.cwd : REPO_ROOT;
  // Claude's prompt capture can forward owner messages to a private repository.
  // Sharing its safety rules does not authorize exporting another client's chats.
  const env = { ...process.env, CLAUDE_PROJECT_DIR: REPO_ROOT, CLAUDE_CODE_SESSION_ID: payload.session_id || '',
    CODEX_HOOK_ADAPTER: '1', CODEX_HOOK_EVENT: hookEvent, OWNER_VOICE_DISABLED: '1', OWNER_VOICE_NO_SINK: '1' };
  // BRO-10040. Only add reporting checks for a named project session.
  // Never infer this from an inherited variable or change the worker's other gates.
  env.BSC_CODEX_OWNER_STOP = '0';
  const ownerStop = event === 'Stop' && payload.hook_event_name === event &&
    typeof payload.session_id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(payload.session_id) &&
    !isRunnerSlot(REPO_ROOT);
  const isTool = hookEvent === 'PreToolUse' || hookEvent === 'PostToolUse';
  const claudeEvents = isTool ? toClaudeToolEvents(payload.tool_name, payload.tool_input, cwd) : [null];
  // An unreadable edit or connector target cannot skip its guard.
  if (isTool && !claudeEvents.length) {
    if (hookEvent === 'PreToolUse') {
      emitBlock(hookEvent, `The Codex hook adapter could not read this ${payload.tool_name} call. Check the inputs and retry.`);
    }
    return;
  }

  // Stop requires the Claude-shaped transcript for its evidence checks.
  // Other guards can check an individual operation without it.
  let transcriptPath = payload.transcript_path;
  let shadow = null;
  try {
    if (hookEvent === 'SessionStart') pruneShadowDir();
    shadow = writeShadowTranscript(payload, isTool);
    let pending = [];
    if (hookEvent === 'PreToolUse') pending = toolRows(payload, claudeEvents, false);
    else if (hookEvent === 'PostToolUse') {
      fs.appendFileSync(shadow.sidecar, toolRows(payload, claudeEvents, true, callFailed(payload)).map((r) => JSON.stringify(r)).join('\n') + '\n', { mode: 0o600 });
    }
    transcriptPath = shadow.build(pending, ownerStop);
  } catch (e) {
    if (hookEvent === 'Stop') {
      emitBlock(hookEvent, 'The local guard transcript is unavailable. Restore its writable private directory and retry.');
      return;
    }
    warnings.push(`shadow transcript unavailable (${e.message})`);
  }

  try {
    const deadline = Date.now() + BUDGET_MS;
    const context = [];
    // Files of one apply_patch run in order (Claude would see separate calls);
    // the hooks for one call run in parallel, as Claude runs them.
    for (const ce of claudeEvents) {
      const start = payload.source === 'fork' ? 'resume' : (payload.source || 'startup');
      const matchValue = isTool ? ce.tool_name : (hookEvent === 'SessionStart' ? start : undefined);
      const claudePayload = { ...payload, hook_event_name: hookEvent, transcript_path: transcriptPath,
        ...(hookEvent === 'SessionStart' ? { source: start } : {}), ...(ce || {}) };
      // Adding a Claude alias must not take away a native Codex guard. A
      // wildcard or combined matcher names the same hook object and runs once.
      const native = new Set(isTool && ce.tool_name !== payload.tool_name &&
        /^(mcp__codex_apps__github_\w+|view_image|spawn_agent)$/.test(payload.tool_name)
        ? claudeHooksFor(settings, hookEvent, payload.tool_name) : []);
      const hooks = [...new Set([...native, ...claudeHooksFor(settings, hookEvent, matchValue)])].filter((h) =>
        !(runner && runnerSkipsHook(hookEvent, h)) &&
        !(hookEvent === 'UserPromptSubmit' && h.command.includes('owner-voice-capture.')));
      if (hookEvent === 'PreToolUse' && hooks.some(h => h.onFailure === 'block' &&
          h.command.includes('.claude/hooks/github-main-guard.sh') &&
          !fs.existsSync(path.join(REPO_ROOT, '.claude/hooks/github-main-guard.sh')))) {
        emitBlock(hookEvent, 'The required GitHub write guard is missing. Restore it before retrying.');
        return;
      }
      const original = { ...payload, hook_event_name: hookEvent, transcript_path: transcriptPath };
      const results = await Promise.all(hooks.map((hook) => runHook(hook, native.has(hook) ? original : claudePayload,
        ownerStop && projectStops.has(hook) && hook.command.includes('.claude/hooks/verify-edits.sh')
          ? { ...env, BSC_CODEX_OWNER_STOP: '1' } : env, cwd,
        Math.min(timeoutSeconds(hook) * 1000, deadline - Date.now()))));
      for (let i = 0; i < results.length; i++) {
        const res = results[i];
        const block = blockingOutput(res, hooks[i]);
        if (block) { emitBlock(hookEvent, block.reason); return; }
        // Claude shows a crashed or timed-out guard to the user; so do we.
        if (res.timedOut) warnings.push(`guard ${hookName(hooks[i])} timed out and did not decide`);
        else if (res.status !== 0) warnings.push(`guard ${hookName(hooks[i])} failed (exit ${res.status}): ${(res.stderr || '').trim().slice(0, 300)}`);
        const text = contextText(res);
        if (text) context.push(text);
      }
    }
    if (hookEvent === 'SessionStart' && !isRunnerSlot(REPO_ROOT)) {
      context.push('Interactive Codex delivery: follow AGENTS.md. For authorized work, run Claude’s checks, follow land/<name> and verify production or the affected workflow. No owner PR handoff.');
      context.push('Keep owner updates short and plain. Say what changed (tested or live), what is still running or next, then what the owner needs to do, even if nothing. Keep evidence on the card. End with the project verdict.');
      context.push('Before that last line, restate any DECISION NEEDED without making the owner scroll. Name the affected page or feature, impact, options, tradeoffs, recommendation and default. Show a screenshot inline for each visual choice. Make one reply enough.');
    }
    if (warnings.length) context.push(`codex hook-adapter: ${warnings.join('; ')}`);
    if (context.length && (hookEvent === 'SessionStart' || hookEvent === 'UserPromptSubmit')) {
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: hookEvent, additionalContext: context.join('\n\n') } }) + '\n');
    } else if (context.length) {
      process.stdout.write(JSON.stringify({ systemMessage: context.join('\n\n').slice(0, 4000) }) + '\n');
    }
  } finally {
    if (shadow && shadow.perCall) { try { fs.unlinkSync(shadow.shadow); } catch { /* not written */ } }
  }
}

if (require.main === module) {
  // A crash must not quietly switch the guards off: refuse the tool call.
  main().catch(() => {
    const detail = 'The Codex hook adapter failed. Check project settings and guard registration.';
    process.stderr.write(detail + '\n');
    const event = process.argv[process.argv.indexOf('--event') + 1];
    if (TOOL_EVENTS.has(event) || event === 'Stop') emitBlock(event, detail);
  });
}

module.exports = { parseApplyPatch, toClaudeToolEvents, matcherMatches, loadSettings, claudeHooksFor, buildShadowLines, toolRows, callFailed, runHook, blockingOutput, contextText, isRunnerProfile, runnerSkipsHook, RUNNER_SKIPPED_TOOL_HOOKS, RUNNER_HOOK_REPLACEMENTS };
