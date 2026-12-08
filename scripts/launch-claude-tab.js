#!/usr/bin/env node
/**
 * launch-claude-tab — the one way to open a cmux tab running Claude Code for
 * ad-hoc long work (BRO-8969). Thin CLI over scripts/lib/cmux-launch.js's
 * launchCmuxSession, the canonical launcher bsc-next/linear-next already use:
 * seed/cmd wrapper files, auth preflight, --dangerously-skip-permissions,
 * launch verification, one retry, ledger row when a BRO id is given.
 *
 * Why: on 2026-12-08 a session typed `cmux new-workspace --command "claude ..."`
 * by hand without --model; the tab came up on Sonnet, without bypass, stuck on
 * a setup dialog. ~/.claude/hooks/cmux-launch-guard.sh now blocks every hand-
 * typed claude launch and names this script instead.
 *
 * Long work defaults to Opus (owner, 2026-12-08). A tab has no wall-clock
 * limit; the owner can talk to it.
 *
 * Usage:
 *   node scripts/launch-claude-tab.js --title "<tab title>" --seed "<first prompt>" [--cwd <dir>] [--model opus|sonnet|...] [--task BRO-N]
 *   node scripts/launch-claude-tab.js --title "<tab title>" --seed-file <path> ...
 *
 * Exit 0 = tab verified running; 1 = launch failed (reason printed); 2 = bad arguments.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { hasHelpFlag } = require('./lib/cli-help.js');
const { MAIN_REPO_ROOT } = require('./lib/repo-root');

const USAGE = `launch-claude-tab.js — open a cmux tab running Claude Code (canonical launcher).

  node scripts/launch-claude-tab.js --title "<tab title>" --seed "<first prompt>" [--cwd <dir>] [--model opus] [--task BRO-N]
  node scripts/launch-claude-tab.js --title "<tab title>" --seed-file <path> ...

Defaults: --model opus, --cwd the main Broadwayscore checkout.
Exit 0 = tab verified running, 1 = launch failed, 2 = bad arguments.`;

const DEFAULT_MODEL = 'opus';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) return { error: `unexpected argument: ${a}` };
    const key = a.slice(2);
    const val = argv[i + 1];
    if (val === undefined || val.startsWith('--')) return { error: `--${key} needs a value` };
    out[key] = val;
    i++;
  }
  const allowed = new Set(['title', 'seed', 'seed-file', 'cwd', 'model', 'task']);
  for (const k of Object.keys(out)) if (!allowed.has(k)) return { error: `unknown flag --${k}` };
  if (!out.title) return { error: '--title is required' };
  if (!out.seed === !out['seed-file']) return { error: 'give exactly one of --seed or --seed-file' };
  if (out.task && !/^BRO-\d+$/.test(out.task)) return { error: '--task must look like BRO-123' };
  return { args: out };
}

async function main(argv = process.argv.slice(2)) {
  if (hasHelpFlag(argv)) { console.log(USAGE); return 0; }
  const { args, error } = parseArgs(argv);
  if (error) { console.error(`launch-claude-tab: ${error}\n\n${USAGE}`); return 2; }
  const seed = args.seed || fs.readFileSync(path.resolve(args['seed-file']), 'utf8');
  const { launchCmuxSession } = require('./lib/cmux-launch.js');
  const r = await launchCmuxSession({
    title: args.title,
    seed,
    seedKey: `tab-${Date.now().toString(36)}`,
    cwd: path.resolve(args.cwd || MAIN_REPO_ROOT),
    model: args.model || DEFAULT_MODEL,
    focus: true,
    ledgerTaskId: args.task ? `linear:${args.task}` : undefined,
    // Same boot windows bsc-next uses (task #503 / card #705): a loaded Mac
    // takes minutes to start claude; relaunching into a live boot duplicates.
    verifyTimeoutSec: 90, lateAdoptSec: 60, slowBootCapSec: 360,
  });
  if (r && r.ok) {
    console.log(`launch-claude-tab: OK ${r.ref || r.workspaceRef || ''} "${args.title}" (model ${args.model || DEFAULT_MODEL})`);
    return 0;
  }
  console.error(`launch-claude-tab: FAILED "${args.title}": ${(r && (r.reason || r.state)) || 'unknown'}`);
  return 1;
}

if (require.main === module) {
  const { exitFlushed } = require('./lib/exit-flushed.js');
  main().then((code) => exitFlushed(code), (e) => { console.error(`launch-claude-tab: crashed: ${e.message}`); exitFlushed(1); });
}

module.exports = { main, parseArgs, DEFAULT_MODEL };
