import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// BRO-2458 prevention: a script that files disposition:'auto' alert cards
// through owner-alert-router's routeAlert() must also resolve the condition
// when it clears (resolveCondition / resolveQuietConditions), or the card it
// filed stays open forever (sweep-resolved-alert-cards.js only closes cards
// whose condition the ledger shows resolved). BRO-341 fixed one script and a
// grep then found seven more with the same gap.
//
// Some alerts are one-shot EVENTS with no green state to observe. Those are
// listed here with the reason, so adding one is a deliberate decision rather
// than a silent omission. Baseline: passes on the tree it landed with, so it
// only fails for a new offender.
const EXEMPT = {
  'scripts/verify-merge-landed.js': 'one-shot: the process exits after the first failed delayed check, so it never observes the commit coming back',
  'scripts/analyze-rebuild-drops.js': 'event: drops are per-rebuild; a later clean rebuild does not bring the lost reviews back, so a resolve would let the sweep cancel a live investigation card',
  'scripts/bsc-reconcile.js': 'Mac launchd job writing the machine-local ledger that the sweep never reads, and a tick with no cmux failures is not positive evidence cmux was reached',
};

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKIP_DIR = new Set(['node_modules', 'tests', '__tests__', 'fixtures']);

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) { if (!SKIP_DIR.has(e.name)) walk(path.join(dir, e.name), out); continue; }
    if (/\.(c|m)?[jt]s$/.test(e.name) && !/\.test\./.test(e.name)) out.push(path.join(dir, e.name));
  }
  return out;
}

