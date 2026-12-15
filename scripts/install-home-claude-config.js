#!/usr/bin/env node
'use strict';
/**
 * scripts/install-home-claude-config.js: give cloud sessions that start in
 * /home/user this repo's hooks, slash commands, skills and agents (BRO-5221).
 *
 * A cloud session's working directory is /home/user whenever it holds more than
 * one repo (the usual phone setup: each repo is passed with --add-dir, which
 * loads the repo's commands but never its hooks) or was started by
 * create_session with a source_url not spelled exactly like the repo. Claude
 * Code then reads /home/user/.claude as the project config, and nothing was
 * there: no Stop finish-chain gate, no create_session URL guard, no SessionStart
 * setup, and for the second shape no /ship-check, /what-else or /wrap-up either
 * (incident: session_01SBtqUQy2vUqYa7GK6mAnCU, 2026-10-12).
 *
 * This writes <target>/.claude/settings.json with every hook in this repo's
 * .claude/settings.json, each routed through .claude/hooks/lib/home-hook-runner.sh
 * (which keeps tool hooks off the other repos' work), and symlinks
 * <target>/.claude/commands, skills and agents (review-panelist,
 * repo-sweeper: /ship-check needs them) to this repo's. A session whose working
 * directory is this checkout never reads <target>/.claude, so it is unaffected.
 * The hook commands find the checkout at run time, so a re-clone or a rename of
 * the checkout's directory case does not break them; the hook LIST is fixed at
 * install time, so run this again after adding a hook (--check reports drift).
 *
 * Run it from the cloud environment's setup script (runs after the clones,
 * before Claude starts):
 *   the one-line loop in .claude/CLOUD.md, "Owner one-time setup" (it globs
 *   the checkouts under /home/user and runs this file from each).
 *
 * Project threads (BRO-9168): a Claude Projects thread (CLAUDE_CODE_ENTRYPOINT=remote_projects,
 * HOME=/root) reads no project settings at all, so /home/user/.claude/settings.json never fires
 * there; only user settings ($HOME/.claude/settings.json) load. When the target is the cloud
 * /home/user and $HOME is elsewhere, this also merges the THREAD_HOOKS below into
 * $HOME/.claude/settings.json, each gated on that entrypoint so ordinary sessions (which get them
 * as project settings) never run them twice. Owner decision 2026-12-11: the safety guards on in
 * threads and the send_later block off. BRO-9346 (owner, Dec 14 2026): the Stop chain is ON in threads too. It is
 * not wired here: the setup script's Stop hook (stall-stop-bootstrap.sh) already runs verify-edits.sh, which in a
 * thread drops its stall-only restriction and reads the thread's closing via scripts/lib/thread-stop-input.mjs. The file's other
 * content (autoMode, the setup script's stall Stop hook) is kept; ours carry THREAD_MARK.
 *
 * Usage: node scripts/install-home-claude-config.js [--target <dir>] [--check | --uninstall] [--adopt-hookless-settings]
 *   --target defaults to the directory holding this checkout (/home/user in cloud,
 *   which is $HOME there; $HOME needs CLAUDE_CODE_REMOTE=true).
 */
require('./lib/cli-help').exitOnHelp(module);

const fs = require('fs');
const os = require('os');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..');
const MARK_KEY = '_generatedBy';
const MARK = 'Broadwayscore scripts/install-home-claude-config.js (BRO-5221). Regenerated on install; do not edit by hand.';
const RUNNER_REL = '.claude/hooks/lib/home-hook-runner.sh';
const LINKS = ['commands', 'skills', 'agents'];
const HOOK_RE = /\.claude\/hooks\/([A-Za-z0-9._-]+\.sh)/;

