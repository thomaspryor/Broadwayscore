// BRO-9525: the Mail+ e-edition reader. Synthetic pages shaped like the measured markup
// (no review text from the paper); drives the real modules (CLAUDE.md §15).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const mp = require('../../scripts/lib/mailplus-edition.js');
const { extractDailyMailBody, dailyMailVerdictValues, extractArticleText } = require('../../scripts/lib/article-extractor.js');
const { isolateMultiShowSection } = require('../../scripts/lib/multi-show-section-extract.js');
const { articleSections, outletForArticle } = require('../../scripts/discover-mailplus-reviews.js');
const { titlesMatch } = require('../../scripts/lib/title-normalization.js');

const index = `<main>
<article><time datetime="Friday 4 December, 2026"></time><div class="article-preview-small" data-article-id="900001" data-headline="Theatre" data-kicker="Theatre"><a class="content" href="/edition/showbiz/theatre/900001/theatre"><h3>Theatre</h3><div class="standfirst">THE big show opens.</div></a></div></article>
<article><time datetime="Sunday 6 December, 2026"></time><div class="article-preview-small" data-article-id="900002" data-headline="A punning headline" data-kicker="Theatre"><a class="content" href="/edition/showbiz/theatre/900002/a-punning-headline"><div class="standfirst">Kiln Theatre, London</div></a></div></article>
<article><time datetime="Sunday 13 December, 2026"></time><div class="article-preview-small" data-article-id="900003" data-headline="Festive Panto" data-kicker="Theatre"><a class="content" href="/edition/showbiz/theatre/900003/festive"><div class="standfirst">Snow White at York Theatre Royal (★★★★☆) is a hoot</div></a></div></article>
<article><a class="content" href="/edition/showbiz/theatre/900003/festive">dup</a></article>
</main>`;

const page = ({ id, auth, author, pub, paras, headingTag = 'p' }) => `<html>
<div class="kiosk-authenticator" data-user-is-authorised="${auth}" data-is-logged-in="${auth}"></div>
<div class="article-body-copy"><div class="article-body"><div>${paras.map((p, i) => (/★/.test(p) ? `<${headingTag}>${p}</${headingTag}>` : `<p id="p${i}">${p}</p>`)).join('')}<div class="article-fade"></div></div>
<div class="tracking-helper" data-id="${id}" data-headline="x" data-author="${author}" data-byline="by ${author}" data-publication="${pub}" data-pubdate="${pub}"></div></div></div>
<div class="dmg-registration__wrapper"><p>Subscribe to read the full article</p></div></html>`;

const filler = 'A synthetic paragraph that stands in for the critic\u2019s prose in this fixture page. '.repeat(3);
const shows = [
  { id: 'the-jungle-book-west-end-2026', title: 'The Jungle Book', venue: 'National Theatre (Olivier)', market: 'west-end', openingDate: '2026-12-01' },
  { id: 'nine-night-off-west-end-2026', title: 'Nine Night', venue: 'Kiln Theatre', market: 'west-end', openingDate: '2026-11-25' },
  { id: 'king-lear-royal-exchange-regional-2026', title: 'King Lear', venue: 'Royal Exchange Theatre', market: 'regional', city: 'manchester-uk', openingDate: '2026-11-20' },
  { id: 'lear-off-west-end-2026', title: 'Lear', venue: 'The Yard Theatre', market: 'west-end', openingDate: '2026-12-02' },
  { id: 'king-lear-broadway-2026', title: 'King Lear', venue: 'Lyceum Theatre', market: 'broadway', openingDate: '2026-11-20' },
];
const deps = { titlesMatch, outsideWindow: () => false };

