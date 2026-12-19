// BRO-9564: workflows whose job rewrites tracked files as byproducts must discard the unstaged
// copies before the push script runs, or its autostash restore records an autostash-conflict row.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (f) => fs.readFileSync(new URL(`../../.github/workflows/${f}`, import.meta.url), 'utf8');
const pushAfterDiscard = (text, discardRe) => {
  const lines = text.split('\n');
  const pushes = lines.map((l, i) => (/bash scripts\/lib\/push-with-retry\.sh/.test(l) ? i : -1)).filter((i) => i >= 0);
  assert.ok(pushes.length > 0);
  return { lines, pushes, discards: lines.map((l, i) => (discardRe.test(l) ? i : -1)).filter((i) => i >= 0) };
};

test('check-performance.yml: both bundle-size commit steps discard build byproducts right before the push', () => {
  const { pushes, discards } = pushAfterDiscard(read('check-performance.yml'), /git checkout -- \./);
  const bundlePushes = pushes.slice(0, 2);
  for (const p of bundlePushes) assert.ok(discards.some((d) => d < p && p - d <= 3), `no discard before push at line ${p + 1}`);
});

test('reddit-engagement-digest.yml: draft commit step discards the audit byproducts before the push', () => {
  const text = read('reddit-engagement-digest.yml');
  assert.match(text, /for f in data\/audit\/show-review-gap\.json data\/audit\/url-mismatch-suspects\.json; do git checkout -- "\$f"/);
});
