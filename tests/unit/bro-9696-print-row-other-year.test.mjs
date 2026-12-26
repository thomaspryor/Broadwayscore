// BRO-9696 class guard: a dated Theatre Record print row (one production's review) must not take
// a same-critic article dated a year+ away. The Dec 18 Mail+ edition ingest merged a 2021 article
// into the 2006 Wicked Daily Mail row: url swapped, print date replaced by 2021-08-05, and the
// review read as a class-A cross-market leak onto the 2021 US tour.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { useShowsFixture: installShowsFixture } = require('../../scripts/lib/shows-json-fixture.js');
const _tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bro9696-reg-'));
fs.writeFileSync(path.join(_tmp, 'critic-registry.json'), JSON.stringify({ critics: [] }));
process.env.BSC_CRITIC_REGISTRY_PATH = path.join(_tmp, 'critic-registry.json');
const { createOrMergeReviewFile } = require('../../scripts/lib/review-file-writer.js');
const { printRowOtherYearArticle } = require('../../scripts/lib/review-slot-guards.js');

const SHOW = { id: 'wicked-test-west-end-2021', title: 'Wicked', venue: 'Apollo Victoria Theatre', category: 'west-end', openingDate: '2006-09-27', status: 'open' };
process.on('exit', installShowsFixture([SHOW]));
const MAILPLUS = 'https://newspaper.dailymail.com/edition/showbiz/theatre/92247/shipshape-felicity';
const row = (o = {}) => ({ source: 'theatre-record', theatreRecordUrl: 'https://www.theatrerecord.com/archive/issue/978#page=13', url: null, publishDate: '2006-09-29', ...o });

test('predicate: only a dated print row against another-year article at another url', () => {
  assert.match(printRowOtherYearArticle(row(), { url: MAILPLUS, publishDate: '2021-08-05' }), /print-row-other-year/);
  assert.equal(printRowOtherYearArticle(row(), { url: MAILPLUS, publishDate: '2006-09-30' }), null, 'same production: the outlet url for the print text');
  assert.equal(printRowOtherYearArticle(row({ source: 'ingest-urls', theatreRecordUrl: undefined }), { url: MAILPLUS, publishDate: '2021-08-05' }), null, 'not a print row');
  assert.equal(printRowOtherYearArticle(row({ publishDate: null }), { url: MAILPLUS, publishDate: '2021-08-05' }), null, 'undated print row');
  assert.equal(printRowOtherYearArticle(row(), { url: MAILPLUS }), null, 'undated incoming');
  assert.equal(printRowOtherYearArticle(row({ url: MAILPLUS }), { url: MAILPLUS, publishDate: '2021-08-05' }), null, 'same url');
  assert.match(printRowOtherYearArticle(row(), { url: MAILPLUS, publishDate: '5 August 2021' }) || '', /print-row-other-year/, 'long-form date is parsed');
  assert.equal(printRowOtherYearArticle(row({ publishDate: '29 September 2006' }), { url: MAILPLUS, publishDate: '2006-10-01' }), null, 'long-form print date, same production');
  assert.equal(printRowOtherYearArticle(row(), { url: MAILPLUS, publishDate: '2021-08-05', urlManualOverride: true }), null, 'a person supplied this url');
});

test('writer leaves the 2006 print row as it was', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro9696-'));
  try {
    const showDir = path.join(dir, SHOW.id);
    fs.mkdirSync(showDir, { recursive: true });
    const file = path.join(showDir, 'daily-mail--patrick-marmion.json');
    const before = { showId: SHOW.id, outletId: 'daily-mail', outlet: 'Daily Mail', criticName: 'Patrick Marmion', ...row(),
      fullText: 'Elphaba arrives at Shiz and the green girl finds her voice at last. '.repeat(20), contentTier: 'complete' };
    fs.writeFileSync(file, JSON.stringify(before));
    const res = createOrMergeReviewFile(SHOW.id, {
      outletId: 'daily-mail', outlet: 'Daily Mail', criticName: 'Patrick Marmion', source: 'ingest-urls',
      url: MAILPLUS, publishDate: '2021-08-05', fields: { fullText: 'A brisk revival of a comedy with Felicity in fine form throughout. '.repeat(20) },
    }, { reviewTextsDir: dir, show: SHOW });
    assert.equal(res.action, 'skipped', JSON.stringify(res));
    assert.match(res.reason, /print-row-other-year/);
    const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(rec.url, null);
    assert.equal(rec.publishDate, '2006-09-29');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('review-field-edit clears the url on a print row whose url text was replaced as another production', () => {
  const { applyReviewFieldEdit } = require('../../scripts/lib/review-field-edit.js');
  const stamp = { fixId: 'bro-9696', at: '2026-12-21T00:00:00.000Z' };
  const action = { file: `${SHOW.id}/daily-mail--patrick-marmion.json`, field: 'url', oldValue: MAILPLUS, newValue: '' };
  const trimmed = { reason: 'theatre-record wrong-production text replaced (BRO-6154)', fromLength: 4150, at: '2026-12-19T14:54:53.462Z' };
  const base = { showId: SHOW.id, outletId: 'daily-mail', criticName: 'Patrick Marmion', ...row({ url: MAILPLUS }) };
  const ok = applyReviewFieldEdit({ ...base, fullTextTrimmed: trimmed }, action, stamp, {});
  assert.equal(ok.ok, true, ok.reason);
  assert.equal(ok.record.url, '');
  assert.equal(applyReviewFieldEdit(base, action, stamp, {}).ok, false, 'no proof without the BRO-6154 replacement');
  assert.equal(applyReviewFieldEdit({ ...base, source: 'ingest-urls', theatreRecordUrl: undefined, fullTextTrimmed: trimmed }, action, stamp, {}).ok, false, 'not a print row');
  const replace = { ...action, newValue: 'https://www.dailymail.co.uk/tvshowbiz/article-1234567/Wicked-review.html' };
  assert.equal(applyReviewFieldEdit({ ...base, fullTextTrimmed: trimmed }, replace, stamp, {}).ok, false, 'the breadcrumb allows clearing only, never a new url');
  assert.equal(applyReviewFieldEdit({ ...base, fullTextTrimmed: trimmed, urlManualOverride: true }, action, stamp, {}).ok, false, 'never over a human url lock');
});
