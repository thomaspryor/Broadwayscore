// Free Google News search for regional shows (BRO-10446). Headlines are real feed items from 2026-12-31.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const N = require('./regional-news-discovery.js');
const LIB = { id: 'liberation-regional-2026', title: 'Liberation', market: 'regional', status: 'closed', venue: 'Berkeley Rep, Berkeley, CA', openingDate: '2026-10-28', closingDate: '2026-11-29' };
const SYL = { id: 'sylvia-uk-tour', title: 'Sylvia', market: 'regional', status: 'closed', venue: 'Curve, Leicester (UK Tour)', openingDate: '2026-09-29', previewsStartDate: '2026-09-24', closingDate: '2026-11-15' };
process.on('exit', require('./shows-json-fixture.js').useShowsFixture([LIB, SYL,
  { id: 'vape-regional-2026', title: 'VAPE! The Grease Parody', category: 'regional', market: 'regional', venue: 'The Apollo Theater, Chicago, IL' },
  { id: 'little-shop-regional-2026', title: 'Little Shop of Horrors', category: 'regional', market: 'regional', venue: 'Hope Mill Theatre, Manchester' },
  { id: 'doubtfire-uk-tour', title: 'Mrs. Doubtfire', category: 'regional', market: 'regional', venue: 'Curve, Leicester (UK Tour)' },
  { id: 'sylvia-west-end-2023', title: 'Sylvia', category: 'west-end', market: 'west-end', venue: 'Old Vic' }]));
const NOW = new Date('2027-01-01T00:00:00Z');
const row = (title, source, date) => ({ title: `${title} - ${source}`, sourceName: source, link: `https://news.google.com/rss/articles/${encodeURIComponent(title)}`, sourceUrl: '', pubDate: new Date(date) });
const feed = (rows) => `<rss><channel>${rows.map((r) => `<item><title>${r.title.replace(/&/g, '&amp;')}</title><link>${r.link}</link><pubDate>${r.pubDate.toUTCString()}</pubDate><source url="https://x.test">${r.sourceName}</source></item>`).join('')}</channel></rss>`;
const run = (show, rows, opts = {}, budget) => N.discoverRegionalNews(show, { now: NOW, feedImpl: async () => feed(rows), decodeImpl: async (l) => `https://site.test/${l.split('/').pop()}`, ...opts }, budget);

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

test('news in the opening window, round-ups, home video and other stagings are refused (real items, 2026-12-31)', () => {
  const show = (title, venue, openingDate) => ({ id: 'x', title, market: 'regional', status: 'open', venue, openingDate, closingDate: '2026-12-30' });
  const kept = (s, title, source, date, shows = []) => N.reviewItems([row(title, source, date)], s, NOW, shows).length;
  const vape = show('VAPE! The Grease Parody', 'The Apollo Theater, Chicago, IL', '2026-10-20');
  assert.equal(kept(vape, 'Cast Set For VAPE! THE GREASE PARODY in Chicago', 'BroadwayWorld', '2026-10-21'), 0);
  assert.equal(kept(vape, 'Review: The gleefully absurd ‘Vape! The Grease Parody’', 'The DePaulia', '2026-10-28'), 1);
  const ayli = show('As You Like It', 'Royal Shakespeare Theatre, Stratford-upon-Avon', '2026-10-06');
  assert.equal(kept(ayli, 'Review Round Up: As You like it, Royal Shakespeare Theatre (RSC), 2026', 'Love London Love Culture', '2026-10-11'), 0);
  const shop = show('Little Shop of Horrors', 'Hope Mill Theatre, Manchester', '2026-10-07');
  assert.equal(kept(shop, 'Review: Little Shop of Horrors at Liverpool Playhouse *****', 'Arts City Liverpool', '2026-10-20'), 0);
  assert.equal(kept(shop, 'Review: LITTLE SHOP OF HORRORS, Hope Mill Theatre', 'BroadwayWorld', '2026-10-08'), 1);
  const doubt = show('Mrs. Doubtfire', 'Curve, Leicester (UK Tour)', '2026-10-01');
  assert.equal(kept(doubt, 'Mrs. Doubtfire (4K Review) — A Family Classic Gets A Modern Makeover', 'Filmhounds', '2026-11-03'), 0);
  assert.equal(kept(doubt, 'Review: Mrs. Doubtfire at Theatre Royal Plymouth', 'One Plymouth', '2026-11-03'), 1);
  const london = { id: 'we', title: 'Mrs. Doubtfire', venue: 'Fortune Theatre', market: 'west-end' };
  assert.equal(kept(doubt, 'Mrs. Doubtfire (2025/26 cast) – Fortune Theatre | Review', 'London Theatre 1', '2026-11-03', [doubt, london]), 0);
});

