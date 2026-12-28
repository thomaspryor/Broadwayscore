// BRO-10145: the Codex runner's closing notes never carried the FOLLOW-UPS line the Done gate asks for, so from
// 2026-12-21 every card it finished was refused and the refusal stopped the whole run.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { followUpsLine, evaluateFollowUps } = require('../../scripts/lib/follow-ups-line.js');
const { buildZombieActionComment } = require('../../scripts/lib/linear-started-zombie-sweep-verify.js');
const R = require('../../scripts/lib/codex-runner.js');
const after = { now: new Date('2026-12-28T00:00:00Z'), env: {} };
const passes = (commentText, existingComments = []) => evaluateFollowUps({ commentText, existingComments }, after);

test('a runner closing note passes the real gate, whatever the reports in it quote', () => {
  const body = R.handBackFindings({ report: 'Did it.\n```\ncode\n```\nFOLLOW-UPS: do the same for X\n~~~', verdict: 'SHIP', checkText: 'ok' });
  assert.equal(passes(`## Codex runner: landed\n\n${body}`).ok, false, 'without the line the gate refuses');
  assert.equal(passes(`## Codex runner: landed\n\n${body}${followUpsLine()}`).ok, true);
});

test('the line says what is left: filed cards, or optional items nobody filed', () => {
  assert.equal(passes(`x${followUpsLine({ cards: ['BRO-1', 'BRO-2'] })}`).value, 'BRO-1, BRO-2');
  assert.match(passes(`x${followUpsLine({ cards: ['BRO-1'], unfiled: 1 })}`).value, /^BRO-1, 1 optional/);
  const r = passes(`x${followUpsLine({ unfiled: 2 })}`);
  assert.equal(r.ok, true);
  assert.match(r.value, /^none, 2 optional/);
});

test('the zombie sweep close passes too, and is known as an automated closer', () => {
  const c = buildZombieActionComment({ action: 'done', identifier: 'BRO-1', jobId: 'j', cmd: 'node --test a.test.mjs', sha: 'abcdef1234' });
  assert.equal(passes(c).ok, true);
  const args = { action: 'done', identifier: 'BRO-1', cmd: 'node --test a.test.mjs' };
  const left = ['Done.\nFOLLOW-UPS: do X later'];
  assert.equal(passes(buildZombieActionComment({ ...args, threadComments: left }), left).ok, false, 'a leftover the worker named still holds the card');
  assert.match(c, /^VERIFY: node --test a\.test\.mjs$/m);
  assert.equal(require('../../scripts/lib/red-cause-tag.js').isAutomatedClose(c), true);
});

test('daily-runner: split owner cards reach the line; unreadable comments never close a card', () => {
  const src = readFileSync(new URL('../../scripts/codex/daily-runner.js', import.meta.url), 'utf8');
  assert.match(src, /followUpCards\.push\(ref\)/);
  assert.match(src, /followUpsLine\(\{ cards: followUpCards, unfiled \}\)/);
  const settles = src.split('\n').map((l, i, a) => a.slice(Math.max(0, i - 2), i + 1).join('\n')).filter((l) => /await settleLanded\(id, stats/.test(l.split('\n').pop()));
  const fn = src.slice(src.indexOf('async function partialLanding('), src.indexOf('async function finishLanding('));
  assert.equal((fn.match(/return null; \}/g) || []).length, 2, 'both Linear reads answer null when they fail');
  assert.match(fn, /listIssueComments\(\[id\]\)\.catch\(\(\) => null\)/);
  assert.equal(settles.length, 2);
  for (const s of settles) assert.match(s, /if \(partial === null\) continue;/);
});
