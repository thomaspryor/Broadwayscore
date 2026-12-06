import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const check = require('../../scripts/lib/opening-night-checks/fulltext-mentions-show.check.js');
test('a non-shipped duplicate sharing a URL cannot create a short-text warning', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fulltext-dupe-'));
  try {
    const show = { id: 'test-show', title: 'Test Show' };
    const dir = path.join(root, show.id);
    fs.mkdirSync(dir);
    const url = 'https://example.com/review';
    fs.writeFileSync(path.join(dir, 'canonical.json'), JSON.stringify({ url, outletId: 'canonical', fullText: 'Test Show '.repeat(20) }));
    fs.writeFileSync(path.join(dir, 'duplicate.json'), JSON.stringify({ url, outletId: 'other', duplicateOf: 'canonical.json' }));
    const context = { reviewTextsRoot: root, reviewsDoc: { [show.id]: [{ url, outletId: 'canonical' }] } };
    assert.equal(check.run(show, context).ok, true);
    fs.writeFileSync(path.join(dir, 'canonical.json'), JSON.stringify({ url, outletId: 'canonical' }));
    assert.equal(check.run(show, context).ok, false, 'a short shipped source still warns');
    fs.unlinkSync(path.join(dir, 'canonical.json'));
    assert.equal(check.run(show, context).ok, false, 'missing canonical still warns');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
