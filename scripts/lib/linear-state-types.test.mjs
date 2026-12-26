// BRO-2857: the LINEAR_REPORTED marker is keyed on state TYPE, never on a state name.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
const { reportedMarker, isTerminalStateType } = require('./linear-state-types.js');

test('reportedMarker: every terminal type reports, including duplicate', () => {
  for (const type of ['completed', 'canceled', 'duplicate']) {
    assert.equal(reportedMarker('BRO-1', type), '__LINEAR_REPORTED__=BRO-1');
  }
});

test('reportedMarker: non-terminal or missing types never report', () => {
  for (const type of ['started', 'unstarted', 'backlog', undefined, null, '']) {
    assert.equal(reportedMarker('BRO-1', type), '');
  }
  assert.equal(reportedMarker('', 'completed'), '');
});

test('reportedMarker: agrees with isTerminalStateType for the whole type list', () => {
  for (const type of ['completed', 'canceled', 'duplicate', 'started', 'unstarted', 'backlog']) {
    assert.equal(reportedMarker('BRO-2', type) !== '', isTerminalStateType(type));
  }
});

test('linear-brain.js update prints the marker from the resolved state type, not a name list', () => {
  const src = fs.readFileSync(new URL('../linear-brain.js', import.meta.url), 'utf8');
  assert.match(src, /reportedMarker\(issue\.identifier, target\.type\)/);
  assert.doesNotMatch(src, /state=\(Done\|Paused/);
});

test('no repo script documents the phantom "Paused" Linear state as a --state value', () => {
  const dirs = ['../', './'];
  const bad = [];
  for (const d of dirs) {
    for (const f of fs.readdirSync(new URL(d, import.meta.url))) {
      if (!/\.(js|mjs)$/.test(f) || /\.test\./.test(f)) continue;
      const t = fs.readFileSync(new URL(d + f, import.meta.url), 'utf8');
      if (/update [^\n]*--state Done\|Paused/.test(t)) bad.push(f);
    }
  }
  assert.deepEqual(bad, []);
});

// BRO-8774: 18 call sites still spelled the closed check as completed+canceled,
// so Duplicate cards counted as open (the open-board query among them) and
// folding repeat alerts never lowered the open count. Any new two-type check
// must go through isTerminalStateType / TERMINAL_STATE_TYPES instead. A line
// that truly means "closed as fixed" (Duplicate excluded on purpose) carries
// `state-types-ok: <why>` on it or the line above.
const TWO_TYPE_PATTERNS = [
  /\[\s*['"`](completed|canceled)['"`]\s*,\s*['"`](completed|canceled)['"`]\s*\]/, // ['completed', 'canceled']
  /\((?:\?:)?(completed\|canceled|canceled\|completed)\)/,                            // /^(completed|canceled)$/
  /===?\s*['"`]completed['"`][^;\n]*\|\|[^;\n]*===?\s*['"`]canceled['"`]/,           // a === 'completed' || a === 'canceled'
  /!==?\s*['"`]completed['"`][^;\n]*&&[^;\n]*!==?\s*['"`]canceled['"`]/,             // a !== 'completed' && a !== 'canceled'
  /nin:\s*\[[^\]]*completed[^\]]*\]/,                                                  // GraphQL nin list (must name duplicate)
];

export function twoTypeHits(text) {
  const lines = String(text).split('\n');
  const hits = [];
  lines.forEach((line, i) => {
    if (/duplicate/i.test(line)) return;
    if (/state-types-ok:/.test(line) || /state-types-ok:/.test(lines[i - 1] || '')) return;
    if (TWO_TYPE_PATTERNS.some((re) => re.test(line))) hits.push({ line: i + 1, text: line.trim().slice(0, 140) });
  });
  return hits;
}

test('twoTypeHits: flags each two-type spelling, passes the three-type ones', () => {
  for (const bad of [
    "if (['completed', 'canceled'].includes(t)) return;",
    'const CLOSED = new Set(["canceled", "completed"]);',
    "const closed = /^(completed|canceled)$/i.test(t);",
    "if (t === 'completed' || t === 'canceled') continue;",
    "if (t && t !== 'completed' && t !== 'canceled') keep();",
    'state: { type: { nin: ["completed", "canceled"] } }',
    'state: { type: { nin: ${X} } }, // nin: ["completed"]',
  ]) assert.ok(twoTypeHits(bad).length === 1, bad);
  for (const ok of [
    "const T = ['completed', 'canceled', 'duplicate'];",
    'state: { type: { nin: ${TERMINAL_STATE_TYPES_GQL} } }',
    "for (const [k, f] of [['completed', 'completedAt'], ['canceled', 'canceledAt']]) {}",
    "return issue.stateType === 'completed' ? issue.completedAt : issue.canceledAt;",
    "// state-types-ok: closed as fixed only\nif (t === 'completed' || t === 'canceled') x();",
  ]) assert.deepEqual(twoTypeHits(ok), [], ok);
});

test('no script, hook or src file checks closed state with only completed+canceled', () => {
  const root = new URL('../../', import.meta.url);
  const SKIP_DIR = /^(node_modules|\.git|\.next|out|data|worktrees|public)$/;
  const bad = [];
  const walk = (rel) => {
    for (const ent of fs.readdirSync(new URL(rel, root), { withFileTypes: true })) {
      const r = rel + ent.name;
      if (ent.isDirectory()) { if (!SKIP_DIR.test(ent.name)) walk(r + '/'); continue; }
      if (!/\.(c?js|mjs|tsx?|sh|ya?ml)$/.test(ent.name) || /\.test\./.test(ent.name)) continue;
      for (const h of twoTypeHits(fs.readFileSync(new URL(r, root), 'utf8'))) bad.push(`${r}:${h.line}: ${h.text}`);
    }
  };
  for (const d of ['scripts/', 'src/', '.claude/hooks/', '.github/']) if (fs.existsSync(new URL(d, root))) walk(d);
  assert.deepEqual(bad, [], 'use isTerminalStateType / TERMINAL_STATE_TYPES from scripts/lib/linear-state-types.js');
});
