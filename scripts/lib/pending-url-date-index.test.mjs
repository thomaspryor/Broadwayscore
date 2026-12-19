import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { makeTmpDir } = require('./tmpdir-for-tests.js');
const { isFarBeforeRun, pendingUrlDateIndex, resetPendingUrlDateIndex } = require('./gap-ingest-policy.js');

test('BRO-8440: a null publishDate pending file under another show still dates its url', (t) => {
  const dir = makeTmpDir(t, 'pend-');
  fs.mkdirSync(path.join(dir, '_pending', 'other-show-2019'), { recursive: true });
  fs.writeFileSync(path.join(dir, '_pending', 'other-show-2019', 'a.json'), JSON.stringify({
    url: 'https://example.com/roundup', publishDate: null, promoteSettled: 'outside-all',
    promoteSkippedReason: 'article published 2017-12-24 is outside this production\'s window',
  }));
  resetPendingUrlDateIndex();
  const idx = pendingUrlDateIndex(dir, (u) => u);
  assert.equal(idx.get('https://example.com/roundup'), '2017-12-24');
  const show = { openingDate: '2026-11-28', previewsStartDate: '2026-11-28' };
  assert.equal(isFarBeforeRun('2017-12-24', show), true);
  assert.equal(isFarBeforeRun('2026-06-01', show), false); // inside the cluster window: never tagged from cross-show evidence
  assert.equal(isFarBeforeRun(null, show), false);
  resetPendingUrlDateIndex();
});

test('BRO-8440: only promote-settled outside-all notes count, and the latest date wins per url', (t) => {
  const dir = makeTmpDir(t, 'pend2-');
  const note = (d) => `article published ${d} is outside this production's window`;
  for (const [sid, rec] of [
    ['a-2019', { url: 'https://example.com/x', publishDate: '2017-01-01', pendingReason: 'date_implausible' }],
    ['b-2019', { url: 'https://example.com/y', promoteSettled: 'outside-all', promoteSkippedReason: note('2017-01-01') }],
    ['c-2026', { url: 'https://example.com/y', promoteSettled: 'outside-all', promoteSkippedReason: note('2026-11-30') }],
    ['d-2026', { url: 'https://example.com/z', promoteSkippedReason: note('2017-01-01') }],
  ]) {
    fs.mkdirSync(path.join(dir, '_pending', sid), { recursive: true });
    fs.writeFileSync(path.join(dir, '_pending', sid, 'r.json'), JSON.stringify(rec));
  }
  resetPendingUrlDateIndex();
  const idx = pendingUrlDateIndex(dir, (u) => u);
  assert.equal(idx.has('https://example.com/x'), false);
  assert.equal(idx.has('https://example.com/z'), false);
  assert.equal(idx.get('https://example.com/y'), '2026-11-30');
  resetPendingUrlDateIndex();
});
