import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { evaluateFollowUps, lastFollowUpsLine, BLOCK_FROM } = require('./follow-ups-line.js');

const before = { now: new Date('2026-12-15T00:00:00Z'), env: {} };
const after = { now: new Date(Date.parse(BLOCK_FROM) + 1000), env: {} };

test('missing line warns before the block date and blocks after it', () => {
  const r1 = evaluateFollowUps({ commentText: 'Outcome: done' }, before);
  assert.equal(r1.ok, false); assert.equal(r1.block, false); assert.match(r1.message, /advisory until/);
  const r2 = evaluateFollowUps({ commentText: 'Outcome: done' }, after);
  assert.equal(r2.ok, false); assert.equal(r2.block, true); assert.match(r2.message, /no FOLLOW-UPS line/);
});

test('none, none with a reason, and card ids pass', () => {
  for (const line of ['FOLLOW-UPS: none', 'FOLLOW-UPS: none, the visual gate push detector is already BRO-9400', 'FOLLOW-UPS: BRO-123, BRO-456', '- **FOLLOW-UPS:** BRO-9', '**FOLLOW-UPS:** none', '**FOLLOW-UPS**: none', '__FOLLOW-UPS__: BRO-7', 'FOLLOWUPS: nothing left', 'FOLLOW-UPS: None.']) {
    assert.equal(evaluateFollowUps({ commentText: `Outcome\n${line}\nPR-EVIDENCE: x` }, after).ok, true, line);
  }
});

test('leftovers named without a card do not pass', () => {
  const r = evaluateFollowUps({ commentText: 'FOLLOW-UPS: do the same for the West End pages' }, after);
  assert.equal(r.ok, false); assert.match(r.message, /no card/);
  assert.equal(evaluateFollowUps({ commentText: 'FOLLOW-UPS:' }, after).ok, false);
  // a bare line never borrows the next line's card id
  assert.equal(evaluateFollowUps({ commentText: 'FOLLOW-UPS:\nPR-EVIDENCE: merged (BRO-123)' }, after).ok, false);
  // tokens shaped like card ids are not cards
  assert.equal(evaluateFollowUps({ commentText: 'FOLLOW-UPS: UTF-8 handling, ISO-8601 dates' }, after).ok, false);
  assert.equal(evaluateFollowUps({ commentText: 'FOLLOW-UPS: none yet, do the same for X' }, after).ok, false);
});

test('prose and quoted templates do not count', () => {
  // lower-case prose is not the line, so the earlier real line stands
  assert.equal(evaluateFollowUps({ existingComments: ['FOLLOW-UPS: BRO-9'], commentText: 'follow-up: tweak copy' }, after).ok, true);
  assert.equal(evaluateFollowUps({ commentText: 'Template:\n```\nFOLLOW-UPS: none\n```' }, after).ok, false);
  // the description (the plan) is not read
  assert.equal(evaluateFollowUps({ description: 'FOLLOW-UPS: none' }, after).ok, false);
});