// Shell that finds the checkout under <target> at run time and runs one hook through
// the runner. Case-insensitive on the directory name; fails open (exit 0).
function hookCommand(target, hookName) {
  const t = target.replace(/'/g, `'\\''`);
  // The exact name first, so a stale lowercase clone never wins on collation order.
  return `R=""; for d in '${t}'/Broadwayscore/ '${t}'/*/; do [ -f "\${d}${RUNNER_REL}" ] && [ -f "\${d}scripts/install-home-claude-config.js" ] && { R="\${d%/}"; break; }; done; `
    + `[ -n "$R" ] && exec bash "$R/${RUNNER_REL}" ${hookName}; exit 0`;
}

// Repo settings keys copied as-is: the context window (env) and default effort (BRO-6684).
const SPEND_KEYS = ['env', 'effortLevel'];
// What this installer last wrote for them, so an owner's own values are told apart on every run.
const SPEND_RECORD_KEY = '_installedSpend';
// permissions.allow rules (BRO-7526): without them a multi-repo session prompts for every
// allowed MCP tool, because only a one-repo session reads the repo's .claude/settings.json.
const ALLOW_RECORD_KEY = '_installedAllow';
// claudeMdExcludes (BRO-9352): nested CLAUDE.md files too big to auto-load (the 127KB workflow
// reference). Merged like allow rules: repo patterns plus the owner's own, ours recorded.
const EXCLUDES_KEY = 'claudeMdExcludes';
const EXCLUDES_RECORD_KEY = '_installedClaudeMdExcludes';
const stringsOf = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);

/** Repo patterns first, then the owner's own (what they had that we did not record). */
function mergeExcludes(repoList, existing, preserve) {
  const recorded = new Set(preserve ? stringsOf(existing && existing[EXCLUDES_RECORD_KEY]) : []);
  const had = new Set(preserve ? stringsOf(existing && existing[EXCLUDES_KEY]) : []);
  const ownerList = [...had].filter((x) => !recorded.has(x) && !repoList.includes(x));
  const ours = repoList.filter((x) => recorded.has(x) || !had.has(x));
  return { list: [...repoList, ...ownerList], ours };
}

const allowOf = (settings) => {
  const a = settings && settings.permissions && settings.permissions.allow;
  return Array.isArray(a) ? a.filter((x) => typeof x === 'string') : [];
};

// The owner's part of a settings file: env entries and effortLevel that differ from what we wrote.
function ownerSpend(existing) {
  const ours = (existing && existing[SPEND_RECORD_KEY]) || {};
  const env = Object.fromEntries(Object.entries((existing && existing.env) || {}).filter(([k, v]) => !(ours.env && ours.env[k] === v)));
  const effort = existing && existing.effortLevel !== undefined && existing.effortLevel !== ours.effortLevel ? existing.effortLevel : undefined;
  return { env, effortLevel: effort };
}

// Repo spend keys merged under the owner's own values: env per entry, effortLevel whole.
function mergeSpend(repoSpend, owner) {
  const out = {};
  const env = { ...(repoSpend.env || {}), ...owner.env };
  if (Object.keys(env).length) out.env = env;
  const effort = owner.effortLevel !== undefined ? owner.effortLevel : repoSpend.effortLevel;
  if (effort !== undefined) out.effortLevel = effort;
  return out;
}

// The generated settings for <target>: every hook in the repo settings, same
// events, matchers and timeouts, commands rewritten to hookCommand().
function buildSettings(repoSettings, target) {
  const hooks = {};
  const wired = [];
  for (const [event, groups] of Object.entries(repoSettings.hooks || {})) {
    for (const group of groups) {
      const out = [];
      for (const h of group.hooks || []) {
        const m = HOOK_RE.exec(h.command || '');
        if (h.type !== 'command' || !m) continue;
        out.push({ ...h, command: hookCommand(target, m[1]) });
        wired.push(`${event}:${m[1]}`);
      }
      if (!out.length) continue;
      const g = { ...group, hooks: out };
      (hooks[event] = hooks[event] || []).push(g);
    }
  }
  // BRO-6684: the spend knobs too. Without them a multi-repo session (the app's default)
  // ran with the 1M context window and no effort default; the Oct 25-31 coordinator hit 780k.
  const spend = {};
  for (const key of SPEND_KEYS) if (repoSettings[key] !== undefined) spend[key] = repoSettings[key];
  return { settings: { [MARK_KEY]: MARK, ...spend, hooks }, wired, allow: allowOf(repoSettings) };
}

// BRO-9168: the hooks project threads run from user settings (owner's list, 2026-12-11, plus
// infra-post-write-audit, the PostToolUse half of infra-plan-review-gate). Every PreToolUse and
// PostToolUse hook in .claude/settings.json is in exactly one of these two lists (test-enforced),
// so a new hook is a deliberate on/off call, never silently on in threads.
const THREAD_HOOKS = [
  'worktree-enforce.sh', 'pre-push-visual-gate.sh', 'pre-push-review-gate.sh', 'pre-push-land-preflight.sh',
  'pr-write-guard.sh', 'block-resend-broadcasts.sh', 'bulk-dispatch-loop-guard.sh', 'github-main-guard.sh',
  'infra-plan-review-gate.sh', 'infra-post-write-audit.sh',
  // BRO-9346 (owner, Dec 14: "same checks as my sessions"): these three are safety guards too.
  'land-cancel-guard.sh', 'check-skill-redaction.sh', 'enterworktree-guard.sh',
];
const THREAD_OFF = {
  'block-prompting-remote-tools.sh': 'owner 2026-12-11: threads schedule their own check-ins with send_later',
  'pre-merge-review-gate.sh': 'not in the owner list (threads never merge PRs)',
  'allow-linear-writes.sh': 'a permission auto-allow, not a guard',
};
const THREAD_EVENTS = ['PreToolUse', 'PostToolUse'];
const THREAD_GATE = '[ "$CLAUDE_CODE_ENTRYPOINT" = remote_projects ] || exit 0; ';
const THREAD_MARK = ' # bsc-thread-hooks (install-home-claude-config.js, BRO-9168)';
const isThreadHook = (h) => !!h && typeof h.command === 'string' && h.command.endsWith(THREAD_MARK);

// The thread hook groups: same matchers, timeouts and runner command as the /home/user wiring.
function buildThreadHooks(repoSettings, target) {
  const out = {};
  for (const event of THREAD_EVENTS) {
    for (const group of (repoSettings.hooks || {})[event] || []) {
      const hooks = [];
      for (const h of group.hooks || []) {
        const m = HOOK_RE.exec(h.command || '');
        if (h.type !== 'command' || !m || !THREAD_HOOKS.includes(m[1])) continue;
        hooks.push({ ...h, command: THREAD_GATE + hookCommand(target, m[1]) + THREAD_MARK });
      }
      if (hooks.length) (out[event] = out[event] || []).push({ ...group, hooks });
    }
  }
  return out;
}

// Thread wiring applies only to the cloud layout: target /home/user (BSC_CLOUD_HOME in tests),
// on Linux, with $HOME somewhere else. A Mac run, a --target elsewhere or a worktree run never
// touches the real ~/.claude/settings.json.
function threadSettingsPath(target) {
  const real = (x) => { try { return fs.realpathSync(x); } catch { return path.resolve(x); } };
  const cloudHome = process.env.BSC_CLOUD_HOME || '/home/user';
  if (process.platform !== 'linux' || path.resolve(target) !== path.resolve(cloudHome)) return null;
  if (real(os.homedir()) === real(target)) return null;
  return path.join(os.homedir(), '.claude', 'settings.json');
}

// The merged user settings, or { skip: reason } when the file is not safe to touch.
// repoExcludes (BRO-9352): project threads read only this file, so the repo's claudeMdExcludes go
// here too, merged and recorded the same way as in /home/user.
function mergeThreadHooks(text, threadHooks, remove = false, repoExcludes = []) {
  let cur = {};
  if (text !== null) {
    try { cur = JSON.parse(text); } catch { return { skip: 'is not valid JSON; left alone' }; }
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return { skip: 'is not a JSON object; left alone' };
  }
  if (cur.hooks !== undefined && (!cur.hooks || typeof cur.hooks !== 'object' || Array.isArray(cur.hooks))) return { skip: 'has a hooks value that is not an object; left alone' };
  const hooks = { ...(cur.hooks || {}) };
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) return { skip: `has hooks.${event} that is not a list; left alone` };
    const kept = [];
    for (const g of groups) {
      if (!g || !Array.isArray(g.hooks) || !g.hooks.some(isThreadHook)) { kept.push(g); continue; }
      const rest = g.hooks.filter((h) => !isThreadHook(h));
      if (rest.length) kept.push({ ...g, hooks: rest });
    }
    if (kept.length) hooks[event] = kept; else delete hooks[event];
  }
  if (!remove) for (const [event, groups] of Object.entries(threadHooks)) hooks[event] = [...(hooks[event] || []), ...groups];
  const next = { ...cur };
  if (Object.keys(hooks).length) next.hooks = hooks; else delete next.hooks;
  if (cur[EXCLUDES_KEY] !== undefined && !Array.isArray(cur[EXCLUDES_KEY])) return { settings: next }; // not ours to fix
  const ex = mergeExcludes(remove ? [] : repoExcludes, cur, true);
  delete next[EXCLUDES_KEY];
  delete next[EXCLUDES_RECORD_KEY];
  if (ex.list.length) next[EXCLUDES_KEY] = ex.list;
  if (ex.ours.length) next[EXCLUDES_RECORD_KEY] = ex.ours;
  return { settings: next };
}

