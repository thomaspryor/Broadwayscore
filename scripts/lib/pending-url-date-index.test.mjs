import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { makeTmpDir } = require('./tmpdir-for-tests.js');
const { pendingUrlDateIndex, resetPendingUrlDateIndex, pendingPriorRunUrls } = require('./gap-ingest-policy.js');

test('BRO-8440: a null publishDate pending file under another show still dates its url', (t) => {
  const dir = makeTmpDir(t, 'pend-');
  fs.mkdirSync(path.join(dir, '_pending', 'other-show-2019'), { recursive: true });
  fs.writeFileSync(path.join(dir, '_pending', 'other-show-2019', 'a.json'), JSON.stringify({
    url: 'https://example.com/roundup', publishDate: null,
    promoteSkippedReason: 'article published 2017-12-24 is outside this production\'s window',
  }));
  resetPendingUrlDateIndex();
  const idx = pendingUrlDateIndex(dir, (u) => u);
  assert.equal(idx.get('https://example.com/roundup'), '2017-12-24');
  const show = { openingDate: '2026-11-28', previewsStartDate: '2026-11-28' };
  assert.equal(pendingPriorRunUrls([{ url: 'https://example.com/roundup', publishDate: '2017-12-24' }], show).size, 1);
  resetPendingUrlDateIndex();
});
