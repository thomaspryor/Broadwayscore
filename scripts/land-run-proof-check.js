#!/usr/bin/env node
// BRO-9138: land-time run proof (ADVISORY, CLAUDE.md rule 19). Rules and run-record formats: scripts/lib/land-run-proof.mjs.
//
// Usage:
//   node scripts/land-run-proof-check.js --base=<sha> [--tip=HEAD]
//       land.yml Checks job and land-local-check.js: judges base..tip, prints ::warning:: per edited runnable script with
//       no run record, writes run_proof=none|ok|missing|unknown to $GITHUB_OUTPUT and a step summary. ALWAYS exits 0.
//   node scripts/land-run-proof-check.js --session --base=<ref> [--tip=HEAD]
//       land-push preflight (land-preflight.mjs): prints the session's advisory text, also for workflow files and untested
//       libs, or nothing. ALWAYS exits 0; errors print nothing.
//   node scripts/land-run-proof-check.js --replay --since=YYYY-MM-DD [--until=YYYY-MM-DD] [--json]
//       Dry run over landed history on origin/main: consecutive commits with the same Claude-Session trailer form one
//       land (an approximation: land branches are deleted after landing). Prints flagged vs judged counts, and how many
//       of the daily audit's not_run / failed commits (the audit's LEDGER_PATH) the gate would have warned on.
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const argv = process.argv.slice(2);
if (require('./lib/cli-help.js').hasHelpFlag(argv)) {
  console.log('usage: node scripts/land-run-proof-check.js --base=<sha> [--tip=HEAD] [--session] | --replay --since=YYYY-MM-DD [--until=YYYY-MM-DD] [--json]');
  require('./lib/exit-flushed.js').exitFlushed(0);
}
const arg = (n) => { const a = argv.find((x) => x === `--${n}` || x.startsWith(`--${n}=`)); return !a ? null : a.includes('=') ? a.slice(a.indexOf('=') + 1) : true; };
const git = (args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });

/** git log over a range -> [{ sha, body, files: [{ path, status }] }], oldest first. */
function readCommits(rangeArgs) {
  const out = git(['log', '--reverse', '--no-merges', '--no-renames', '--format=%x1e%H%x1f%B%x1f', '--name-status', ...rangeArgs]);
  return out.split('\x1e').filter((c) => c.trim()).map((c) => {
    const [sha, body, rest] = c.split('\x1f');
    const files = String(rest || '').split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
      const [status, ...p] = l.split('\t');
      return { status, path: p[p.length - 1] };
    }).filter((f) => f.path);
    return { sha, body, files };
  });
}

async function libs() {
  const lib = await import('./lib/land-run-proof.mjs');
  const { workflowScriptIndex } = await import('./lib/landed-change-proof.mjs');
  const { loadWorkflows } = await import('./lib/live-run-stop.mjs');
  return { lib, index: workflowScriptIndex(loadWorkflows(ROOT)) };
}