test('index: items with id, url, date, standfirst; duplicates dropped', () => {
  const items = mp.parseEditionIndex(index);
  assert.deepEqual(items.map((i) => i.id), ['900001', '900002', '900003']);
  assert.equal(items[0].url, 'https://newspaper.dailymail.com/edition/showbiz/theatre/900001/theatre');
  assert.equal(items[1].date, '2026-12-06');
  assert.ok(mp.isSundayEdition(items[1].date));
  assert.equal(items[2].standfirst.startsWith('Snow White'), true);
});

test('article: logged-out page is flagged, registration prompt never read as body', () => {
  const html = page({ id: '900002', auth: 'false', author: 'Georgina Brown', pub: '2026-12-06', paras: ['Teaser only.'] });
  const a = mp.parseEditionArticle(html);
  assert.equal(a.authorised, false);
  assert.deepEqual(a.paras, ['Teaser only.']);
  assert.equal(a.author, 'Georgina Brown');
  assert.equal(a.printDate, '2026-12-06');
  assert.ok(!extractDailyMailBody(html).includes('Subscribe'));
});

test('headings: both printed forms, stars read, a verdict line is not a heading', () => {
  assert.deepEqual(mp.parseReviewHeading('NINE NIGHT (Kiln Theatre, London) ★★★★☆'), { title: 'NINE NIGHT', venue: 'Kiln Theatre, London', stars: 4 });
  assert.deepEqual(mp.parseReviewHeading('Snow White at York Theatre Royal (★★★☆☆)'), { title: 'Snow White', venue: 'York Theatre Royal', stars: 3 });
  assert.equal(mp.parseReviewHeading('Verdict: Naughty but nice ★★★★☆'), null);
});

test('matching: the house decides between same-title productions; another house is no match', () => {
  const m = (title, venue) => mp.matchSectionToShow({ title, venue, date: '2026-12-04' }, shows, deps);
  assert.equal(m('LEAR', 'Yard Theatre, Hackney').show.id, 'lear-off-west-end-2026');
  assert.equal(m('KING LEAR', 'Royal Exchange, Manchester').show.id, 'king-lear-royal-exchange-regional-2026');
  assert.equal(m('KING LEAR', 'Old Vic'), null); // not the Broadway one either
  assert.equal(m('THE JUNGLE BOOK', 'National Theatre').show.id, 'the-jungle-book-west-end-2026');
});

test('bundle column: each heading becomes a section, extractor keeps heading tags, isolation cuts one show', () => {
  const html = page({ id: '900001', auth: 'true', author: 'Patrick Marmion', pub: '2026-12-04', headingTag: 'h3',
    paras: ['THE JUNGLE BOOK (National Theatre) ★★★★☆', filler, 'NINE NIGHT (Kiln Theatre, London) ★★★☆☆', filler, 'UNLISTED PLAY (Old Vic) ★★☆☆☆', filler] });
  const article = mp.parseEditionArticle(html);
  const item = mp.parseEditionIndex(index)[0];
  const secs = articleSections(article, item, shows, deps);
  assert.deepEqual(secs.map((s) => s.title), ['THE JUNGLE BOOK', 'NINE NIGHT', 'UNLISTED PLAY']);
  const text = extractDailyMailBody(html);
  assert.ok(text.startsWith('THE JUNGLE BOOK (National Theatre) ★★★★☆'));
  assert.deepEqual(dailyMailVerdictValues(html).sort(), [2, 3, 4]);
  assert.ok(extractArticleText(html, item.url).startsWith('THE JUNGLE BOOK'));
  const iso = isolateMultiShowSection(item.url, text, 'Nine Night');
  assert.equal(iso.action, 'isolated');
  assert.ok(iso.text.startsWith('NINE NIGHT') && !iso.text.includes('JUNGLE'));
  assert.equal(isolateMultiShowSection(item.url, text, 'Hamlet').action, 'refuse');
  assert.equal(outletForArticle(article, item), 'daily-mail');
});