test('one passing mention of the place far down an article about another staging proves nothing', () => {
  const other = `${'The Broadway production opened to cheers. '.repeat(40)} A Berkeley Rep run was announced.`;
  assert.equal(N.proseNamesProduction(other, LIB), false);
  assert.equal(N.proseNamesProduction(`${other} At Berkeley Rep the cast is new.`, LIB), true);
  assert.equal(N.proseNamesProduction('Berkeley Rep opens its season with a winner.', LIB), true);
});

test('a run out of time stops reading headlines and says so, so the show is searched again', async () => {
  const rows = ['A', 'B', 'C'].map((x) => row(`Review: ‘Liberation’ at Berkeley Rep ${x}`, x, '2026-10-30'));
  let calls = 0;
  const r = await run(LIB, rows, {}, { exceeded: () => ++calls > 1 });
  assert.equal(r.items.length, 1);
  assert.equal(r.stopped, true);
  assert.equal((await run(LIB, rows)).stopped, false);
});

test('a UK tour whose title also played London keeps its stops, and not the London house', () => {
  const london = { id: 'sylvia-west-end-2023', title: 'Sylvia', market: 'west-end', venue: 'Old Vic' };
  const kept = (title) => N.reviewItems([row(title, 'One Plymouth', '2026-10-10')], SYL, NOW, [SYL, london]).length;
  for (const t of ['Review: Sylvia at Theatre Royal Plymouth', 'Review: Sylvia, Liverpool Playhouse', 'Sylvia – Hull New Theatre ★★★★ review', 'What’s On | Theatre Review: Sylvia']) assert.equal(kept(t), 1, t);
  assert.equal(kept('Review: Sylvia at the Old Vic'), 0);
});

