// BRO-9224 (reader feedback #1243): Show Score bills long subtitled titles by
// their head ("Shuffle Along"), which the deterministic heading check refused.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { subtitleHeadMatch } = require('./show-score-search.js');

const SHUFFLE = { id: 'shuffle-along-or-the-making-of-the-musical-sensation-of-1921-and-all-that-followed-2016', title: 'Shuffle Along, Or The Making of the Musical Sensation of 1921 and All That Followed', category: 'broadway' };

test('Shuffle Along page is accepted by its title head', () => {
  assert.equal(subtitleHeadMatch('Shuffle Along', SHUFFLE, [SHUFFLE]), 'Shuffle Along');
  assert.equal(subtitleHeadMatch('Shuffle Along (Broadway)', SHUFFLE, [SHUFFLE]), 'Shuffle Along');
});

test('a page naming something else, or the full title, is not a head match', () => {
  assert.equal(subtitleHeadMatch('Shuffle Along Again', SHUFFLE, [SHUFFLE]), null);
  assert.equal(subtitleHeadMatch(null, SHUFFLE, [SHUFFLE]), null);
  const plain = { id: 'hamilton-2015', title: 'Hamilton' };
  assert.equal(subtitleHeadMatch('Hamilton', plain, [plain]), null, 'no subtitle: left to the normal checks');
});

test('one-word heads and heads that are another show\'s title are refused', () => {
  const kate = { id: 'kate', title: "Kate, Allie and the '86 Mets" };
  assert.equal(subtitleHeadMatch('Kate', kate, [kate]), null);
  const arena = { id: 'les-mis-arena', title: 'Les Misérables: The Arena Concert Spectacular' };
  const lesMis = { id: 'les-miserables-2014', title: 'Les Misérables' };
  assert.equal(subtitleHeadMatch('Les Miserables', arena, [arena, lesMis]), null);
  assert.equal(subtitleHeadMatch('Les Miserables', arena, [arena]), 'Les Misérables');
});

test('scraper discovery falls back to subtitleHeadMatch after the heading check', () => {
  const src = fs.readFileSync(new URL('../scrape-show-score-audience.js', import.meta.url), 'utf8');
  assert.match(src, /subtitleHeadMatch\(extractJsonLdName\(html\), show, showsData\.shows\)/);
  assert.match(src, /checkShowScorePage\(html, show, \{ jsonLdName, url, allShows: showsData\.shows \}\)/);
});

test('without a shows list the clash guard cannot run, so nothing is accepted', () => {
  assert.equal(subtitleHeadMatch('Shuffle Along', SHUFFLE, null), null);
});

test('checkShowScorePage (scrape step) accepts the head match too', async () => {
  const { checkShowScorePage } = require('./show-score-page-check.js');
  const html = '<html><head><title>Show Score | Shuffle Along NYC Reviews</title></head><body><h1>Shuffle Along</h1></body></html>';
  const refuse = async () => ({ valid: false, reason: 'no match' });
  const ok = await checkShowScorePage(html, { ...SHUFFLE, openingDate: '2016-04-28' }, { jsonLdName: 'Shuffle Along', allShows: [SHUFFLE], validate: refuse });
  assert.equal(ok.valid, true, ok.reason);
  const no = await checkShowScorePage(html, { ...SHUFFLE, openingDate: '2016-04-28' }, { jsonLdName: 'Shuffle Along', validate: refuse });
  assert.equal(no.valid, false);
});
