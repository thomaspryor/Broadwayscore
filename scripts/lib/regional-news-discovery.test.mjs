// Free Google News search for regional shows (BRO-10446). Headlines are real feed items from 2026-12-31.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const N = require('./regional-news-discovery.js');
const LIB = { id: 'liberation-regional-2026', title: 'Liberation', market: 'regional', status: 'closed', venue: 'Berkeley Rep, Berkeley, CA', openingDate: '2026-10-28', closingDate: '2026-11-29' };
const SYL = { id: 'sylvia-uk-tour', title: 'Sylvia', market: 'regional', status: 'closed', venue: 'Curve, Leicester (UK Tour)', openingDate: '2026-09-29', previewsStartDate: '2026-09-24', closingDate: '2026-11-15' };
const NOW = new Date('2027-01-01T00:00:00Z');
const row = (title, source, date) => ({ title: `${title} - ${source}`, sourceName: source, link: `https://news.google.com/rss/articles/${encodeURIComponent(title)}`, sourceUrl: '', pubDate: new Date(date) });
const feed = (rows) => `<rss><channel>${rows.map((r) => `<item><title>${r.title.replace(/&/g, '&amp;')}</title><link>${r.link}</link><pubDate>${r.pubDate.toUTCString()}</pubDate><source url="https://x.test">${r.sourceName}</source></item>`).join('')}</channel></rss>`;
const run = (show, rows, opts = {}) => N.discoverRegionalNews(show, { now: NOW, feedImpl: async () => feed(rows), decodeImpl: async (l) => `https://site.test/${l.split('/').pop()}`, ...opts });

test('reviews are kept; photos, announcements, other shows and out-of-window items are not', async () => {
  const rows = [
    row('Review: 1970s feminists come to life in Berkeley Rep’s highly entertaining ‘Liberation’', 'Local News Matters', '2026-10-30'),
    row("'Liberation' at Berkeley Rep Is a Consciousness-Raising Masterpiece", 'SFist', '2026-10-29'),
    row('Photos: Katie Lowes and More in LIBERATION West Coast Debut at Berkeley Repertory Theatre', 'BroadwayWorld', '2026-10-27'),
    row('Berkeley Rep announces ‘Liberation’', 'KTVU', '2026-11-20'),
    row('Review: DRACULA at TheatreWorks Silicon Valley', 'BroadwayWorld', '2026-10-30'),
    row('Review: Liberation at Berkeley Rep', 'Old Site', '2025-10-30'),
  ];
  const r = await run(LIB, rows);
  assert.deepEqual(r.items.map((i) => i.publishDate), ['2026-10-30', '2026-10-29']);
  assert.ok(r.items.every((i) => i.fromNews && i.description === LIB.venue));
});

test("the publication's own name never proves the city", async () => {
  const show = { ...LIB, venue: 'Huntington Theatre, Boston, MA' };
  const rows = [row('Review: ‘Liberation’ raises the roof', 'Boston Globe', '2026-10-30')];
  assert.equal((await run(show, rows)).items.length, 0);
  // ... nor does a masthead or menu on the page; the article's own words do.
  const page = (body) => async () => ({ content: `<header>Boston</header><nav><p>Boston theater</p></nav><article><p>${body}</p></article>` });
  assert.equal((await run(show, rows, { fetchPageImpl: page('A Broadway evening.') })).unproven, 1);
  assert.equal((await run(show, rows, { fetchPageImpl: page('At the Huntington Theatre this week.') })).items.length, 1);
  assert.equal((await run(show, rows, { isLocal: () => true })).items.length, 1);
});

test('the same title twice in one city needs the theater, not the city', async () => {
  const twin = { ...LIB, id: 'twin', venue: 'Aurora Theatre, Berkeley, CA' };
  const rows = [row('Review: ‘Liberation’ in Berkeley', 'A', '2026-10-30'), row('Review: ‘Liberation’ at Berkeley Rep', 'B', '2026-10-30')];
  const r = await run(LIB, rows, { shows: [LIB, twin], isLocal: () => true });
  assert.deepEqual(r.items.map((i) => i.title), ['Review: ‘Liberation’ at Berkeley Rep']);
});

test('a UK tour review from a later town counts; a book about another Sylvia does not', async () => {
  const pages = { ham: '<article><p>The musical is at Birmingham Hippodrome before its tour continues.</p></article>', book: '<article><p>Essential insights from the poet.</p></article>' };
  const rows = [row('Review: Sylvia, Birmingham Hippodrome', 'ham', '2026-10-07'), row('Sylvia Plath on Writing audiobook review', 'book', '2026-12-10')];
  const r = await run(SYL, rows, { decodeImpl: async (l) => `https://x.test/${/Plath/.test(l) ? 'book' : 'ham'}`, fetchPageImpl: async (u) => ({ content: pages[u.split('/').pop()] }) });
  assert.deepEqual(r.items.map((i) => i.title), ['Review: Sylvia, Birmingham Hippodrome']);
});

test('house names: generic words alone prove nothing', () => {
  assert.deepEqual(N.housePhrases('American Conservatory Theater (Toni Rembe Theater), San Francisco, CA').sort(), ['american conservatory', 'american conservatory theater']);
  assert.ok(N.housePhrases('Curve, Leicester (UK Tour)').includes('curve theatre'));
  assert.equal(N.namesPlace('a learning curve', SYL), false);
});

test('a feed that does not load is reported, and a blocked decoder stops early', async () => {
  assert.equal((await run(LIB, [], { feedImpl: async () => null })).ok, false);
  let calls = 0;
  const rows = Array.from({ length: 9 }, (_, i) => row(`Review: ‘Liberation’ at Berkeley Rep ${i}`, 'S', '2026-10-30'));
  await run(LIB, rows, { decodeImpl: async () => { calls++; return null; } });
  assert.equal(calls, 3);
});
