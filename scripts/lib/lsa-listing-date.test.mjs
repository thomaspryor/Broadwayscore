// BRO-9575: LSA review dates come from LSA's own listing, not the opening-night fallback.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { lsaStoryId, parseLsaListing, lsaListingDate } = require('./lsa-listing-date.js');
const html = fs.readFileSync(fileURLToPath(new URL('./__fixtures__/lsa-listing-snippet.html', import.meta.url)), 'utf8');

test('parses id and date for every entry', () => {
  const m = parseLsaListing(html);
  assert.equal(m.size, 3);
  assert.equal(m.get('TI4ATU'), '2026-07-10');
  assert.equal(m.get('CJ0R4I'), '2026-07-09');
  assert.equal(m.get('8LP3R9'), '2026-07-07');
});

test('story id from url, including a leading dash', () => {
  assert.equal(lsaStoryId('http://www.lightingandsoundamerica.com/news/story.asp?ID=-IMGC5P'), '-IMGC5P');
  assert.equal(lsaStoryId('https://example.com/news/story.asp?ID=X'), null);
});

test('walks pages until the story is found, and gives up on an empty page', async () => {
  const pages = { 1: '<html></html>x', 2: html };
  const seen = [];
  const fetchHtml = async (u) => { const pg = Number((/pg=(\d+)/.exec(u) || [0, 1])[1]); seen.push(pg); return pg === 1 ? '(1/2/2026)<a href="story.asp?ID=AAAAAA"><b>Theatre in Review: x</b></a>' : pages[pg] || ''; };
  assert.equal(await lsaListingDate('http://www.lightingandsoundamerica.com/news/story.asp?ID=CJ0R4I', { fetchHtml }), '2026-07-09');
  assert.deepEqual(seen, [1, 2]);
  assert.equal(await lsaListingDate('http://www.lightingandsoundamerica.com/news/story.asp?ID=NOPE', { fetchHtml }), null);
});

// Wiring guard (BRO-9575): the ingest script must consult the LSA listing before the opening-night guess.
import { readFileSync as _rf } from 'node:fs';
import { test as _t } from 'node:test';
import _assert from 'node:assert/strict';
_t('ingest-review-from-url wires the LSA listing date ahead of the venue fallback', () => {
  const src = _rf(new URL('../ingest-review-from-url.js', import.meta.url), 'utf8');
  _assert.match(src, /require\('\.\/lib\/lsa-listing-date'\)\.lsaListingDate/);
  _assert.match(src, /resolvedDate\.from === 'venue' && !lsaListingDate/);
});

// BRO-9575 class guard: LSA's census source must read its own listing (it was 'unreadable', so the census listed
// nothing and 15 of the 108 benchmark misses were LSA reviews).
import { createRequire as _cr } from 'node:module';
const _require = _cr(import.meta.url);
_t('LSA listing entries carry id, url, headline and date', () => {
  const { parseLsaListingEntries } = _require('./lsa-listing-date.js');
  const e = parseLsaListingEntries(html);
  _assert.equal(e.length, 3);
  _assert.equal(e[1].headline, 'Theatre in Review: Othello (Classical Theatre of Harlem/Richard Rodgers Amphitheater)');
  _assert.equal(e[1].url, 'http://www.lightingandsoundamerica.com/news/story.asp?ID=CJ0R4I');
  _assert.equal(e[1].date, '2026-07-09');
});
_t('outlet census reads LSA through its listing, not as unreadable', () => {
  const { sourceFor } = _require('./outlet-census-sources.js');
  const src = sourceFor ? sourceFor('lighting-and-sound-america') : _require('./outlet-census-sources.js').SOURCES['lighting-and-sound-america'];
  _assert.equal(src.kind, 'lsa-listing');
  const census = _rf(new URL('../outlet-census.js', import.meta.url), 'utf8');
  _assert.match(census, /src\.kind === 'lsa-listing'\) return enumerateLsaListing/);
});

// Review findings (BRO-9575 ship-check): the walk must mark failures and truncation incomplete, never complete.
const _lsa = _require('./lsa-listing-date.js');
const _census = _require('./outlet-census.js');
const _page = (id, d, title = 'x') => `<p>(${d})</p><a href="story.asp?ID=${id}"><b>Theatre in Review: ${title}</b></a>`;
_t('walkLsaListing: a block page, a failed page and the page cap are incomplete; normal end is complete', async () => {
  const run = (fetchHtml, opts) => _lsa.walkLsaListing(fetchHtml, { since: '2026-05-01', ...opts });
  const incomplete = (r) => _census.isIncompleteEnumeration(r.notes);
  // 200 block page on page 1
  _assert.ok(incomplete(await run(async () => ({ status: 200, body: '<html>captcha</html>' }))));
  // HTTP failure mid-walk
  _assert.ok(incomplete(await run(async (u) => (/pg=2/.test(u) ? { status: 503, body: '' } : { status: 200, body: _page('AAAA11', '7/1/2026') }))));
  // an undated (brand new) entry is kept as undated, not dropped, and does not make the walk incomplete
  const und = await run(async () => ({ status: 200, body: '<a href="story.asp?ID=BBBB22"><b>Theatre in Review: y</b></a>' }));
  _assert.equal(und.items.length, 1);
  _assert.equal(und.items[0].publishDate, '');
  _assert.ok(!incomplete(und));
  // page cap hit while still inside the window
  const endless = async (u) => { const pg = Number((/pg=(\d+)/.exec(u) || [0, 1])[1]); return { status: 200, body: _page(`C${pg}`, '7/1/2026') }; };
  _assert.ok(incomplete(await run(endless, { maxPages: 3 })));
  // normal: newest first, stops at the first page older than since, no notes
  const pages = { 1: _page('D1', '7/1/2026'), 2: _page('D2', '4/1/2026') };
  const ok = await run(async (u) => ({ status: 200, body: pages[Number((/pg=(\d+)/.exec(u) || [0, 1])[1])] || '' }));
  _assert.deepEqual(ok.notes, []);
  _assert.deepEqual(ok.items.map((i) => i.url.slice(-4)), ['ID=D1'.slice(-4)]);
});
_t('walkLsaListing: a repeated page past the end terminates, and until is honoured', async () => {
  const same = async () => ({ status: 200, body: _page('E1', '7/1/2026') });
  const r = await _lsa.walkLsaListing(same, { since: '2026-05-01', maxPages: 50 });
  _assert.equal(r.items.length, 1);
  _assert.deepEqual(r.notes, []);
  const u = await _lsa.walkLsaListing(same, { since: '2026-05-01', until: '2026-06-01' });
  _assert.equal(u.items.length, 0);
});
_t('headlines tolerate nested tags and entities', () => {
  const h = '<a href="story.asp?ID=F1"><b>Theatre in Review: <I>Caf&eacute; Hamlet</I> &amp; Co.&#8217;s Night (A&nbsp;Venue)</b></a>';
  const [e] = _lsa.parseLsaListingEntries(`(7/1/2026)${h}`);
  _assert.equal(e.headline, 'Theatre in Review: Café Hamlet & Co.’s Night (A Venue)');
});
_t('a malformed numeric entity does not crash the headline decoder (BRO-5261 range guard)', () => {
  const h = '<a href="story.asp?ID=G1"><b>Theatre in Review: Odd &#99999999; &#x110000; &#0; Title (A Venue)</b></a>';
  const [e] = _lsa.parseLsaListingEntries(`(7/1/2026)${h}`);
  _assert.equal(e.headline, 'Theatre in Review: Odd &#99999999; &#x110000; &#0; Title (A Venue)');
});