test('automated closers carry a passing line', async () => {
  const { AUTOMATED_CLOSE_LINE } = require('./follow-ups-line.js');
  assert.equal(evaluateFollowUps({ commentText: 'Closed by sweep.' + AUTOMATED_CLOSE_LINE }, after).ok, true);
  // BRO-10145: this was a list of four files, so two more closers (the Codex runner, the zombie sweep) were refused
  // on every close for a week. Every script is read now; a close whose state is a variable counts when the file names 'Done'.
  const { readFileSync, readdirSync } = await import('node:fs');
  const dir = new URL('../', import.meta.url).pathname;
  const files = readdirSync(dir, { recursive: true }).filter((f) => /\.[cm]?js$/.test(f) && !/\.test\.|(?:^|\/)(?:node_modules|tests)\//.test(f));
  const HAS = /AUTO_FU|AUTOMATED_CLOSE_LINE|followUpsLine\(/;
  const bad = []; const closers = new Set();
  for (const f of files) {
    const src = readFileSync(dir + f, 'utf8').replace(/('--state',|\bmoveCard\([^,()]+,)\s+'Done',?\s*/g, "$1 'Done', ");
    for (const line of src.split('\n').filter((l) => !/^\s*(?:\/\/|\*)/.test(l) && /'--state', 'Done'|\bmoveCard\([^,]+, 'Done'/.test(l))) {
      closers.add(f);
      if (!HAS.test(line)) bad.push(`${f}: ${line.trim().slice(0, 160)}`);
    }
    if (/'--state', state\b/.test(src) && /state = [^;\n]*'Done'/.test(src)) { closers.add(f); if (!HAS.test(src.replace(/^.*\brequire\(.*$/gm, ''))) bad.push(`${f}: closes to Done with no FOLLOW-UPS line`); }
  }
  assert.deepEqual(bad, []);
  for (const f of ['codex/daily-runner.js', 'lib/linear-started-zombie-sweep-verify.js', 'close-stuck-verified-cards.js']) assert.ok(closers.has(f), `${f} not seen as a closer`);
});

test('a line in a past comment or the description counts; this call wins', () => {
  assert.equal(evaluateFollowUps({ existingComments: ['FOLLOW-UPS: BRO-1'] }, after).ok, true);
  assert.equal(lastFollowUpsLine({ existingComments: ['FOLLOW-UPS: none'], commentText: 'FOLLOW-UPS: fix X later' }), 'fix X later');
  assert.equal(evaluateFollowUps({ existingComments: ['FOLLOW-UPS: none'], commentText: 'FOLLOW-UPS: fix X later' }, after).ok, false);
});

test('kill switch', () => {
  assert.equal(evaluateFollowUps({}, { now: after.now, env: { FOLLOW_UPS_GATE_DISABLED: '1' } }).ok, true);
});

test('the Done gate in linear-brain.js calls it', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../linear-brain.js', import.meta.url), 'utf8');
  assert.match(src, /require\('\.\/lib\/follow-ups-line\.js'\)\.evaluateFollowUps/);
  const ses = fs.readFileSync(new URL('../linear-session.js', import.meta.url), 'utf8');
  assert.match(ses, /require\('\.\/lib\/follow-ups-line\.js'\)\.evaluateFollowUps/);
});

// BRO-9347: every close template a worker copies must carry the line at the start of a
// line (a literal \n before it), or a verbatim copy is refused from BLOCK_FROM. The first
// version appended " + FOLLOW-UPS: none" inline, which LINE_RE never matches.
test('close templates put FOLLOW-UPS on its own line and pass the gate', async () => {
  const { readFileSync, readdirSync } = await import('node:fs');
  const files = [
    ...readdirSync('docs/cloud-routines').filter(f => f.endsWith('.md')).map(f => `docs/cloud-routines/${f}`),
    'cloud-memory/linear-board-workflow.md', 'scripts/cloud-worker-pick.js',
  ];
  let checked = 0;
  for (const f of files) {
    for (const line of readFileSync(f, 'utf8').split('\n')) {
      if (!/--state Done --comment/.test(line)) continue;
      checked++;
      const m = line.match(/\\n(?:\\n)?FOLLOW-UPS: (none|BRO-\d+)/);
      assert.ok(m, `${f}: close template lacks a "\\nFOLLOW-UPS: none" line: ${line.slice(0, 160)}`);
      const filled = `Outcome: fixed.\nPR-EVIDENCE: merged deployed checked (https://x/commit/abc)\n\nFOLLOW-UPS: ${m[1]}`;
      assert.equal(evaluateFollowUps({ commentText: filled }, after).ok, true, f);
    }
  }
  assert.ok(checked >= 9, `expected at least 9 close templates, found ${checked}`);
  // The inline form the first draft used is refused.
  assert.equal(evaluateFollowUps({ commentText: 'Did X. + PR-EVIDENCE: y + FOLLOW-UPS: none' }, after).ok, false);
});
