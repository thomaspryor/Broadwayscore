/**
 * BRO-9312: new reviews kept arriving without a publish date although the page carried one.
 *  1. gap-acceptance.recoverReviewText was handed the page's date for its production check and dropped
 *     it (30% of gap-recovered reviews undated); a url move also cleared the stored date.
 *  2. The readers could not read datelines several outlets print (no year, Drupal stamp, "Review date:").
 * Drives the real functions (CLAUDE.md §15). Run: node --test tests/unit/bro-9312-recovered-review-dates.test.mjs
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.join(import.meta.dirname, '..', '..');
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bro9312-')));
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));
const SHOW = { id: 'joe-turners-come-and-gone-2026', title: "Joe Turner's Come and Gone", previewsStartDate: '2026-03-01', openingDate: '2026-03-15', closingDate: '2026-08-30' };
process.env.SHOWS_JSON_PATH = path.join(TMP, 'shows.json');
process.env.REVIEW_TEXTS_LOCK_PATH = path.join(TMP, 'review-texts.lock');
fs.writeFileSync(process.env.SHOWS_JSON_PATH, JSON.stringify([SHOW]));

const gate = require('../../scripts/lib/gap-acceptance.js');
const { printedDateline, bodyTextPublishDate } = require('../../scripts/lib/printed-dateline.js');
const { storedTextDateline } = gate;
const { extractPublishDateDetailed, resolveMissingPublishDate, pageDatePreferringRecord } = require('../../scripts/lib/html-publish-date.js');
const { fillPublishDateFromHtml } = require('../../scripts/lib/fill-publish-date-from-html.js');

const GOOD = "Joe Turner's Come and Gone returned to the stage this week in a production that finds new urgency in August Wilson's text. ".repeat(30);
const LSA = 'http://www.lightingandsoundamerica.com/news/story.asp?ID=X';
const URL_A = 'https://www.nytimes.com/theater/joe-turners-review.html';
const URL_B = 'https://www.nytimes.com/theater/joe-turner-review-moved.html';
let n = 0;
function record(extra = {}) {
  const dir = path.join(TMP, `c${++n}`, SHOW.id);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, 'nytimes--jesse-green.json');
  fs.writeFileSync(filePath, JSON.stringify({ showId: SHOW.id, outletId: 'nytimes', criticName: 'Jesse Green', url: URL_A, fullText: 'Short excerpt.', contentTier: 'excerpt', ...extra }, null, 2));
  return filePath;
}
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const recover = (filePath, extra = {}) => {
  const r = gate.recoverReviewText({ filePath, rawText: GOOD, labels: { fetchMethod: 'gap-recovery-refetch-free', sourceMethod: 't' }, ...extra });
  assert.equal(r.ok, true, r.reason);
  return read(filePath);
};

describe('a recovered text stores the date its page carries', () => {
  test('undated record: page date stored as a page date', () => {
    const d = recover(record(), { pageDate: '2026-03-16' });
    assert.equal(d.publishDate, '2026-03-16');
    assert.equal(d.dateSource, 'html-page');
  });
  test('an archived copy is marked html-archive (label or via)', () => {
    assert.equal(recover(record(), { pageDate: '2026-03-16', via: 'archive:20260401000000' }).dateSource, 'html-archive');
    assert.equal(recover(record(), { pageDate: '2026-03-16', labels: { fetchMethod: 'gap-recovery-wayback-earliest', sourceMethod: 't' } }).dateSource, 'html-archive');
  });
  test('a url found through the Wayback index but fetched live is a live page', () => {
    assert.equal(recover(record(), { pageDate: '2026-03-16', labels: { fetchMethod: 'gap-recovery-url-find', sourceMethod: 't' }, via: 'url-find:WAYBACK_CDX:direct' }).dateSource, 'html-page');
  });
  test('a real stored date at the same url is kept; a provisional one is replaced', () => {
    assert.equal(recover(record({ publishDate: '2026-03-15', dateSource: 'html-page' }), { pageDate: '2026-03-16' }).publishDate, '2026-03-15');
    assert.equal(recover(record({ publishDate: '2026-03-14', dateSource: 'llm-scoring' }), { pageDate: '2026-03-16' }).publishDate, '2026-03-16');
  });
  test('same url, implausible page date: not stored, no wrongProduction flag, kept as a candidate', () => {
    const d = recover(record(), { pageDate: '2009-04-17' });
    assert.equal(d.publishDate, undefined);
    assert.ok(!d.wrongProduction);
    assert.equal(d.pageDateCandidate, '2009-04-17');
    assert.ok(!d.needsDateRecheck, 'the recheck sweep would store it on an undated record');
    assert.ok(d.fullText.length > 1000, 'the text itself still lands');
  });
  test('a page date over 7 days from the provisional date is a candidate, not a replacement', () => {
    const d = recover(record({ publishDate: '2026-03-14', dateSource: 'roundup-article' }), { pageDate: '2026-05-20' });
    assert.equal(d.publishDate, '2026-03-14');
    assert.equal(d.dateSource, 'roundup-article');
    assert.equal(d.pageDateCandidate, '2026-05-20');
    assert.equal(d.needsDateRecheck, true);
  });
  test('an accepted page date settles an old candidate', () => {
    const d = recover(record({ publishDate: '2026-03-14', dateSource: 'llm-scoring', pageDateCandidate: '2026-05-20', needsDateRecheck: true }), { pageDate: '2026-03-16' });
    assert.equal(d.publishDate, '2026-03-16');
    assert.ok(!d.pageDateCandidate && !d.needsDateRecheck);
  });
  test('a url move keeps a date the new page confirms, and takes the new page date over the old', () => {
    const move = (publishDate) => recover(record({ publishDate, dtliExcerpt: GOOD.slice(0, 240) }), { url: URL_B, expectUrl: URL_A, pageDate: '2026-03-16' });
    for (const old of ['2026-03-16', '2026-03-14']) {
      const d = move(old);
      assert.equal(d.url, URL_B);
      assert.equal(d.publishDate, '2026-03-16', `old ${old}`);
    }
  });
  test('a url move with no date anywhere still clears the old article date', () => {
    const d = recover(record({ publishDate: '2026-03-16', dtliExcerpt: GOOD.slice(0, 240) }), { url: URL_B, expectUrl: URL_A });
    assert.equal(d.publishDate, undefined);
  });
  test('no page date: the dateline printed in the text is used', () => {
    const d = recover(record(), { rawText: `A play that still burns\n\nThursday, 19th March — By Lucy Popescu\n\n${GOOD}` });
    assert.equal(d.publishDate, '2026-03-19');
    assert.equal(d.dateSource, 'text-regex');
  });
  test('a page with no date leaves the record undated, never guessed', () => {
    assert.equal(recover(record()).publishDate, undefined);
  });
  test('browser recovery adapter passes the page through', () => {
    const { processRecoveredText } = require('../../scripts/lib/browser-recovery-helpers.js');
    const filePath = record();
    const html = `<html><head><meta property="article:published_time" content="2026-03-16T09:00:00-04:00"></head><body><p>${GOOD}</p></body></html>`;
    const r = processRecoveredText({ filePath, url: URL_A }, GOOD, { fetchMethod: 'nyt-subscriber-browser-session', sourceMethod: 't' }, { html, tracker: new Set() });
    assert.equal(r.ok, true, r.reason);
    assert.equal(read(filePath).publishDate, '2026-03-16');
  });
});

test('CLASS GUARD: every caller of the recovery gate hands it the page date (or the page)', () => {
  const files = [];
  const walk = (dir) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) { if (e.name !== 'node_modules') walk(path.join(dir, e.name)); } else if (/\.(js|mjs|cjs)$/.test(e.name) && !/\.test\./.test(e.name)) files.push(path.join(dir, e.name));
  } };
  walk(path.join(ROOT, 'scripts'));
  const usesAdapter = /processRecoveredText[^\n]*require\([^)]*browser-recovery-helpers|\{[^}]*processRecoveredText[^}]*\}\s*=\s*require\([^)]*browser-recovery-helpers/;
  const seen = [];
  for (const f of files) {
    if (f.endsWith('gap-acceptance.js')) continue;
    const src = fs.readFileSync(f, 'utf8');
    const fns = ['recoverReviewText', 'recoverReviewTextVerified', ...(usesAdapter.test(src) ? ['processRecoveredText'] : [])];
    for (const fn of fns) {
      for (const m of src.matchAll(new RegExp(`(?<!function )\\b${fn}\\(`, 'g'))) {
        let depth = 0, i = m.index + fn.length;
        do { if (src[i] === '(') depth++; if (src[i] === ')') depth--; i++; } while (depth && i < src.length);
        const call = src.slice(m.index, i);
        const at = `${path.relative(ROOT, f)}:${src.slice(0, m.index).split('\n').length}`;
        if (/^\w+\(\)$/.test(call)) continue; // a mention in a comment
        seen.push(at);
        assert.match(call, fn === 'processRecoveredText' ? /\bhtml:/ : /\bpageDate\b/, `${at} drops the page's publish date`);
      }
    }
  }
  assert.ok(seen.length >= 9, `expected the known callers, saw ${seen.join(', ')}`);
});

describe('printed datelines', () => {
  const line = (s) => `Standfirst here ${s} rest of the review`;
  test('no year: the weekday picks the one year inside the run', () => {
    const at = { fetchedAt: '2026-04-01T00:00:00Z' };
    assert.deepEqual(printedDateline(line('Thursday, 19th March — By Lucy Popescu'), { show: SHOW, ...at }), { date: '2026-03-19', method: 'weekday-byline' });
    // 19 March is no Friday in 2026; without a show the year is unknown; without the byline it is prose.
    assert.equal(printedDateline(line('Friday, 19th March — By Lucy Popescu'), { show: SHOW, ...at }), null);
    assert.equal(printedDateline(line('Thursday, 19th March — By Lucy Popescu'), at), null);
    assert.equal(printedDateline(line('It opened on Thursday, 19th March at the Barrymore'), { show: SHOW, ...at }), null);
    // later than the fetch: impossible
    assert.equal(printedDateline(line('Thursday, 19th March — By Lucy Popescu'), { show: SHOW, fetchedAt: '2026-03-10' }), null);
  });
  test('no year on a long run with two possible years: no guess', () => {
    const long = { openingDate: '2010-01-10' };
    assert.equal(printedDateline(line('Thursday, 19th March — By Lucy Popescu'), { show: long, fetchedAt: '2026-04-01' }), null);
  });
  test('Drupal stamp and "Review date"', () => {
    const now = new Date('2026-12-26T00:00:00Z');
    assert.equal(printedDateline('Mon, 10/26/2026 - 5:50pm by laughingcat Kokandy', { now }).date, '2026-10-26');
    assert.equal(printedDateline('Tue, 10/26/2026 - 5:50pm by laughingcat Kokandy', { now }), null);
    assert.equal(printedDateline('Body. Review date: 18 Dec 2026 Reviewed by: Steve Bennett', { now }).date, '2026-12-18');
    assert.equal(printedDateline('thru October 3rd September 25, 2026 | Review Date August 25, 2026 The', { now }).date, '2026-08-25');
  });
  test('a posted stamp beats the run date printed beside it; a disagreeing URL date vetoes', () => {
    const text = `Tue, 10/20/2026 - 1:00pm by x The show plays December 6, 2026 at the depot. ${GOOD}`;
    const now = new Date('2026-12-26T00:00:00Z');
    assert.equal(bodyTextPublishDate(text, { now }).publishDate, '2026-10-20');
    assert.equal(bodyTextPublishDate(text, { now, url: 'https://x.com/2026/10/01/a/' }).reason, 'body-url-conflict');
  });
  test('the shared ingest writer resolver reads them too', () => {
    assert.deepEqual(resolveMissingPublishDate({ fullText: `Play Thursday, 19th March — By Lucy Popescu ${GOOD}`, show: SHOW, now: new Date('2026-04-01T00:00:00Z') }), { date: '2026-03-19', dateSource: 'text-regex' });
  });
});

describe('page datelines', () => {
  const P = `<p>${'Lorem ipsum dolor sit amet. '.repeat(10)}</p>`;
  const date = (html, url = 'https://example.com/r') => (extractPublishDateDetailed(html, url) || {}).date;
  test('Drupal dateline in the article footer; a sidebar layout class on <body> does not empty the page', () => {
    assert.equal(date(`<body class="one-sidebar sidebar-first"><article><footer>\n <p class="submitted">Mon, 10/26/2026 - 5:50pm by x</p></footer>${P}<p>Runs November 5, 2026 to January 10, 2027</p></article><footer>June 1, 2020</footer></body>`), '2026-10-26');
  });
  test('Chortle "Review date:" and LSA "(8 June 2026)" in its own element', () => {
    assert.equal(date(`<body>${P}<div><b>Review date:</b> 18 Dec 2026</div></body>`), '2026-12-18');
    assert.equal(date(`<body>${P}<p><font>(8 June 2026)</font></p></body>`, LSA), '2026-06-08');
    assert.equal(date(`<body>${P}<p>Now extended to</p><p>(8 June 2027)</p></body>`), undefined, 'LSA only');
    assert.equal(date(`<body>${P}<p>(8 June 2026)</p><p>(9 June 2026)</p></body>`, LSA), undefined, 'two stamps: ambiguous');
    assert.equal(date(`<body>${P}<p>The gala (8 June 2026) sold out.</p></body>`, LSA), undefined, 'prose');
  });
  test('the Wayback recovery reads a visible dateline, not only metadata', () => {
    const d = { url: LSA };
    assert.equal(fillPublishDateFromHtml(d, `<body>${P}<p>(8 June 2026)</p></body>`, { source: 'html-archive', notAfter: '2026-07-01' }), '2026-06-08');
    assert.equal(fillPublishDateFromHtml({ url: LSA }, `<body>${P}<p>(8 June 2026)</p></body>`, { notAfter: '2026-06-01' }), null);
  });
});

describe('backfill: same vetoes as the ingest writers', () => {
  const now = new Date('2026-12-26T00:00:00Z');
  const rec = (stamp, extra = {}) => ({ fullText: `${stamp} by x ${GOOD}`, ...extra });
  test('stored-text dateline: stored, vetoed by the URL date, refused when implausible', () => {
    assert.deepEqual(storedTextDateline(rec('Mon, 03/16/2026 - 5:50pm'), { show: SHOW, now }), { date: '2026-03-16', method: 'drupal-submitted' });
    assert.match(storedTextDateline(rec('Mon, 03/16/2026 - 5:50pm', { url: 'https://x.com/2026/03/01/a/' }), { show: SHOW, now }).skip, /body-url-conflict/);
    assert.match(storedTextDateline(rec('Wed, 02/03/2016 - 1:00pm'), { show: SHOW, now }).skip, /before the show's earliest date/);
    assert.equal(storedTextDateline({ fullText: GOOD }, { show: SHOW, now }), null);
  });
  test('fetched date: implausible refused; a page confirming the stored date allowed', () => {
    assert.match(gate.backfillDateRefusal('2009-04-17', {}, SHOW), /before the show's earliest date/);
    assert.equal(gate.backfillDateRefusal('2026-03-16', {}, SHOW), null);
    assert.equal(gate.backfillDateRefusal('2009-04-17', { publishDate: '2009-04-18' }, SHOW), null);
    assert.ok(gate.backfillDateRefusal('2009-04-17', { publishDate: '2026-03-16' }, SHOW));
  });
  test('the script uses those deciders', () => {
    const src = fs.readFileSync(path.join(ROOT, 'scripts/backfill-review-dates.js'), 'utf8');
    for (const re of [/storedTextDateline\(data, \{ show:/, /backfillDateRefusal\(date, current,/, /await pageDatePreferringRecord\(html, url,/]) assert.match(src, re);
  });
  const P = `<p>${'Lorem ipsum dolor sit amet. '.repeat(10)}</p>`;
  const recent = (cls) => `<body class="has-sidebar"><div class="${cls}"><span class="post-date">June 9, 2026</span></div>${P}</body>`;
  test('a recent-posts list never dates the article', () => {
    for (const c of ['widget_recent_entries', 'recent-posts', 'latest-news']) assert.equal(extractPublishDateDetailed(recent(c), 'https://x.com/a'), null, c);
  });
  test('the WordPress record beats a date read off the visible page, never metadata', async () => {
    const visible = recent('list');
    assert.equal(await pageDatePreferringRecord(visible, 'https://x.com/a', async () => '2026-03-16'), '2026-03-16');
    assert.equal(await pageDatePreferringRecord(visible, 'https://x.com/a', async () => { throw new Error('x'); }), '2026-06-09');
    assert.equal(await pageDatePreferringRecord(visible, 'https://x.com/a', null), '2026-06-09');
    const meta = `<html><head><meta property="article:published_time" content="2026-03-15T09:00:00-04:00"></head>${visible}</html>`;
    assert.equal(await pageDatePreferringRecord(meta, 'https://x.com/a', async () => '2026-03-16'), '2026-03-15');
  });
  test('"Until (8 June 2026)" is a run date, not the LSA stamp', () => {
    assert.equal(extractPublishDateDetailed(`<body>${P}<p>Until <b>(8 June 2026)</b></p></body>`, LSA), null);
    assert.equal(extractPublishDateDetailed(`<body>${P}<p>Runs until<br/>(8 June 2026)</p></body>`, LSA), null);
    assert.equal(extractPublishDateDetailed(`<body>${P}<p>It runs: <i>(8 June 2026)</i></p></body>`, LSA), null);
    // LSA: the stamp's own block follows a last paragraph that ends on a run word, or a sentence that does.
    for (const lead of ['<p>a towering performance</p><p>', '<p>go before it closes</p><p>', '<p>He owns the opening. ', '<p>a fine performance ', '<p>that is how it runs.</p><table><tr><td>']) {
      assert.equal((extractPublishDateDetailed(`<body>${P}${lead}<font>(8 June 2026)</font></p></body>`, LSA) || {}).date, '2026-06-08', lead);
    }
  });
  test('second reader: held to the same vetoes, and never asked after a refused dateline', () => {
    const readDate = () => '2009-04-17';
    const plain = { fullText: GOOD };
    assert.match(storedTextDateline(plain, { show: SHOW, now, readDate }).skip, /before the show's earliest date/);
    assert.deepEqual(storedTextDateline(plain, { show: SHOW, now, readDate: () => '2026-03-16' }), { date: '2026-03-16', method: 'text-regex' });
    assert.match(storedTextDateline({ ...plain, url: 'https://x.com/2026/03/01/a/' }, { show: SHOW, now, readDate: () => '2026-03-16' }).skip, /body-url-conflict/);
    const refused = rec('Wed, 02/03/2016 - 1:00pm');
    assert.match(storedTextDateline(refused, { show: SHOW, now, readDate: () => '2026-03-16' }).skip, /2016-02-03/);
    const src = fs.readFileSync(path.join(ROOT, 'scripts/backfill-review-dates.js'), 'utf8');
    assert.equal((src.match(/extractDateFromText\(/g) || []).length, 1, 'only its definition: every use goes through storedTextDateline');
  });
  test('the article itself is never stripped; a later teaser <article> is', () => {
    const line = '<span class="post-date">March 16, 2026</span>';
    const at = (html) => (extractPublishDateDetailed(html, 'https://x.com/a') || {}).date;
    for (const open of ['<article class="post category-latest-news">', '<article class="latest-news">', '<main class="latest-news">', '<div class="post category-latest-news tag-recent-reviews">']) {
      assert.equal(at(`<body>${open}${line}${P}</${open.match(/\w+/)[0]}></body>`), '2026-03-16', open);
    }
    assert.equal(at(`<body><article>${P}</article><article class="related-post"><span class="post-date">June 9, 2026</span></article></body>`), undefined);
  });
  test('a stored prose date is held to the 7-day rule and the refusal', () => {
    assert.ok(gate.backfillDateRefusal('2009-04-17', { publishDate: 'April 2, 2026' }, SHOW));
    assert.ok(gate.backfillDateRefusal('2009-04-17', { publishDate: '2026-04' }, SHOW), 'month-only confirms nothing');
    assert.equal(gate.backfillDateRefusal('2009-04-17', { publishDate: 'April 18, 2009' }, SHOW), null);
    const f = gate.recoveredDateFields({ publishDate: 'April 2, 2026', dateSource: 'roundup-article' }, { pageDate: '2026-05-20', show: SHOW, now });
    assert.deepEqual(f, { pageDateCandidate: '2026-05-20', pageDateCandidateSource: 'html-page', needsDateRecheck: true });
  });
  test('a refused page date falls through to the text dateline and keeps the candidate', () => {
    const f = gate.recoveredDateFields({}, { pageDate: '2009-04-17', rawText: `Thursday, 19th March — By Lucy Popescu ${GOOD}`, show: SHOW, now });
    assert.deepEqual(f, { publishDate: '2026-03-19', dateSource: 'text-regex', pageDateCandidate: '2009-04-17', pageDateCandidateSource: 'html-page' });
  });
  test('fillPublishDateFromHtml: a date in the future or implausible for the show is not stored', () => {
    const fill = (stamp, show = SHOW) => { const d = { url: LSA }; fillPublishDateFromHtml(d, `<body>${P}<p>(${stamp})</p></body>`, { source: 'html-page', show }); return d.publishDate; };
    assert.equal(fill('16 March 2026'), '2026-03-16');
    assert.equal(fill('8 June 2019'), undefined);
    assert.equal(fill('8 June 2099'), undefined);
    assert.equal(fill('8 June 2099', null), undefined, 'the future bound needs no show');
    for (const [f, re] of [['recover-wsj-subscriber', /fillPublishDateFromHtml\([^\n]*show:/], ['recover-login-page-reviews', /fillPublishDateFromHtml\([^\n]*show:/], ['recover-wayback-reviews', /fillPublishDateFromHtml\(data, html, \{[^}]*show:/], ['backfill-network-tier-dates', /backfillDateRefusal\(date, raw, showById/]]) {
      assert.match(fs.readFileSync(path.join(ROOT, `scripts/${f}.js`), 'utf8'), re, f);
    }
  });
  test('both backfills refuse a future date, even one near a stored future date', () => {
    assert.match(gate.backfillDateRefusal('2027-06-08', {}, SHOW, { now }), /future/);
    assert.match(gate.backfillDateRefusal('2027-06-08', { publishDate: '2027-06-08' }, SHOW, { now }), /future/);
    assert.match(storedTextDateline({ fullText: GOOD }, { show: SHOW, now, readDate: () => '2027-06-08' }).skip, /future/);
  });
  test('the ingest writer: a disagreeing URL date vetoes the body date', () => {
    const fullText = `Mon, 03/16/2026 - 5:50pm by x ${GOOD}`;
    assert.equal(resolveMissingPublishDate({ fullText, url: 'https://x.com/2026/03/01/a/', show: SHOW, now }), null);
    assert.equal(resolveMissingPublishDate({ fullText, url: 'https://x.com/2026/03/16/a/', show: SHOW, now }).date, '2026-03-16');
  });
  test('a url move never marks the cleared old date for recheck', () => {
    const f = gate.recoveredDateFields({ publishDate: '2026-03-14' }, { pageDate: '2009-04-17', movedUrl: true, show: SHOW, now });
    assert.deepEqual(f, { pageDateCandidate: '2009-04-17', pageDateCandidateSource: 'html-page' });
  });
  test('the stored-text pass reads the dateline again from the file it writes', () => {
    const src = fs.readFileSync(path.join(ROOT, 'scripts/backfill-review-dates.js'), 'utf8');
    const loop = src.slice(src.indexOf('for (const p of printed)'), src.indexOf("Dated from the stored text's own dateline"));
    assert.match(loop, /readFileSync\(p\.filePath[\s\S]*storedTextDateline\(data,[\s\S]*data\.publishDate = t\.date/);
  });
});
