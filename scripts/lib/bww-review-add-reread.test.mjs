// BRO-8467: model-variance holds get one re-read; real refusals do not.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const A = createRequire(import.meta.url)('./bww-review-add.js');

test('an empty reading and a theatre-not-in-text reading are re-read', () => {
  assert.equal(A.worthRereading(A.checkReading({}, { text: 'x '.repeat(300), today: '2026-11-29', headline: 'Betrayal' })), true);
  assert.equal(A.worthRereading({ ok: false, reason: 'theatre "Natti-Willsky Performance Center" not in the text' }), true);
});

test('real refusals and passing readings are not re-read', () => {
  assert.equal(A.worthRereading({ ok: false, reason: 'title "X" not in the text' }), false);
  assert.equal(A.worthRereading({ ok: false, reason: 'no theatre named' }), false);
  assert.equal(A.worthRereading({ ok: true, facts: {} }), false);
  assert.equal(A.worthRereading(null), false);
});

test('add-plan wires the re-read through the shared helper', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../bww-regional-add-plan.js', import.meta.url), 'utf8');
  assert.match(src, /A\.worthRereading\(checked\)/);
});
