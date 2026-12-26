// BRO-9006: owner-correction classifier and its wiring into session-retro (requires the real functions, no copies).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const OC = require('./owner-corrections.js');
const R = require('./session-retro.js');
const { makeTmpDir } = require('./tmpdir-for-tests.js');

test('flags real-style owner pushback', () => {
  assert.equal(OC.classify('did you fix this systematically?'), 'systematic-fix');
  assert.equal(OC.classify('Did you actually test that on mobile?'), 'did-you-test');
  assert.equal(OC.classify('it is still not showing on the homepage'), 'not-done');
  assert.equal(OC.classify("that's not what I asked for"), 'wrong-approach');
  assert.equal(OC.classify('stop. undo that'), 'stop-undo');
});

test('ignores ordinary owner turns and harness text', () => {
  for (const t of ['yes ship it', 'Approved', 'can you add a filter for off-broadway shows', 'thanks, looks good', 'No problem, merge it', 'no, go ahead', 'wait for the deploy then continue', 'did you see my email?', 'Did you check the logs? ok', "please check why this doesn't work on mobile", 'Why did you pick that approach? just curious', 'This session is being continued from a previous conversation. did you test', 'what is the score for Hamilton?', 'x'.repeat(2000) + ' did you test']) {
    assert.equal(OC.classify(OC.ownerText(t)), null, t.slice(0, 40));
  }
  assert.equal(OC.ownerText('Base directory for this skill: x did you test'), '');
  assert.equal(OC.ownerText('<system-reminder>did you test?</system-reminder>'), '');
  assert.equal(OC.ownerText('[SYSTEM NOTIFICATION - NOT USER INPUT] did you test'), '');
  assert.equal(OC.ownerText([{ type: 'tool_result', content: 'did you test' }]), '');
  assert.equal(OC.ownerText([{ type: 'text', text: 'did you test' }]), 'did you test');
});

test('analyze records corrections, signals and the rollup groups themes', (t) => {
  const u = (text, t) => JSON.stringify({ sessionId: 's9', type: 'user', timestamp: t, message: { content: text } });
  const r = R.analyze([u('please fix the badge', '2026-01-01T00:00:00Z'), u('did you test it?', '2026-01-01T00:01:00Z'), u('did you run it?', '2026-01-01T00:02:00Z'), u('did you fix this systematically?', '2026-01-01T00:03:00Z')]);
  assert.deepEqual(r.ownerCorrections, { count: 3, themes: { 'did-you-test': 2, 'systematic-fix': 1 } });
  assert.deepEqual(R.signals(r).filter((s) => s.startsWith('correction:')).sort(), ['correction:did-you-test', 'correction:systematic-fix']);
  const ledger = path.join(makeTmpDir(t, 'oc-'), 'l.jsonl');
  const now = new Date().toISOString();
  const row = (id) => JSON.stringify({ v: 2, sessionId: id, endAt: now, recordedAt: now, signals: R.signals(r), ownerCorrections: r.ownerCorrections });
  fs.writeFileSync(ledger, [row('a'), row('b')].join('\n') + '\n');
  const out = [];
  const top = R.rollup(7, false, { ledger, log: (m) => out.push(m) });
  assert.match(out.join('\n'), /ownerCorrections.*6 correction turn\(s\) in 2 of 2/);
  assert.match(out.join('\n'), /did-you-test: 4 turn\(s\) across 2 session\(s\) \(recurring\)/);
  assert.ok(top.some(([s]) => s === 'correction:did-you-test'));
});
