// BRO-8927: the post-deploy "reviews are in" push must stay advisory, bounded, after every deploy check,
// and run on a fresh core-data checkout. These assert the shape of the real workflow file.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const text = fs.readFileSync(new URL('../../.github/workflows/vercel-deploy.yml', import.meta.url), 'utf8');
const blocks = text.split(/\n(?=      - name: )/);
const find = (name) => blocks.find(b => b.startsWith(`      - name: ${name}`));
const idx = (name) => blocks.findIndex(b => b.startsWith(`      - name: ${name}`));
const NAMES = ['Refresh core data (reviews-in push)', 'Send held reviews-in push (after prod deploy)', 'Save reviews-in push markers'];

test('the three reviews-in steps exist, are advisory, bounded and skip a superseded deploy', () => {
  for (const n of NAMES) {
    const b = find(n);
    assert.ok(b, `missing step ${n}`);
    assert.match(b, /continue-on-error: true/, `${n} must not fail the deploy`);
    assert.match(b, /timeout-minutes: \d+/, `${n} needs a timeout`);
  }
  for (const n of NAMES.slice(0, 2)) assert.match(find(n), /success\(\) && steps\.deploy\.outputs\.superseded != 'true'/);
});

test('they run after Deploy to Production, the smoke test, the watermark dispatch and the guards', () => {
  const first = idx(NAMES[0]);
  for (const n of ['Deploy to Production', 'Smoke test production', 'Setup Playwright', 'Dispatch async watermark + stage-latency update']) {
    const i = idx(n);
    if (i === -1) continue;
    assert.ok(i < first, `${n} must come before the reviews-in push`);
  }
  assert.ok(idx(NAMES[1]) > first && idx(NAMES[2]) > idx(NAMES[1]));
});

test('the send step caps each attempt, retries on any "held" line, and only reports a changed marker', () => {
  const b = find(NAMES[1]);
  assert.match(b, /timeout 150 node scripts\/dispatch-reviews-in-push\.js --ready-auto/);
  assert.match(b, /grep -qi 'held'/);
  assert.match(b, /marker_changed=true/);
  assert.ok(find(NAMES[2]).includes("steps.reviews_in_push.outputs.marker_changed == 'true'"));
});