test('single review with a punning headline: matched by the show title in the body, venue-checked; Sunday files under mail-on-sunday', () => {
  const html = page({ id: '900002', auth: 'true', author: 'Georgina Brown', pub: '2026-12-06', paras: ['Opening line.', `In Nine Night a family gathers. ${filler}`] });
  const article = mp.parseEditionArticle(html);
  const item = mp.parseEditionIndex(index)[1];
  const secs = articleSections(article, item, shows, deps);
  assert.equal(secs.length, 1);
  assert.equal(secs[0].showId, 'nine-night-off-west-end-2026');
  assert.equal(outletForArticle(article, item), 'mail-on-sunday');
  // Same text, but the standfirst names a different house: no match.
  assert.deepEqual(articleSections(article, { ...item, standfirst: 'Almeida Theatre, London' }, shows, deps), []);
  // A one-review page is left whole by the section gate.
  assert.equal(isolateMultiShowSection(item.url, extractDailyMailBody(html), 'Nine Night').action, 'single-section');
});

test('a column review printed without stars still opens its own section', () => {
  const html = page({ id: '900001', auth: 'true', author: 'Patrick Marmion', pub: '2026-12-04',
    paras: ['THE JUNGLE BOOK (National Theatre) ★★★★☆', filler, 'NINE NIGHT (Kiln Theatre, London)', filler] });
  const text = extractDailyMailBody(html);
  const item = mp.parseEditionIndex(index)[0];
  assert.deepEqual(articleSections(mp.parseEditionArticle(html), item, shows, deps).map((s) => s.title), ['THE JUNGLE BOOK', 'NINE NIGHT']);
  const iso = isolateMultiShowSection(item.url, text, 'The Jungle Book');
  assert.equal(iso.action, 'isolated');
  assert.ok(!iso.text.includes('NINE NIGHT'));
  // Mixed-case prose in brackets is not a heading.
  assert.equal(mp.sectionHeading('She was wonderful (really)'), null);
});