// null only when the file is absent; any other read error throws, so the file is left alone.
function readText(p) {
  try { return fs.readFileSync(p, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}

// Install (or remove) the thread hooks. Never throws: the /home/user install's result stands alone.
// Returns a list of messages; drift entries start with DRIFT when check is set.
function syncThreadHooks(target, { check = false, remove = false } = {}) {
  const p = threadSettingsPath(target);
  if (!p) return [];
  try {
    const repoSettings = readJson(path.join(REPO_ROOT, '.claude', 'settings.json'));
    if (!repoSettings) return [`WARN: cannot read .claude/settings.json; ${p} not updated`];
    const threadHooks = buildThreadHooks(repoSettings, target);
    const text = readText(p);
    const r = mergeThreadHooks(text, threadHooks, remove, stringsOf(repoSettings[EXCLUDES_KEY]));
    // A file we must not touch is a warning, never drift: re-installing cannot fix it, and the
    // session-start repair would otherwise blame /home/user on every start.
    if (r.skip) { console.error(`[home-claude-config] WARN: ${p} ${r.skip}; thread hooks not installed`); return []; }
    const next = JSON.stringify(r.settings, null, 2) + '\n';
    // Compare content, not bytes: the setup script's python rewrites the file in its own format.
    if (check) return text !== null && JSON.stringify(JSON.parse(text)) === JSON.stringify(r.settings) ? [] : [`DRIFT: ${p} thread hooks missing or out of date`];
    if (next === text || (text === null && remove)) return [];
    JSON.parse(next); // never write what will not parse back
    fs.mkdirSync(path.dirname(p), { recursive: true });
    if (readText(p) !== text) return [`WARN: ${p} changed while merging; thread hooks not installed, run again`];
    const tmp = `${p}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, next);
    fs.renameSync(tmp, p);
    const n = Object.values(threadHooks).flat().reduce((a, g) => a + g.hooks.length, 0);
    return [remove ? `removed thread hooks from ${p}` : `wired ${n} thread hooks into ${p}`];
  } catch (e) {
    return [`WARN: thread hooks not updated: ${e.message}`];
  }
}

function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

function plan(target, adoptHookless = false) {
  const repoSettings = readJson(path.join(REPO_ROOT, '.claude', 'settings.json'));
  if (!repoSettings) throw new Error('cannot read .claude/settings.json in this checkout');
  const { settings, wired, allow: repoAllow } = buildSettings(repoSettings, target);
  const repoSpend = Object.fromEntries(SPEND_KEYS.filter((k) => settings[k] !== undefined).map((k) => [k, settings[k]]));
  const links = LINKS
    .filter((name) => fs.existsSync(path.join(REPO_ROOT, '.claude', name)))
    .map((name) => ({ name, from: path.join(target, '.claude', name), to: path.join(REPO_ROOT, '.claude', name) }));
  const settingsPath = path.join(target, '.claude', 'settings.json');
  const existing = readJson(settingsPath);
  const isObject = existing && typeof existing === 'object' && !Array.isArray(existing);
  const mayAdopt = !!(adoptHookless && isObject && !Object.hasOwn(existing, 'hooks') && !Object.hasOwn(existing, MARK_KEY));
  const preserve = isObject && (existing[MARK_KEY] === MARK || mayAdopt);
  const merged = preserve ? { ...existing, ...settings } : { ...settings };
  // The owner's own env entries / effortLevel survive every run; ours are recorded (BRO-6684).
  const owner = preserve ? ownerSpend(existing) : { env: {} };
  for (const key of [...SPEND_KEYS, SPEND_RECORD_KEY]) delete merged[key]; // fixed key order: re-runs write nothing
  Object.assign(merged, mergeSpend(repoSpend, owner));
  if (Object.keys(repoSpend).length) merged[SPEND_RECORD_KEY] = repoSpend;
  // The repo's allow rules ahead of the owner's own. Ours are the repo rules the owner did not
  // already have (an owner rule that matches a repo rule stays theirs through uninstall); the record
  // is what a later run and --uninstall take back. permissions and the record are rebuilt at a fixed
  // spot so re-runs write nothing. A malformed owner permissions/allow (not an object/array) is left untouched.
  const ownerPerms = preserve && existing.permissions && typeof existing.permissions === 'object' && !Array.isArray(existing.permissions) ? existing.permissions : null;
  const perms = ownerPerms ? { ...ownerPerms } : {};
  const badShape = preserve && existing.permissions !== undefined && !ownerPerms; // permissions is not an object
  const malformed = badShape || (!!ownerPerms && ownerPerms.allow !== undefined && !Array.isArray(ownerPerms.allow));
  const recorded = new Set(preserve && Array.isArray(existing[ALLOW_RECORD_KEY]) ? existing[ALLOW_RECORD_KEY] : []);
  const had = new Set(preserve ? allowOf(existing) : []);
  const ours = malformed ? [] : repoAllow.filter((x) => recorded.has(x) || !had.has(x));
  if (!malformed) {
    const ownerAllow = [...had].filter((x) => !recorded.has(x) && !repoAllow.includes(x));
    const allowList = [...repoAllow, ...ownerAllow];
    if (allowList.length) perms.allow = allowList; else delete perms.allow;
  }
  delete merged.permissions;
  delete merged[ALLOW_RECORD_KEY];
  if (badShape) merged.permissions = existing.permissions;
  else if (Object.keys(perms).length) merged.permissions = perms;
  if (ours.length) merged[ALLOW_RECORD_KEY] = ours;
  const malformedExcludes = preserve && existing[EXCLUDES_KEY] !== undefined && !Array.isArray(existing[EXCLUDES_KEY]);
  const ex = mergeExcludes(stringsOf(repoSettings[EXCLUDES_KEY]), existing, preserve);
  const keepOwnerExcludes = malformedExcludes ? existing[EXCLUDES_KEY] : undefined;
  delete merged[EXCLUDES_KEY];
  delete merged[EXCLUDES_RECORD_KEY];
  if (malformedExcludes) merged[EXCLUDES_KEY] = keepOwnerExcludes; // not ours to fix
  else if (ex.list.length) merged[EXCLUDES_KEY] = ex.list;
  if (!malformedExcludes && ex.ours.length) merged[EXCLUDES_RECORD_KEY] = ex.ours;
  return { settingsPath, settings: merged, wired, links, mayAdopt, repoSpend };
}

// Problems that make installing unsafe; empty when it is fine to write.
function refusals(target, p) {
  const out = [];
  const real = (x) => { try { return fs.realpathSync(x); } catch { return path.resolve(x); } };
  const home = real(os.homedir());
  // In cloud, /home/user IS $HOME and ~/.claude is the only place Claude Code loads
  // (BRO-6126), so the cloud setup line and runner set CLAUDE_CODE_REMOTE=true to
  // allow it. Without it $HOME is refused: on a Mac it would fire every hook twice.
  if (real(target) === home && process.env.CLAUDE_CODE_REMOTE !== 'true') {
    out.push(`target ${target} is $HOME: its .claude/settings.json would be user settings and fire every hook twice in single-repo sessions (cloud: run with CLAUDE_CODE_REMOTE=true)`);
  }
  if (path.resolve(target) === REPO_ROOT || REPO_ROOT.startsWith(path.resolve(target, '.claude') + path.sep)) {
    out.push(`target ${target} is this checkout`);
  }
  const existing = readJson(p.settingsPath);
  if (fs.existsSync(p.settingsPath) && (!existing || existing[MARK_KEY] !== MARK) && !p.mayAdopt) {
    out.push(`${p.settingsPath} exists and was not written by this script; leaving it alone`);
  }
  for (const l of p.links) {
    let st = null;
    try { st = fs.lstatSync(l.from); } catch { /* absent */ }
    if (st && !st.isSymbolicLink()) out.push(`${l.from} exists and is not a symlink; leaving it alone`);
  }
  return out;
}

function drift(p) {
  const out = [];
  const existing = readJson(p.settingsPath);
  if (!existing || JSON.stringify(existing) !== JSON.stringify(p.settings)) out.push(`${p.settingsPath} is missing or out of date`);
  for (const l of p.links) {
    let cur = null;
    try { cur = fs.readlinkSync(l.from); } catch { /* absent */ }
    if (cur !== l.to) out.push(`${l.from} does not link to ${l.to}`);
  }
  return out;
}

function install(target, p) {
  fs.mkdirSync(path.dirname(p.settingsPath), { recursive: true });
  const next = JSON.stringify(p.settings, null, 2) + '\n';
  let cur = null;
  try { cur = fs.readFileSync(p.settingsPath, 'utf8'); } catch { /* absent */ }
  // Unchanged output writes nothing, so a re-run never touches a live session's settings.
  if (cur !== next) {
    const tmp = `${p.settingsPath}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, next);
    fs.renameSync(tmp, p.settingsPath);
  }
  for (const l of p.links) {
    let cur2 = null;
    try { cur2 = fs.readlinkSync(l.from); } catch { /* absent */ }
    if (cur2 === l.to) continue;
    if (cur2 !== null) fs.unlinkSync(l.from);
    fs.symlinkSync(l.to, l.from);
  }
}

function uninstall(p) {
  const existing = readJson(p.settingsPath);
  if (existing && existing[MARK_KEY] === MARK) {
    const remaining = { ...existing };
    delete remaining[MARK_KEY];
    delete remaining.hooks;
    // Keep only the owner's own env entries / effortLevel (what differs from what we recorded).
    const owner = ownerSpend(remaining);
    for (const key of [...SPEND_KEYS, SPEND_RECORD_KEY]) delete remaining[key];
    // Take back only the allow rules we recorded; the owner's own stay.
    const ours = new Set(Array.isArray(existing[ALLOW_RECORD_KEY]) ? existing[ALLOW_RECORD_KEY] : []);
    delete remaining[ALLOW_RECORD_KEY];
    const oursEx = new Set(stringsOf(existing[EXCLUDES_RECORD_KEY]));
    delete remaining[EXCLUDES_RECORD_KEY];
    if (Array.isArray(remaining[EXCLUDES_KEY])) {
      const leftEx = remaining[EXCLUDES_KEY].filter((x) => !oursEx.has(x));
      if (leftEx.length) remaining[EXCLUDES_KEY] = leftEx; else delete remaining[EXCLUDES_KEY];
    }
    if (remaining.permissions && Array.isArray(remaining.permissions.allow)) {
      const left = remaining.permissions.allow.filter((x) => !ours.has(x));
      const perms = { ...remaining.permissions };
      if (left.length) perms.allow = left; else delete perms.allow;
      if (Object.keys(perms).length) remaining.permissions = perms; else delete remaining.permissions;
    }
    if (Object.keys(owner.env).length) remaining.env = owner.env;
    if (owner.effortLevel !== undefined) remaining.effortLevel = owner.effortLevel;
    if (Object.keys(remaining).length) fs.writeFileSync(p.settingsPath, JSON.stringify(remaining, null, 2) + '\n');
    else fs.unlinkSync(p.settingsPath);
  }
  for (const l of p.links) {
    let cur = null;
    try { cur = fs.readlinkSync(l.from); } catch { /* absent */ }
    if (cur === l.to) fs.unlinkSync(l.from);
  }
}

function main(argv) {
  const ti = argv.indexOf('--target');
  const target = path.resolve(ti >= 0 ? argv[ti + 1] || '' : path.dirname(REPO_ROOT));
  const p = plan(target, argv.includes('--adopt-hookless-settings'));
  if (argv.includes('--uninstall')) {
    uninstall(p);
    syncThreadHooks(target, { remove: true }).forEach((x) => console.log(`[home-claude-config] ${x}`));
    console.log(`[home-claude-config] removed what this script installed under ${target}/.claude`);
    return 0;
  }
  if (argv.includes('--check')) {
    const d = [...refusals(target, p).filter((x) => !/is \$HOME|is this checkout/.test(x)), ...drift(p),
      ...syncThreadHooks(target, { check: true }).map((x) => x.replace(/^DRIFT: /, ''))];
    if (d.length) { d.forEach((x) => console.log(`[home-claude-config] DRIFT: ${x}`)); return 1; }
    console.log(`[home-claude-config] OK: ${p.wired.length} hooks wired, ${p.links.map((l) => l.name).join(' + ')} linked under ${target}/.claude`);
    return 0;
  }
  const r = refusals(target, p);
  if (r.length) { r.forEach((x) => console.error(`[home-claude-config] REFUSED: ${x}`)); return 2; }
  install(target, p);
  syncThreadHooks(target).forEach((x) => console.log(`[home-claude-config] ${x}`));
  console.log(`[home-claude-config] wired ${p.wired.length} hooks and linked ${p.links.map((l) => l.name).join(' + ')} under ${target}/.claude`);
  return 0;
}

if (require.main === module) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (e) {
    console.error(`[home-claude-config] ERROR: ${e.message}`);
    process.exitCode = 1;
  }
}

module.exports = { buildSettings, hookCommand, plan, refusals, drift, MARK, MARK_KEY, buildThreadHooks, mergeThreadHooks, syncThreadHooks, THREAD_HOOKS, THREAD_OFF, THREAD_MARK };