test('a title other houses stage too: a page that opens at another house is refused, one that names no house is kept (2027-01-01)', async () => {
  const CAROL = { id: 'carol-scr', title: 'A Christmas Carol', market: 'regional', venue: 'South Coast Repertory, Costa Mesa, CA', openingDate: '2026-12-14', closingDate: '2026-12-27' };
  const shows = [CAROL, { id: 'carol-goodman', title: 'A Christmas Carol', market: 'regional', venue: 'Goodman Theatre, Chicago, IL', openingDate: '2026-11-22', closingDate: '2026-12-31' }, LIB];
  assert.equal(N.sharesTitle(CAROL, shows), true);
  assert.equal(N.sharesTitle(LIB, shows), false);
  const other = (title, body, opts = {}) => N.isNotThisStagingsReview(CAROL, { url: 'https://x.test/r', title, snippet: opts.snippet || '' },
    { shows, readPage: async () => body && `<article><p>${body}</p></article>`, ...opts });
  assert.equal(await other('Theater Review | A Christmas Carol', 'Jefferson Mays transports Rubicon Theatre audiences into Victorian London.'), true);
  assert.equal(await other('Review: Hilarious yet warm ‘Christmas Carol Goes Wrong’ at the Ahmanson', 'Mischief is back.'), true);
  assert.equal(await other('A Christmas Carol review', 'The Goodman Theatre has done it again.'), true);
  assert.equal(await other('A Christmas Carol review', 'Scrooge returns to South Coast Repertory in Costa Mesa.'), false);
  assert.equal(await other('A Christmas Carol review', 'Scrooge has rarely been so cold.'), false);
  // the site's own name, a generic phrase, our house's possessive and its unlisted studio are no other theater
  for (const t of ['DC Theater Arts', 'Orange County Theatre']) assert.equal(await other(`A Christmas Carol Review - ${t}`, 'Scrooge is cold.'), false, t);
  assert.equal(await other('A Christmas Carol Review', 'A Christmas Carol Theater Review. This Musical Theatre treat'), false);
  assert.equal(await other('A Christmas Carol Review', 'A veteran of the Rubicon Theatre, he joins South Coast Repertory’s cast.'), false);
  // the critic's byline is no house, a local paper needs no proof, and a page we could not read goes to the ingest
  assert.equal(await other('A Christmas Carol review', 'By Ann Lee, Chief Theatre Critic. Scrooge is cold.'), false);
  assert.equal(await other('A Christmas Carol review', 'At the Goodman Theatre.', { isLocal: () => true }), false);
  assert.equal(await other('A Christmas Carol review', null), false);
  assert.equal(await other('A Christmas Carol review', 'At the Goodman Theatre.', { snippet: 'Playing in Costa Mesa through December 27' }), false);
  // a title we list once: the headline still decides, without opening the page
  const once = (title) => N.isNotThisStagingsReview(LIB, { url: 'https://x.test/r', title, snippet: '' }, { shows, readPage: async () => assert.fail('page read') });
  assert.equal(await once('Liberation (Leeds Playhouse) - ★★★ REVIEW'), true);
  assert.equal(await once("'Liberation' novel review: a family unravels"), true);
  assert.equal(await once('Liberation review: a family unravels'), false);
  // real finds of the catch-up runs that were news or a film
  assert.equal(await once('Video: Watch Highlights From Liberation World Premiere'), true);
  assert.equal(await once('Liberation 4K Ultra HD review: an epic adventure'), true);
  const bww = (path, title) => N.isNotThisStagingsReview(LIB, { url: `https://www.broadwayworld.com/${path}`, title, snippet: '' }, { shows, readPage: async () => null });
  assert.equal(await bww('boston/article/United-Dance-Company-Will-Stage-LIBERATION-20261130', 'United Dance Company Will Stage LIBERATION'), true);
  assert.equal(await bww('chicago/article/Review-LIBERATION-at-Goodman-20261130', 'LIBERATION at the Goodman'), false);
  assert.equal(await bww('scotland/article/EDINBURGH-2025-Review-LIBERATION-20250823', 'LIBERATION'), false);
  assert.equal(await bww('article/BWW-Review-LIBERATION-20261130', 'LIBERATION'), false);
  // a touring show is reviewed in every town
  assert.equal(await N.isNotThisStagingsReview(SYL, { url: 'https://x.test/r', title: 'Sylvia review', snippet: '' }, { shows, readPage: async () => '<article><p>At the Derby Theatre.</p></article>' }), false);
});

