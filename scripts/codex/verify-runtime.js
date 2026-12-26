#!/usr/bin/env node
'use strict';

// Ask the installed CLI what it would load for a new session. No model request,
// tool calls, hook execution, approvals, or edits to the user's trust settings.
const { spawn, spawnSync } = require('node:child_process');
const { createInterface } = require('node:readline');
const path = require('node:path');
const fs = require('node:fs');
const { diffSkills, renderSkills } = require('./sync-skills.js');

function inspect(cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn('codex', ['app-server', '--stdio'], { cwd, stdio: ['pipe', 'pipe', 'ignore'] });
    const lines = createInterface({ input: child.stdout });
    const results = {};
    let done = false;
    const timer = setTimeout(() => finish(new Error('Codex app-server timed out')), 20000);
    function finish(err) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      lines.close();
      child.stdin.end();
      child.kill();
      if (err) reject(err);
      else resolve(results);
    }
    const send = (id, method, params) => child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    child.on('error', finish);
    child.stdin.on('error', finish);
    child.on('exit', () => finish(new Error('Codex app-server exited before returning its configuration')));
    lines.on('line', (line) => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (!msg.id || done) return;
      if (msg.error) return finish(new Error(`Codex request ${msg.id} failed (${msg.error.code}). Check CLI compatibility.`));
      if (msg.id === 1) {
        send(undefined, 'initialized', {});
        send(2, 'hooks/list', { cwds: [cwd] });
        send(3, 'skills/list', { cwds: [cwd], forceReload: true });
        send(4, 'config/read', { cwd });
      } else if ([2, 3, 4].includes(msg.id)) {
        results[msg.id] = msg.result;
        if (Object.keys(results).length === 3) finish();
      }
    });
    send(1, 'initialize', { clientInfo: { name: 'scorecard', version: '1' }, capabilities: { experimentalApi: true } });
  });
}

function evaluate({ hooks, skills, config }, expectedHooks, expectedSkills, root) {
  if (!Array.isArray(hooks?.hooks) || !Array.isArray(skills?.skills) ||
      !Array.isArray(hooks.errors) || !Array.isArray(skills.errors) ||
      !config || typeof config !== 'object' || Array.isArray(config) ||
      [...hooks.hooks, ...skills.skills].some(item => !item || typeof item !== 'object')) {
    return ['Missing or incompatible hook, skill or configuration response. Check the installed Codex CLI.'];
  }
  const problems = [];
  if (hooks.errors.length || skills.errors.length) problems.push('Codex reported hook or skill loading errors');
  const missing = expectedSkills.filter(name => !skills.skills.some(s => s.name === name && s.enabled &&
    s.scope === 'repo' && s.path === path.join(root, '.agents', 'skills', name, 'SKILL.md')));
  if (missing.length) problems.push(`Missing or disabled project skills: ${missing.join(', ')}`);
  for (const [name, groups] of Object.entries(expectedHooks.hooks)) {
    const event = name[0].toLowerCase() + name.slice(1);
    for (const group of groups) for (const h of group.hooks) {
      const seen = hooks.hooks.filter(r => r.eventName === event && r.handlerType === 'command' &&
        r.command === h.command && r.matcher === (group.matcher ?? null));
      const active = seen.filter(r => r.enabled === true && ['managed', 'trusted'].includes(r.trustStatus));
      if (active.length !== 1) {
        const status = seen.map(r => r.enabled ? r.trustStatus : 'disabled').join(', ') || 'missing';
        problems.push(`${name}: ${active.length > 1 ? 'duplicate active hooks' : status}`);
      } else if (active[0].async !== false || (h.timeout && active[0].timeoutSec !== h.timeout)) {
        problems.push(`${name}: unexpected timeout or asynchronous handler`);
      }
    }
  }
  if (config.web_search !== 'live') problems.push('Live web search is not configured');
  if (config.sandbox_workspace_write?.network_access !== true) problems.push('Workspace network access is not configured');
  return problems;
}

async function verify(root = path.resolve(__dirname, '../..')) {
  const { stale, extra } = diffSkills(root);
  const names = [...renderSkills(root).keys()].filter(k => k.endsWith('/SKILL.md')).map(k => k.split('/')[0]);
  const expected = JSON.parse(fs.readFileSync(path.join(root, '.codex/hooks.json'), 'utf8'));
  const settings = JSON.parse(fs.readFileSync(path.join(root, '.claude/settings.json'), 'utf8'));
  const adapter = path.join(root, 'scripts/codex/hook-adapter.js');
  if (spawnSync(process.execPath, ['--check', adapter], { timeout: 5000 }).status !== 0) {
    throw Error('Codex adapter is missing or invalid');
  }
  if (spawnSync('jq', ['--version'], { timeout: 5000 }).status !== 0) throw Error('Missing jq. Claude guards need jq.');
  if (!settings.hooks?.Stop?.length) throw Error('Missing Claude Stop guards');
  for (const groups of Object.values(settings.hooks)) {
    for (const group of groups) for (const hook of group.hooks) {
      const script = /(\.claude\/hooks\/[\w.-]+\.sh|scripts\/testing-evidence\/stop-gate\.mjs)\b/.exec(hook.command);
      if (script && !fs.existsSync(path.join(root, script[1]))) throw Error('Missing guard ' + script[1]);
    }
  }
  for (const event of new Set([...Object.keys(settings.hooks), 'PreToolUse', 'PostToolUse'])) {
    if (!expected.hooks[event]?.some(g => g.hooks.some(h =>
      h.command?.includes('scripts/codex/hook-adapter.js') && h.command.includes('--event ' + event)))) {
      throw Error(`Missing Codex adapter for ${event}`);
    }
  }
  const results = await inspect(root);
  const entry = id => Array.isArray(results[id]?.data) ? results[id].data.find(e => e?.cwd === root) : undefined;
  const config = results[4]?.config;
  const problems = evaluate({ hooks: entry(2), skills: entry(3), config }, expected, names, root);
  if (stale.length || extra.length) problems.push('Generated skills differ from Claude sources');
  console.log(`Codex CLI inspected ${names.length} project skills and ${Object.keys(expected.hooks).length} hook events for ${root}.`);
  if (problems.length) {
    console.error(problems.join('\n'));
    console.error('Review project hooks in /hooks. Keep other projects separate. Recheck in a fresh session.');
    process.exitCode = 1;
  } else {
    console.log('Verified project skills, hook registration, trust and workspace network configuration.');
    console.log(`Configured sandbox mode is ${config.sandbox_mode || 'the CLI default'}. Current session permissions may differ.`);
  }
}

if (require.main === module) verify().catch(e => { console.error(e.message); process.exitCode = 1; });
module.exports = { evaluate, verify };