test('both pollers run the reader with =-style flags, a quoted if, and no paid scraper keys', async () => {
  const fs = await import('node:fs');
  for (const f of ['outlet-listing-poller.yml', 'outlet-listing-poller-window.yml']) {
    const y = fs.readFileSync(new URL(`../../.github/workflows/${f}`, import.meta.url), 'utf8');
    const step = y.slice(y.indexOf('- name: Read Mail+ e-edition theatre reviews'));
    const block = step.slice(0, step.indexOf('\n      - name:') > 0 ? step.indexOf('\n      - name:') : undefined);
    assert.match(block, /\n {8}if: \$\{\{ !cancelled\(\)/, `${f}: a bare "if: !" is a YAML tag`);
    assert.match(block, /discover-mailplus-reviews\.js --ingest --lookback-days=\S+ --max-articles=\d+/, `${f}: the script reads --name=value only`);
    assert.doesNotMatch(block, /SCRAPINGBEE|SCRAPINGDOG|BRIGHTDATA/, `${f}: the reader must stay free`);
  }
});

// Layout read from a signed-in Editions account (Dec 17): a single review's h3 is
// "TITLE<br>Venue<br>★★★★☆"; a Friday column is div.gc-row > div.gc-col-12 blocks,
// each an h3 "TITLE ★★★☆☆" (no venue) and its paragraphs. Prose here is synthetic.
test('signed-in layout: br-split single heading and venue-less column headings', () => {
  assert.deepEqual(mp.parseReviewHeading('GOLDEN BOY Almeida Theatre, London ★★★★☆'), { title: 'GOLDEN BOY', venue: 'Almeida Theatre, London', stars: 4 });
  assert.deepEqual(mp.parseReviewHeading('THE JUNGLE BOOK ★★★☆☆'), { title: 'THE JUNGLE BOOK', venue: null, stars: 3 });
  assert.equal(mp.parseReviewHeading('Verdict: Naughty but nice ★★★★☆'), null);
  assert.equal(mp.parseReviewHeading('A lovely night out ★★★★☆'), null);

  const single = `<html><div class="kiosk-authenticator" data-user-is-authorised="true" data-is-logged-in="true"></div>
<div class="article-body"><div><a class="offset-anchor"></a><h3>NINE NIGHT<br>Kiln Theatre, London<br>★★★★☆</h3><p>${filler}</p><div class="newsletter-signup"><p>Sign up</p></div><p>${filler}</p></div>
<div class="tracking-helper" data-id="900002" data-headline="x" data-author="Patrick Marmion" data-byline="by Patrick Marmion" data-publication="2026-12-04" data-pubdate="2026-12-04"></div></div></html>`;
  const item = { ...mp.parseEditionIndex(index)[0], standfirst: '' };
  const secs = articleSections(mp.parseEditionArticle(single), item, shows, deps);
  assert.equal(secs.length, 1);
  const pick = (sec) => { const h = mp.matchSectionToShow({ title: sec.title, venue: sec.venue, date: '2026-12-04' }, shows, deps); return h && h.show ? h.show.id : null; };
  assert.equal(pick(secs[0]), 'nine-night-off-west-end-2026');

  const col = (t, s) => `<div class="gc-row"><div class="gc-col-12"><h3>${t} ${s}</h3><p>${filler}</p><p>${filler}</p></div></div>`;
  const column = `<html><div class="kiosk-authenticator" data-user-is-authorised="true" data-is-logged-in="true"></div>
<div class="article-body"><div>${col('THE JUNGLE BOOK', '★★★☆☆')}${col('NINE NIGHT', '★★★★☆')}${col('UNLISTED PLAY', '★★☆☆☆')}</div>
<div class="tracking-helper" data-id="900001" data-headline="Theatre" data-author="Patrick Marmion" data-byline="by Patrick Marmion" data-publication="2026-12-04" data-pubdate="2026-12-04"></div></div></html>`;
  const csecs = articleSections(mp.parseEditionArticle(column), mp.parseEditionIndex(index)[0], shows, deps);
  assert.deepEqual(csecs.map((s) => s.title), ['THE JUNGLE BOOK', 'NINE NIGHT', 'UNLISTED PLAY']);
  assert.deepEqual(csecs.map(pick), ['the-jungle-book-west-end-2026', 'nine-night-off-west-end-2026', null]);
  const text = extractDailyMailBody(column);
  const iso = isolateMultiShowSection(item.url, text, 'Nine Night');
  assert.equal(iso.action, 'isolated');
  assert.ok(iso.text.startsWith('NINE NIGHT') && !iso.text.includes('JUNGLE') && !iso.text.includes('UNLISTED'));
});

test('fetch check: a Mail+ page naming www.mailplus.co.uk as canonical is the same article only on the same path', async () => {
  const { verifyFetchedUrl } = await import('../../scripts/lib/scraper.js').then((m) => m.default || m);
  const url = 'https://newspaper.dailymail.com/edition/showbiz/theatre/900002/a-punning-headline';
  const html = (canon) => `<html><head><link rel="canonical" href="${canon}"><meta property="og:url" content="${canon}"></head><body></body></html>`;
  assert.equal(verifyFetchedUrl(html('https://www.mailplus.co.uk/edition/showbiz/theatre/900002/a-punning-headline'), url).verified, true);
  assert.equal(verifyFetchedUrl(html('https://www.mailplus.co.uk/edition/showbiz/theatre/900003/another'), url).verified, false);
  assert.equal(verifyFetchedUrl(html('https://www.dailymail.co.uk/edition/showbiz/theatre/900002/a-punning-headline'), url).verified, false);
});

test('same-title productions years apart: a review printed now goes to the one that started near now', () => {
  const pool = [
    { id: 'the-jungle-book-west-end-2026', title: 'The Jungle Book', venue: 'National Theatre (Olivier)', market: 'west-end', previewsStartDate: '2026-11-13', openingDate: '2026-11-30' },
    { id: 'jungle-book-aviva-studios-regional-2024', title: 'Jungle Book', venue: 'Aviva Studios, Manchester', market: 'west-end', status: 'closed', openingDate: '2024-03-29' },
    { id: 'the-jungle-book-octagon-regional-2024', title: 'The Jungle Book', venue: 'Octagon Theatre, Bolton', market: 'west-end', status: 'closed', openingDate: '2024-11-27' },
  ];
  const deps = { titlesMatch, outsideWindow: () => false };
  const hit = mp.matchSectionToShow({ title: 'THE JUNGLE BOOK', venue: null, date: '2026-12-11' }, pool, deps);
  assert.equal(hit.show && hit.show.id, 'the-jungle-book-west-end-2026');
  // An older production still running could be the one reviewed: ambiguous.
  const running = pool.map((s) => (s.id.includes('octagon') ? { ...s, status: 'open' } : s));
  assert.ok(mp.matchSectionToShow({ title: 'THE JUNGLE BOOK', venue: null, date: '2026-12-11' }, running, deps).ambiguous);
  // Two productions both starting near the print date stay ambiguous: never guess.
  const both = [...pool, { id: 'jungle-book-tour-2026', title: 'The Jungle Book', venue: 'Theatre Royal, Bath', market: 'west-end', openingDate: '2026-10-20' }];
  assert.ok(mp.matchSectionToShow({ title: 'THE JUNGLE BOOK', venue: null, date: '2026-12-11' }, both, deps).ambiguous);
});

test('column isolation: a possessive-titled show finds its bare heading ("Matthew Bourne\u2019s Cinderella" under CINDERELLA)', () => {
  const col = (t, s) => `<div class="gc-row"><div class="gc-col-12"><h3>${t} ${s}</h3><p>${filler}</p><p>${filler}</p></div></div>`;
  const column = `<html><div class="kiosk-authenticator" data-user-is-authorised="true" data-is-logged-in="true"></div>
<div class="article-body"><div>${col('CINDERELLA', '★★★★☆')}${col('NINE NIGHT', '★★★☆☆')}</div>
<div class="tracking-helper" data-id="900001" data-headline="Theatre" data-author="Patrick Marmion" data-byline="by Patrick Marmion" data-publication="2026-12-11" data-pubdate="2026-12-11"></div></div></html>`;
  const url = 'https://newspaper.dailymail.com/edition/showbiz/theatre/900001/theatre';
  const iso = isolateMultiShowSection(url, extractDailyMailBody(column), 'Matthew Bourne\u2019s Cinderella');
  assert.equal(iso.action, 'isolated');
  assert.ok(iso.text.startsWith('CINDERELLA') && !iso.text.includes('NINE NIGHT'));
  // Another author's Cinderella is not this show's section, and the bare form is never a prefix.
  const other = column.replace('<h3>CINDERELLA ', '<h3>ANDREW LLOYD WEBBER\u2019S CINDERELLA ');
  assert.equal(isolateMultiShowSection(url, extractDailyMailBody(other), 'Matthew Bourne\u2019s Cinderella').action, 'refuse');
  const prefix = column.replace('<h3>CINDERELLA ', '<h3>CINDERELLA ROCKEFELLA ');
  assert.equal(isolateMultiShowSection(url, extractDailyMailBody(prefix), 'Matthew Bourne\u2019s Cinderella').action, 'refuse');
  const kitchen = column.replace('<h3>CINDERELLA ', '<h3>KITCHEN ');
  assert.equal(isolateMultiShowSection(url, extractDailyMailBody(kitchen), 'Hell\u2019s Kitchen').action, 'refuse');
  // A non-author possessive ("A Doll's House") never shrinks to its last word.
  const house = column.replace('<h3>CINDERELLA ', '<h3>HOUSE ');
  assert.equal(isolateMultiShowSection(url, extractDailyMailBody(house), 'A Doll\u2019s House').action, 'refuse');
  // Other hosts keep the full-title rule.
  const { extractShowSection } = require('../../scripts/lib/multi-show-section-extract.js');
  assert.equal(extractShowSection('Cinderella at X (c) A: one. Nine Night at Y (c) B: two.', 'Matthew Bourne\u2019s Cinderella'), null);
});

test('a Mail+ headline slug is no evidence of a different show (a Theatre Record copy can take the real url)', () => {
  const { slugLooksLikeDifferentShow } = require('../../scripts/lib/review-normalization.js');
  const edition = 'https://newspaper.dailymail.com/edition/showbiz/theatre/482369/long-live-the-king';
  assert.equal(slugLooksLikeDifferentShow(edition, { showTitle: 'Lear' }), false);
  assert.equal(slugLooksLikeDifferentShow(edition.replace('newspaper.dailymail.com', 'www.mailplus.co.uk'), { showTitle: 'Lear' }), false);
  // Other hosts keep the slug guard.
  assert.equal(slugLooksLikeDifferentShow('https://www.dailymail.co.uk/tvshowbiz/article-1/hamlet-review-mighty.html', { showTitle: 'Lear' }), true);
});

test('one Mail+ review per show and outlet: a second printing never swaps the filed url', async (t) => {
  const fs = require('fs'); const path = require('path');
  const { spawnSync } = require('child_process');
  const { filedShowOutlets } = require('../../scripts/discover-mailplus-reviews.js');
  const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');
  const tmp = makeTmpDir(t, 'mailplus-');
  const rt = path.join(tmp, 'rt'); const art = path.join(tmp, 'art');
  fs.mkdirSync(path.join(rt, 'nine-night-off-west-end-2026'), { recursive: true }); fs.mkdirSync(art);
  // Theatre Record copy (no url) does not count as filed; a Mail+ url does.
  fs.writeFileSync(path.join(rt, 'nine-night-off-west-end-2026', 'daily-mail--patrick-marmion.json'), JSON.stringify({ url: null, source: 'theatre-record' }));
  assert.equal(filedShowOutlets(rt).size, 0);
  fs.writeFileSync(path.join(rt, 'nine-night-off-west-end-2026', 'daily-mail--patrick-marmion.json'), JSON.stringify({ url: 'https://newspaper.dailymail.com/edition/showbiz/theatre/900009/earlier-printing' }));
  assert.ok(filedShowOutlets(rt).has('nine-night-off-west-end-2026|daily-mail'));

  const col = (t, s) => `<div class="gc-row"><div class="gc-col-12"><h3>${t} ${s}</h3><p>${filler}</p><p>${filler}</p></div></div>`;
  // A weekday print date inside the lookback: a Sunday edition files under mail-on-sunday,
  // so a wall-clock "today" made this test red every Sunday (UTC) (BRO-9651).
  const now = new Date();
  if (now.getUTCDay() === 0) now.setUTCDate(now.getUTCDate() - 1);
  const printDay = now.toISOString().slice(0, 10);
  assert.equal(mp.isSundayEdition(printDay), false);
  const idx = `<main><article><time datetime="${printDay}"></time><div class="article-preview-small" data-article-id="900001" data-headline="Theatre" data-kicker="Theatre"><a class="content" href="/edition/showbiz/theatre/900001/theatre"><h3>Theatre</h3></a></div></article></main>`;
  fs.writeFileSync(path.join(tmp, 'index.html'), idx);
  fs.writeFileSync(path.join(art, '900001.html'), `<html><div class="kiosk-authenticator" data-user-is-authorised="true" data-is-logged-in="true"></div>
<div class="article-body"><div>${col('NINE NIGHT', '★★★★☆')}${col('UNLISTED PLAY', '★★☆☆☆')}</div>
<div class="tracking-helper" data-id="900001" data-headline="Theatre" data-author="Patrick Marmion" data-byline="by Patrick Marmion" data-publication="${printDay}" data-pubdate="${printDay}"></div></div></html>`);
  const { useShowsFixture } = require('../../scripts/lib/shows-json-fixture.js');
  t.after(useShowsFixture(shows));
  const planOut = path.join(tmp, 'plan.json');
  const r = spawnSync(process.execPath, ['scripts/discover-mailplus-reviews.js', '--dry-run', `--index-html=${path.join(tmp, 'index.html')}`, `--article-html-dir=${art}`, `--plan-out=${planOut}`, '--lookback-days=3'],
    { env: { ...process.env, REVIEW_TEXTS_DIR: rt }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const plan = JSON.parse(fs.readFileSync(planOut, 'utf8'));
  assert.equal(plan['nine-night-off-west-end-2026'], undefined, 'already filed from another printing: not planned again');
});

test('backfill pages back through the archive until the window is covered', async () => {
  const { addOlderIndexPages } = require('../../scripts/discover-mailplus-reviews.js');
  const pageOf = (ids, date) => `<main>${ids.map((id) => `<article><time datetime="${date}"></time><div class="article-preview-small" data-article-id="${id}" data-headline="h${id}" data-kicker="Theatre"><a class="content" href="/edition/showbiz/theatre/${id}/h"></a></div></article>`).join('')}</main>`;
  const pages = { 2: pageOf([3, 4], '2026-06-01'), 3: pageOf([5, 6], '2026-01-10'), 4: pageOf([7], '2025-09-01') };
  const asked = [];
  const fetchPage = async (p) => { asked.push(p); return pages[p] || ''; };
  const first = () => mp.parseEditionIndex(pageOf([1, 2], '2026-12-01'));
  const items = await addOlderIndexPages(first(), '2026-03-01', fetchPage);
  assert.deepEqual(items.map((i) => i.id), ['1', '2', '3', '4', '5', '6']);
  assert.deepEqual(asked, [2, 3], 'stops once the oldest item is before the window');
  asked.length = 0;
  const recent = await addOlderIndexPages(first(), '2026-12-05', fetchPage);
  assert.equal(recent.length, 2); assert.deepEqual(asked, [], 'a normal 4-day run reads page 1 only');
});

test('a long backfill reads the oldest unread articles first; a normal run reads the newest', async (t) => {
  const fs = require('fs'); const path = require('path');
  const { spawnSync } = require('child_process');
  const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');
  const { useShowsFixture } = require('../../scripts/lib/shows-json-fixture.js');
  t.after(useShowsFixture(shows));
  const tmp = makeTmpDir(t, 'mailplus-order-');
  const art = path.join(tmp, 'art'); fs.mkdirSync(art); fs.mkdirSync(path.join(tmp, 'rt'));
  const day = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
  const items = [[900021, day(1)], [900022, day(30)], [900023, day(300)]];
  fs.writeFileSync(path.join(tmp, 'index.html'), `<main>${items.map(([id, d]) => `<article><time datetime="${d}"></time><div class="article-preview-small" data-article-id="${id}" data-headline="h" data-kicker="Theatre"><a class="content" href="/edition/showbiz/theatre/${id}/h"></a></div></article>`).join('')}</main>`);
  for (const [id] of items) fs.writeFileSync(path.join(art, `${id}.html`), `<html><div class="kiosk-authenticator" data-user-is-authorised="false"></div></html>`);
  const run = (days) => spawnSync(process.execPath, ['scripts/discover-mailplus-reviews.js', '--dry-run', `--index-html=${path.join(tmp, 'index.html')}`, `--article-html-dir=${art}`, '--max-articles=1', `--lookback-days=${days}`],
    { env: { ...process.env, REVIEW_TEXTS_DIR: path.join(tmp, 'rt') }, encoding: 'utf8' }).stdout;
  assert.match(run(400), /900023: logged-out page/);
  assert.match(run(400 - 360), /900021: logged-out page/);
});