// Line comments only: block comments in these scripts are prose headers and
// a rough strip is enough to stop a comment that quotes `disposition:'auto'`
// (scripts/lib/plan-ready.js does) from counting as a call.
// A block comment must start at a word boundary: `land/**` inside a line
// comment is a glob, not an opener (BRO-7583 tripped this and the stripper ate
// health-check.js up to the next `*/`, hiding its resolveQuietConditions call).
const stripComments = (src) => src.replace(/(^|[\s;,(){}])\/\*[\s\S]*?\*\//g, '$1').replace(/^\s*\/\/.*$/gm, '');

function offenders() {
  const out = [];
  for (const abs of walk(path.join(REPO, 'scripts'))) {
    const rel = path.relative(REPO, abs).split(path.sep).join('/');
    if (rel === 'scripts/lib/owner-alert-router.js') continue;
    const src = stripComments(fs.readFileSync(abs, 'utf8'));
    if (!/\brouteAlert\(/.test(src) || !/disposition:\s*['"]auto['"]/.test(src)) continue;
    if (/\bresolve(Condition|QuietConditions)\(/.test(src)) continue;
    out.push(rel);
  }
  return out.sort();
}

test('every script filing auto alert cards resolves them, or is exempt with a reason', () => {
  const missing = offenders().filter((f) => !(f in EXEMPT));
  assert.deepEqual(missing, [], `these file disposition:'auto' alerts but never call resolveCondition()/resolveQuietConditions(): ${missing.join(', ')}. Resolve the condition where the check goes green, or add the file to EXEMPT with the reason it has no green state.`);
});

test('every exemption is still needed (the file still files auto alerts and still never resolves)', () => {
  const found = new Set(offenders());
  const stale = Object.keys(EXEMPT).filter((f) => !found.has(f));
  assert.deepEqual(stale, [], `remove these from EXEMPT: ${stale.join(', ')}`);
});

// BRO-10243: the same gap one layer up. A workflow that calls routeAlert() inline also files cards, for
// 'digest' as well as 'auto' (a repeat digest row escalates to one), and a quiet-hours rule does not close
// a row whose card is still open. So the key needs a resolve somewhere: resolveCondition('<key>') or
// resolve-open-conditions.js <key>. Sees literal keys only; a key held in a variable is not checked.
const WORKFLOW_EXEMPT = {
  'opening-night-broadcast.yml broadcast:deadline-draft:': "event keyed by show, disposition 'human' (an email, no card); the router's quiet-hours rule closes the row",
  'opening-night-broadcast.yml broadcast:overdue:': "event keyed by show, disposition 'human' (an email, no card); the router's quiet-hours rule closes the row",
  'test-ugc-roundtrip.yml ugc-roundtrip:supabase-self-heal': 'notice that a repair already worked; there is no failing state to clear',
  'ux-walkthrough.yml ux-walkthrough:high-priority': 'nightly pointer to findings filed elsewhere; a night without findings does not fix the earlier ones, and the quiet-hours rule closes the row',
};

const literalPrefix = (key) => key.split('${')[0].replace(/['"`].*$/, '');

function workflowOffenders(workflows, resolverSources) {
  // '#' lines first: a cron's `*/` would otherwise close a block comment opened inside one.
  const code = (s) => stripComments(s.replace(/^\s*#.*$/gm, ''));
  // resolveCondition() matches the whole key; a prefix counts only where the text really is one: a key built
  // with ${...} or 'x:' + id, or an argument to the prefix resolver.
  const resolved = [];
  for (const s of resolverSources.map(code)) {
    for (const m of s.matchAll(/\bresolveCondition\(\s*\\?['"`]([^'"`\\]+)['"`\\]*(\s*\+)?/g)) {
      resolved.push({ key: literalPrefix(m[1]), prefix: m[1].includes('${') || !!m[2] });
    }
    for (const m of s.matchAll(/resolve-open-conditions\.js\s+["']?([\w:.-]+)/g)) resolved.push({ key: m[1], prefix: true });
  }
  const covers = (r, key, templated) => r.key && (r.key === key || (r.prefix && key.startsWith(r.key)) || (templated && r.prefix && r.key.startsWith(key)));
  const out = [];
  for (const [file, src] of workflows) {
    for (const m of code(src).matchAll(/\bconditionKey:\s*\\?(['"`])([^'"`\\]+)['"`\\]*(\s*\+)?/g)) {
      const key = literalPrefix(m[2]);
      const templated = m[2].includes('${') || !!m[3];
      if (key && !resolved.some((r) => covers(r, key, templated))) out.push(`${file} ${key}`);
    }
  }
  return [...new Set(out)].sort();
}

function realWorkflowOffenders() {
  const dir = path.join(REPO, '.github', 'workflows');
  const workflows = fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).map((f) => [f, fs.readFileSync(path.join(dir, f), 'utf8')])
    .filter(([, s]) => /\brouteAlert\(/.test(s));
  const all = fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).map((f) => fs.readFileSync(path.join(dir, f), 'utf8'));
  return workflowOffenders(workflows, [...all, ...walk(path.join(REPO, 'scripts')).map((f) => fs.readFileSync(f, 'utf8'))]);
}
test('BRO-10243: every alert a workflow raises inline has something that clears it', () => {
  const found = realWorkflowOffenders();
  assert.deepEqual(found.filter((k) => !(k in WORKFLOW_EXEMPT)), [], 'nothing ever resolves these alerts, so their cards can never close. Run node scripts/lib/resolve-open-conditions.js <key> "<reason>" where the check passes, or add a WORKFLOW_EXEMPT entry saying why there is no green state.');
  assert.deepEqual(Object.keys(WORKFLOW_EXEMPT).filter((k) => !found.includes(k)), [], 'these are cleared now: remove them from WORKFLOW_EXEMPT');
});

test('BRO-10243: the scan flags an unresolved key, and a comment does not count as a resolve', () => {
  const wf = [['x.yml', "run: |\n  routeAlert({ conditionKey: 'x:failed', disposition: 'digest' })\n"]];
  assert.deepEqual(workflowOffenders(wf, []), ['x.yml x:failed']);
  assert.deepEqual(workflowOffenders(wf, ["  # resolveCondition('x:failed')\n// resolveCondition('x:failed')\n"]), ['x.yml x:failed']);
  assert.deepEqual(workflowOffenders(wf, ["resolveCondition('y:failed');"]), ['x.yml x:failed']);
  assert.deepEqual(workflowOffenders(wf, ["resolveCondition('x:failed-auth'); resolveCondition('x:f');"]), ['x.yml x:failed'], 'only the whole key counts');
  assert.deepEqual(workflowOffenders([['y.yml', '# glob land/ /*\non: "*/15"\nrouteAlert({ conditionKey: `y:${id}` })\n']], []), ['y.yml y:']);
  assert.deepEqual(workflowOffenders([['y.yml', 'routeAlert({ conditionKey: `y:${id}` })\n']], ['resolveCondition(`y:${id}`)']), []);
  assert.deepEqual(workflowOffenders(wf, ["resolveCondition('x:failed');"]), []);
  assert.deepEqual(workflowOffenders(wf, ['  node scripts/lib/resolve-open-conditions.js x:failed "ok"\n']), []);
});

// A type: number dispatch input reaches expressions as the text "0", which is truthy, so
// `!inputs.limit` was false on a full run and the Mezzanine alert never cleared. Compare with == 0.
function negatedNumberInputs(text) {
  const numeric = [...text.matchAll(/^ {6}(\w+):\n((?: {8,}.*\n|\s*\n)+)/gm)]
    .filter((m) => /^ {8}type:\s*number\b/m.test(m[2])).map((m) => m[1]);
  const code = text.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  return numeric.filter((n) => new RegExp(`!\\s*(?:github\\.event\\.)?inputs\\.${n}\\b`).test(code));
}

test('BRO-10243: no workflow tests a number input with "!"', () => {
  const sample = (expr) => `on:\n  workflow_dispatch:\n    inputs:\n      limit:\n        type: number\n        default: 0\nenv:\n  FULL: \${{ ${expr} }}\n`;
  assert.deepEqual(negatedNumberInputs(sample('!inputs.limit')), ['limit']);
  assert.deepEqual(negatedNumberInputs(sample('inputs.limit == 0')), []);
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '.github', 'workflows');
  const bad = fs.readdirSync(dir).filter((f) => f.endsWith('.yml'))
    .flatMap((f) => negatedNumberInputs(fs.readFileSync(path.join(dir, f), 'utf8')).map((n) => `${f} ${n}`));
  assert.deepEqual(bad, []);
});