// BRO-10532: a date-guard hold that names the show's own theater goes to the model vote.
{
  const require = (await import('node:module')).createRequire(import.meta.url);
  const holds = require('./own-run-holds.js');
  const S = require('./held-out-settlement.js');
  const settler = require('../settle-held-out-reviews.js');
  const show = { id: 'kims-convenience-regional-2025', title: "Kim's Convenience", venue: 'Merrimack Repertory Theatre, Lowell, MA', category: 'regional', openingDate: '2025-09-24', previewsStartDate: '2025-09-24', closingDate: '2025-10-19' };
  const body = `At Merrimack Repertory Theatre the Kims keep their corner shop. ${'The performances are warm and the staging is sharp. '.repeat(40)}`;
  const held = { outletId: 'artsfuse', criticName: 'Robert Israel', url: 'https://artsfuse.org/1/kims/', publishDate: '2025-11-08', fullText: body,
    wrongProduction: true, wrongProductionNote: 'Date guard: review 2025-11-08 is 13d after 2025-10-19 (close+7d) — likely different production' };
  const hold = (d, s = show) => holds.ownRunHold(d, s, 'wrongProduction', 'x/artsfuse--robert-israel.json');

  test('date-guard hold naming the theater is asked about; city alone or another note is not', () => {
    assert.equal(hold(held), 'dateGuard');
    assert.equal(hold({ ...held, fullText: body.replace('Merrimack Repertory Theatre', 'a Lowell stage') }), null);
    assert.equal(hold({ ...held, wrongProductionNote: 'Same URL correctly belongs in another show' }), null);
  });

  test('a page that says it was written in an earlier year stays hidden', () => {
    assert.equal(hold({ ...held, fullText: `This review is from 2019. ${body}` }), null);
  });

  test('a streamed showing or a return run is never put to the vote', () => {
    assert.equal(hold({ ...held, fullText: `Now streaming online. ${body}` }), null);
    assert.equal(hold({ ...held, url: 'https://x.test/review-kims-streaming-online' }), null);
    assert.equal(hold({ ...held, fullText: `It now returns in a bigger space. ${body}` }), null);
    assert.equal(hold({ ...held, fullText: `It returns to Merrimack Repertory Theatre this fall. ${body}` }), null);
    assert.equal(hold({ ...held, fullText: `A star returns to the West End in this stream-of-consciousness play. ${body}` }), 'dateGuard');
  });

  test('a later return or a link live on another run is that run\'s review', () => {
    const later = { ...show, id: 'kims-2026', openingDate: '2025-11-01', previewsStartDate: '2025-11-01', closingDate: '2025-11-30' };
    assert.equal(settler.belongsElsewhere(held, show, [show, later], new Map()), true);
    assert.equal(settler.belongsElsewhere(held, show, [show], new Map()), false);
    const { canonicalArticleKey } = require('./review-normalization.js');
    assert.equal(settler.belongsElsewhere(held, show, [show], new Map([[canonicalArticleKey(held.url), ['kims-tour']]])), true);
  });

  test('short house names, over-long pages and the queue wiring', () => {
    assert.equal(hold({ ...held, fullText: `It returns to the Merrimack. ${body}` }), null);
    assert.equal(hold({ ...held, fullText: `${body}${'x '.repeat(20000)}` }), null);
    const fs = require('node:fs'); const path = require('node:path');
    const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'bro10532-'));
    fs.mkdirSync(path.join(dir, show.id));
    fs.writeFileSync(path.join(dir, show.id, 'a.json'), JSON.stringify(held));
    const collect = (shows) => settler.collectOwnRunRows({ shows, showsById: { [show.id]: show }, showDirs: [show.id], reviewDir: dir }).map((r) => r.file);
    assert.deepEqual(collect([show]), [`${show.id}/a.json`]);
    assert.deepEqual(collect([show, { ...show, id: 'kims-2026', openingDate: '2025-11-01', previewsStartDate: '2025-11-01', closingDate: '2025-11-30' }]), []);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('the prompt gives the run dates, and a unanimous vote clears with the honoured marker', async () => {
    assert.match(S.buildPrompt(show, held, []), /closed 2025-10-19[\s\S]*PAGE TEXT:/);
    const vote = (verdict) => S.settleRecord({ cls: 'M' }, held, { show, filePath: 'x/a.json', explain: holds.explainForVote, voterCount: 2,
      prompt: () => 'PAGE TEXT:', castVote: async () => [{ model: 'a', verdict }, { model: 'b', verdict }] });
    const yes = await vote('review');
    assert.equal(yes.next.wrongProduction, false);
    assert.equal(yes.next.wrongProductionManualClear, true);
    assert.equal((await vote('not_review')).next.wrongProduction, true);
  });
}
