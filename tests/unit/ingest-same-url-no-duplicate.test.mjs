// BRO-10373: ingest must not create a second record for a URL the show already
// holds under the sister paper (The Times / The Sunday Times share a website).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { sisterOutletHoldingUrl } = require('../../scripts/lib/sister-outlet-url.js');
const { findExistingReviewFile } = require('../../scripts/lib/review-normalization.js');
const { outlets } = require('../../data/outlet-registry.json');

const URL_ = 'https://www.thetimes.com/culture/theatre-dance/article/theatre-review-anatomy-of-a-suicide-tristan-yseult-bl2qf0c2q';

function showDirWith(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sister-url-'));
  for (const [name, data] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), JSON.stringify(data));
  return dir;
}
const sunday = { outletId: 'sunday-times', criticName: 'Maxie Szalwinska', url: URL_ };

test('a Sunday Times record is found when the URL resolves to The Times', () => {
  const showDir = showDirWith({ 'sunday-times--maxie-szalwinska.json': sunday });
  const holder = sisterOutletHoldingUrl({ showDir, url: URL_, outletId: 'times-uk', outlets });
  assert.equal(holder, 'sunday-times');
  // The lookup ingest runs next then lands on the existing record.
  assert.equal(findExistingReviewFile(showDir, holder, 'Jane Edwardes', URL_).filename, 'sunday-times--maxie-szalwinska.json');
});

test('left alone: own record exists, flagged record, other URL, unrelated outlet', () => {
  const ask = (files, outletId = 'times-uk', url = URL_) =>
    sisterOutletHoldingUrl({ showDir: showDirWith(files), url, outletId, outlets });
  assert.equal(ask({
    'sunday-times--a.json': sunday,
    'times-uk--b.json': { ...sunday, outletId: 'times-uk' },
  }), null);
  assert.equal(ask({ 'sunday-times--a.json': { ...sunday, wrongProduction: true } }), null);
  assert.equal(ask({ 'sunday-times--a.json': sunday }, 'times-uk', `${URL_}-other`), null);
  assert.equal(ask({ 'sunday-times--a.json': sunday }, 'guardian'), null);
});

test('ingest-review-from-url runs the check before it looks for an existing record', () => {
  const src = fs.readFileSync(new URL('../../scripts/ingest-review-from-url.js', import.meta.url), 'utf8');
  const check = src.indexOf('sisterOutletHoldingUrl({');
  assert.ok(check > 0 && check < src.indexOf('const preExisting = findExistingReviewFile('));
});
