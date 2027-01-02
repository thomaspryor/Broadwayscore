// BRO-10373: ingest must not create a second record for a URL the show already
// holds under the sister paper (The Times / The Sunday Times share a website).
// LIVE-DATA-LANE: runs the real ingest CLI, which reads shows.json and the outlet and critic registries.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');
const { sisterOutletHoldingUrl } = require('../../scripts/lib/sister-outlet-url.js');
const { findExistingReviewFile } = require('../../scripts/lib/review-normalization.js');
const { outlets } = require('../../data/outlet-registry.json');

const URL_ = 'https://www.thetimes.com/culture/theatre-dance/article/theatre-review-anatomy-of-a-suicide-tristan-yseult-bl2qf0c2q';

function showDirWith(t, files) {
  const dir = makeTmpDir(t, 'sister-url-');
  for (const [name, data] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), JSON.stringify(data));
  return dir;
}
const sunday = { outletId: 'sunday-times', criticName: 'Maxie Szalwinska', url: URL_ };

test('a Sunday Times record is found when the URL resolves to The Times', (t) => {
  const showDir = showDirWith(t, { 'sunday-times--maxie-szalwinska.json': sunday });
  const holder = sisterOutletHoldingUrl({ showDir, url: URL_, outletId: 'times-uk', outlets });
  assert.equal(holder, 'sunday-times');
  // The lookup ingest runs next then lands on the existing record.
  assert.equal(findExistingReviewFile(showDir, holder, 'Jane Edwardes', URL_).filename, 'sunday-times--maxie-szalwinska.json');
});

test('left alone: own record exists, flagged record, other URL, unrelated outlet', (t) => {
  const ask = (files, outletId = 'times-uk', url = URL_) =>
    sisterOutletHoldingUrl({ showDir: showDirWith(t, files), url, outletId, outlets });
  assert.equal(ask({
    'sunday-times--a.json': sunday,
    'times-uk--b.json': { ...sunday, outletId: 'times-uk' },
  }), null);
  assert.equal(ask({ 'sunday-times--a.json': { ...sunday, wrongProduction: true } }), null);
  // wrongAttribution says "this article is not mine" (shadowlands-west-end-2026 Mail on Sunday).
  assert.equal(ask({ 'sunday-times--a.json': { ...sunday, wrongAttribution: true } }), null);
  assert.equal(ask({ 'sunday-times--a.json': sunday }, 'times-uk', `${URL_}-other`), null);
  assert.equal(ask({ 'sunday-times--a.json': sunday }, 'guardian'), null);
});

test('ingest-review-from-url updates the sister record instead of creating a second one', (t) => {
  const dataDir = makeTmpDir(t, 'sister-ingest-');
  const showDir = path.join(dataDir, 'anatomy-of-a-suicide-west-end-2017');
  fs.mkdirSync(showDir);
  fs.writeFileSync(path.join(showDir, 'sunday-times--maxie-szalwinska.json'), JSON.stringify(sunday));
  const html = path.join(dataDir, 'page.html');
  fs.writeFileSync(html, '<html><head><meta property="article:published_time" content="2017-06-18T00:00:00Z"></head>'
    + '<body><h1>Anatomy of a Suicide</h1><p>' + 'Anatomy of a Suicide at the Royal Court. '.repeat(20) + '</p><span>★★★★★</span></body></html>');
  const out = execFileSync(process.execPath, [
    fileURLToPath(new URL('../../scripts/ingest-review-from-url.js', import.meta.url)),
    '--show=anatomy-of-a-suicide-west-end-2017', `--url=${URL_}`, '--outlet=sunday-times',
    '--critic=Jane Edwardes', `--data-dir=${dataDir}`, `--html-file=${html}`, '--dry-run',
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 });
  assert.match(out, /Would update: .*sunday-times--maxie-szalwinska\.json/);
  assert.doesNotMatch(out, /Would create/);
});
