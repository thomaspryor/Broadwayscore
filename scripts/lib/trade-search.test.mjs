// BRO-5284: free trade-press discovery. Hermetic: the five routes are stubbed with
// payloads shaped like the live responses (checked 2026-12-08), so the test needs no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ts = require('./trade-search.js');
const { gatherFreeTradeSearch } = require('../update-commercial-data.js');

const SENT = 'Tootsie was capitalized at $20 million and requires weekly gross sales of $858,000 to pay operating expenses, according to a pre-production estimate.';
const wp = (link) => [{ link, date: '2019-11-11T00:00:00', content: { rendered: `<p>Intro text here for the article.</p><p>${SENT}</p>` } }];

function stubGet(calls) {
  return async (url, opts = {}) => {
    calls.push({ url, opts });
    if (url.includes('deadline.com/wp-json')) return wp('https://deadline.com/2019/tootsie-1');
    if (url.includes('variety.com/wp-json')) return wp('https://variety.com/2019/tootsie-2');
    if (url.includes('broadwayjournal.com/api/v1/archive')) return { posts: [{ slug: 'tootsie-to-close', canonical_url: 'https://www.broadwayjournal.com/p/tootsie-to-close', post_date: '2019-11-11' }] };
    if (url.includes('broadwayjournal.com/api/v1/posts/')) return { body_html: `<p>${SENT}</p>` };
    if (url.includes('ghost/api/content/posts')) return { posts: [{ url: 'https://broadway-news.ghost.io/tootsie/', published_at: '2019-11-11', plaintext: SENT }] };
    if (url.includes('artsbeat.blogs.nytimes.com/tag/')) return '<a href="https://archive.nytimes.com/artsbeat.blogs.nytimes.com/2019/11/11/tootsie-closing/">x</a>';
    if (url.includes('artsbeat.blogs.nytimes.com/2019')) return `<html><body><p>${SENT}</p></body></html>`;
    throw new Error(`unexpected url ${url}`);
  };
}

test('all five free routes are queried, unauthenticated, and return url + sentence pairs', async () => {
  process.env.BROADWAY_NEWS_GHOST_KEY = 'test-key';
  const calls = [];
  const { hits, errors } = await ts.searchTrade('Tootsie', { get: stubGet(calls) });
  delete process.env.BROADWAY_NEWS_GHOST_KEY;
  assert.deepEqual(errors, []);
  assert.deepEqual([...new Set(hits.map((h) => h.source))].sort(), ['Broadway Journal', 'Broadway News', 'Deadline', 'NYT ArtsBeat', 'Variety']);
  for (const h of hits) {
    assert.match(h.url, /^https:\/\//);
    assert.match(h.sentence, /Tootsie/);
    assert.match(h.sentence, /capitalized|operating expenses/i);
  }
  for (const c of calls) assert.equal(c.opts.headers, undefined, 'no auth headers on any call'); // only the Ghost route carries a key, in its query string
});

test('Broadway News is skipped (not guessed) when no key is configured', async () => {
  delete process.env.BROADWAY_NEWS_GHOST_KEY;
  const calls = [];
  const { hits } = await ts.searchTrade('Tootsie', { get: stubGet(calls) });
  assert.ok(!calls.some((c) => c.url.includes('ghost')));
  assert.ok(!hits.some((h) => h.source === 'Broadway News'));
});

test('a failing route is reported and does not hide the others', async () => {
  const get = async (url, o) => { if (url.includes('variety.com')) throw new Error('HTTP 500'); return stubGet([])(url, o); };
  const { hits, errors } = await ts.searchTrade('Tootsie', { get });
  assert.deepEqual(errors.map((e) => e.source), ['Variety']);
  assert.ok(hits.some((h) => h.source === 'Deadline'));
});

test('extractSentences keeps money sentences near the title and drops unrelated ones', () => {
  const text = 'Tootsie opens tonight. It was capitalized at $20 million. Lange returned to American Horror Story. The investors lost money on Godspell. Tootsie closed with a loss of $15 million.';
  const out = ts.extractSentences(text, 'Tootsie');
  assert.ok(out.some((s) => /capitalized at \$20 million/.test(s)), 'sentence after a title mention counts');
  assert.ok(out.some((s) => /loss of \$15 million/.test(s)));
  assert.ok(!out.some((s) => /Godspell|American Horror/.test(s)), 'unrelated money/title sentences are dropped');
});

test('zero paid search calls when the free routes already answered; paid runs only for the unanswered show', async () => {
  const paid = [];
  const search = async (title) => ({ hits: title === 'Tootsie' ? [{ source: 'Deadline', url: 'https://d/1', sentence: SENT }] : [], errors: [] });
  const only = await ts.discoverFreeFirst([{ title: 'Tootsie' }], { search, paidSearch: async (s) => { paid.push(s); return []; }, delayMs: 0 });
  assert.equal(only.paidCalls, 0);
  assert.deepEqual(paid, []);
  const both = await ts.discoverFreeFirst([{ title: 'Tootsie' }, { title: 'Obscure Show' }], { search, paidSearch: async (s) => { paid.push(s.title); return []; }, delayMs: 0 });
  assert.equal(both.paidCalls, 1);
  assert.deepEqual(paid, ['Obscure Show']);
});

test('update-commercial-data feeds free hits ahead of paid calls: text is prefilled, shows already recouped are skipped', async () => {
  const searched = [];
  const search = async (title) => { searched.push(title); return { hits: [{ source: 'Deadline', url: 'https://d/1', sentence: SENT }], errors: [] }; };
  const shows = [{ id: 'tootsie', title: 'Tootsie', status: 'open' }, { id: 'hit', title: 'Big Hit', status: 'open' }, { id: 'old', title: 'Old', status: 'closed' }];
  const commercial = { shows: { hit: { recouped: true } } };
  const r = await gatherFreeTradeSearch(shows, commercial, { search });
  assert.deepEqual(searched, ['Tootsie']);
  assert.equal(r.paidCalls, 0);
  assert.equal(r.articles.length, 1);
  assert.equal(r.articles[0].text, SENT, 'prefilled text means the paid article scrape is skipped');
});

test('title match respects word boundaries and case (Rent is not "current")', () => {
  const txt = 'The current investors lost money. Investors in Rent were repaid in full. The show closed in 2008. Parent companies lost the most.';
  const s = ts.extractSentences(txt, 'Rent');
  assert.ok(s.every((x) => /Rent/.test(x)), JSON.stringify(s));
  assert.ok(!s.some((x) => /current|Parent/.test(x)));
});