async function check() {
  const output = (k, v) => { if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${v}\n`); };
  try {
    const base = arg('base');
    if (!base || base === true) throw new Error('--base=<sha> is required');
    const tip = typeof arg('tip') === 'string' ? arg('tip') : 'HEAD';
    const { lib, index } = await libs();
    const result = lib.judgeRunProof({ commits: readCommits([`${base}..${tip}`]), index });
    const lines = lib.formatRunProof(result);
    console.log(lines.join('\n'));
    output('run_proof', result.status);
    if (result.status === 'missing' && process.env.GITHUB_STEP_SUMMARY) {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, ['### Run proof (advisory, BRO-9138)', ...lines.filter((l) => l.startsWith('::warning')).map((l) => `- ${l.replace(/^::warning[^:]*::/, '')}`), ''].join('\n') + '\n');
    }
  } catch (e) {
    console.log(`land-run-proof: could not evaluate (${String(e && e.message).split('\n')[0].slice(0, 200)}); advisory, continuing`);
    output('run_proof', 'unknown');
  }
  return 0;
}

/** Options that make judgeRunProof cover libs and workflow files too. */
async function wideOpts(index) {
  const { libWorkflowIndex } = await import('./lib/landed-change-proof.mjs');
  // Only code has imports to follow; an imported data file (reviews.json, 60 MB) was read whole, dozens of times.
  const read = (p) => (/\.[cm]?[jt]sx?$/.test(p) ? fs.readFileSync(path.join(ROOT, p), 'utf8') : '');
  const exists = (p) => fs.existsSync(path.join(ROOT, p));
  return {
    index,
    libIndex: libWorkflowIndex(index, read, exists),
    libScripts: libWorkflowIndex(new Map([...index.keys()].map((s) => [s, [s]])), read, exists),
    workflows: true,
  };
}

async function session() {
  try {
    const base = arg('base');
    const tip = typeof arg('tip') === 'string' ? arg('tip') : 'HEAD';
    if (typeof base !== 'string' || Number(git(['rev-list', '--count', `${base}..${tip}`])) > 200) return 0;
    if (!/^(?:scripts\/|\.github\/workflows\/)/m.test(git(['log', '--format=', '--name-only', `${base}..${tip}`]))) return 0; // nothing a workflow runs
    const { lib, index } = await libs();
    const { safeRunCommand, isCommentOnlyPatch } = await import('./lib/landed-change-proof.mjs');
    const { explainUnsafeCheckCommand } = require('./lib/autonomous-triage-core.js');
    const opts = await wideOpts(index);
    const text = lib.sessionWarning(lib.judgeRunProof({ commits: readCommits([`${base}..${tip}`]), ...opts }), {
      libScripts: opts.libScripts,
      hasOwnTest: (f) => !!safeRunCommand(f, explainUnsafeCheckCommand, (p) => fs.existsSync(path.join(ROOT, p))),
      commentOnly: (f) => { try { return isCommentOnlyPatch(git(['diff', '-U0', `${base}...${tip}`, '--', f]), git(['show', `${tip}:${f}`])); } catch { return false; } },
    });
    if (text) console.log(text);
  } catch { /* advisory: a check that cannot run says nothing */ }
  return 0;
}

async function replay() {
  const since = arg('since');
  if (typeof since !== 'string') { console.error('--replay needs --since=YYYY-MM-DD'); return 2; }
  const until = arg('until');
  const { lib, index } = await libs();
  const commits = readCommits(['--first-parent', 'origin/main', `--since=${since}T00:00:00Z`, ...(typeof until === 'string' ? [`--until=${until}T00:00:00Z`] : [])]);
  const sessionOf = (c) => (String(c.body).match(/^Claude-Session:\s*(\S+)/m) || [])[1] || null;
  const groups = [];
  for (const c of commits) {
    const s = sessionOf(c);
    const g = groups[groups.length - 1];
    if (g && s && g.session === s) g.commits.push(c); else groups.push({ session: s, commits: [c] });
  }
  const judged = groups.map((g) => ({ ...g, result: lib.judgeRunProof({ commits: g.commits, index }) })).filter((g) => g.result.judged > 0);
  const flagged = judged.filter((g) => g.result.status === 'missing');
  const files = judged.flatMap((g) => g.result.files);
  // Overlap with the daily audit: of its not_run / failed commits in the window, how many sit in a flagged land.
  const flaggedShas = new Set(flagged.flatMap((g) => g.commits.map((c) => c.sha)));
  const inWindow = new Set(commits.map((c) => c.sha));
  let audit = [];
  try {
    audit = fs.readFileSync(path.join(ROOT, (await import('./lib/landed-change-proof.mjs')).LEDGER_PATH), 'utf8').split('\n').filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter((r) => r && inWindow.has(r.sha) && (r.verdict === 'not_run' || r.verdict === 'failed'));
  } catch { /* no ledger */ }
  const auditShas = [...new Set(audit.map((r) => r.sha))];
  const auditScript = auditShas.filter((sha) => audit.some((r) => r.sha === sha && (r.files || []).some((f) => (f.verdict === 'not_run' || f.verdict === 'failed') && f.kind === 'script')));
  const summary = {
    window: `${since}..${typeof until === 'string' ? until : 'now'}`,
    commits: commits.length,
    lands: groups.length,
    landsWithRunnableScript: judged.length,
    landsFlagged: flagged.length,
    scriptEdits: files.length,
    scriptEditsMissing: files.filter((f) => f.verdict === 'missing').length,
    scriptEditsRun: files.filter((f) => f.verdict === 'run').length,
    scriptEditsBypass: files.filter((f) => f.verdict === 'bypass').length,
    auditMissCommits: auditShas.length,
    auditMissCommitsScriptKind: auditScript.length,
    auditScriptMissesFlagged: auditScript.filter((s) => flaggedShas.has(s)).length,
  };
  if (arg('json')) console.log(JSON.stringify({ summary, flagged: flagged.map((g) => ({ session: g.session, shas: g.commits.map((c) => c.sha.slice(0, 10)), missing: g.result.files.filter((f) => f.verdict === 'missing').map((f) => f.file) })) }, null, 2));
  else {
    console.log(`land-run-proof replay ${summary.window}: ${summary.commits} commits in ${summary.lands} approx. lands`);
    console.log(`  lands editing a runnable script: ${summary.landsWithRunnableScript}; would warn: ${summary.landsFlagged}`);
    console.log(`  runnable script edits: ${summary.scriptEdits} (run record ${summary.scriptEditsRun}, NO-LIVE-RUN ${summary.scriptEditsBypass}, missing ${summary.scriptEditsMissing})`);
    console.log(`  daily audit not_run/failed commits in window: ${summary.auditMissCommits} (${summary.auditMissCommitsScriptKind} on a runnable script); gate would have warned on ${summary.auditScriptMissesFlagged} of those`);
  }
  return 0;
}

const { exitFlushed } = require('./lib/exit-flushed.js');
(arg('replay') ? replay() : arg('session') ? session() : check()).then((code) => exitFlushed(code), (e) => { console.log(`land-run-proof: ${e && e.message}`); exitFlushed(arg('replay') ? 1 : 0); });
