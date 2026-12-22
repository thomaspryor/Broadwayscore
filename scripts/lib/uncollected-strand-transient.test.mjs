// BRO-9180: the "Live show has ZERO critic reviews on site" page fired on states that clear by
// themselves within hours. Each fixture below is the file shape, cut to the fields assessShow
// reads, of a real case replayed from review-text history at its fire time.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { assessShow, isAwaitingFirstFetch } = createRequire(import.meta.url)('./uncollected-strand.js');

const files = (...rs) => rs.map((review, i) => ({ file: `f${i}.json`, review }));
const H = 3600000;

// BRO-7711, theater-of-the-mind-regional-2026, fired 2026-11-17T20:09Z.
const theater = { id: 'theater-of-the-mind-regional-2026', status: 'open', openingDate: '2026-11-15', previewsStartDate: '2026-11-01', market: 'regional', category: 'regional' };
const fresh = (url, firstSeenAt) => ({ url, fullText: '', contentTier: 'stub', incompleteReason: 'not_attempted', firstSeenAt });
const theaterFiles = () => files(
  fresh('https://www.chicagotribune.com/2026/11/17/chicago-theater-report-david-byrne/', '2026-11-17T19:37:40Z'),
  fresh('https://thefourthwalsh.com/2026/11/theater-of-the-mind-goodman-theatre/', '2026-11-17T19:43:44Z'),
);

test('URLs discovered 30 minutes ago and not yet fetched are not a blackout (collector has not run)', () => {
  const r = assessShow(theater, theaterFiles(), { nowMs: Date.parse('2026-11-17T20:09:00Z') });
  assert.equal(r.discovered, 2);
  assert.equal(r.pendingCollection, 2);
  assert.equal(r.totalBlackout, false);
});

test('the same files still unfetched after maxAgeHours DO page (a real blackout is only delayed)', () => {
  const r = assessShow(theater, theaterFiles(), { nowMs: Date.parse('2026-11-17T19:43:44Z') + 12 * H + 60000 });
  assert.equal(r.pendingCollection, 0);
  assert.equal(r.stranded.length, 2);
  assert.equal(r.totalBlackout, true);
});

test('an undated never-fetched file never counts as pending (missing timestamp buys no grace)', () => {
  const r = assessShow(theater, files(fresh('https://a.test/1', undefined), fresh('https://a.test/2', undefined)), { nowMs: Date.parse('2026-11-17T20:09:00Z') });
  assert.equal(r.pendingCollection, 0);
  assert.equal(r.totalBlackout, true);
});

test('a fetch that already failed is not pending: a young failed fetch still pages', () => {
  const failed = (url) => ({ url, fullText: '', incompleteReason: 'scraper_timeout', fetchAttempts: [{ at: '2026-11-17T19:50:00Z' }], firstSeenAt: '2026-11-17T19:40:00Z' });
  const r = assessShow(theater, files(failed('https://a.test/1'), failed('https://a.test/2')), { nowMs: Date.parse('2026-11-17T20:09:00Z') });
  assert.equal(r.pendingCollection, 0);
  assert.equal(r.totalBlackout, true);
});

test('a freshly seeded file with no incompleteReason is awaiting its first fetch (Downstate nytg, 3h)', () => {
  assert.equal(isAwaitingFirstFetch({ url: 'https://nytg.test/x', fullText: '' }), true);
  assert.equal(isAwaitingFirstFetch({ url: 'https://x.test', fullText: '', wrongProduction: true }), false);
  assert.equal(isAwaitingFirstFetch({ url: 'https://x.test', fullText: '', incompleteReason: 'scraper_garbage' }), false);
  assert.equal(isAwaitingFirstFetch({ url: 'https://x.test', fullText: 'text' }), false);
});

// BRO-7624, the-fantasticks-2026, fired 2026-11-17T04:45Z (opened 11-16, first preview 10-22).
const fantasticks = { id: 'the-fantasticks-2026', status: 'open', openingDate: '2026-11-16', previewsStartDate: '2026-10-22', market: 'off-broadway', category: 'off-broadway' };
const interview = 'https://www.theatrely.com/post/nathan-levy-and-maxim-chlumecky-have-been-waiting-to-do-broadway-together';
const pre = (firstSeenAt) => ({ url: interview, publishDate: '2026-10-16', fullText: '', incompleteReason: 'wrong_content', wrongProduction: true, wrongProductionReason: 'anticipatory_pre_opening_post', firstSeenAt });
const blog = { url: 'https://gotham-playgoer.blogspot.com/2026/11/the-fantasticks.html', publishDate: '2026-11-11', fullText: '', incompleteReason: 'scraper_garbage', firstSeenAt: '2026-11-12T18:51:00Z' };

test('a date-gate flagged post dated before the first preview, filed twice, is not a review of this run', () => {
  const r = assessShow(fantasticks, files(pre('2026-10-22T16:33:43Z'), pre('2026-11-02T20:40:09Z'), blog), { nowMs: Date.parse('2026-11-17T04:45:00Z') });
  assert.equal(r.discovered, 1);
  assert.equal(r.totalBlackout, false);
});

test('the same post dated inside the preview window still counts (no performance-date gap)', () => {
  const inWindow = (u) => ({ ...pre('2026-11-02T20:40:09Z'), url: u, publishDate: '2026-11-10' });
  const r = assessShow(fantasticks, files(inWindow('https://a.test/1'), inWindow('https://a.test/2')), { nowMs: Date.parse('2026-11-17T04:45:00Z') });
  assert.equal(r.discovered, 2);
  assert.equal(r.totalBlackout, true);
});

test('without previewsStartDate the old 90-day gap still applies (a 31-day-old post counts)', () => {
  const noPrev = { ...fantasticks, previewsStartDate: undefined };
  const two = files(pre('2026-10-22T16:33:43Z'), { ...pre('2026-11-02T20:40:09Z'), url: 'https://a.test/2' });
  const r = assessShow(noPrev, two, { nowMs: Date.parse('2026-11-17T04:45:00Z') });
  assert.equal(r.discovered, 2);
  assert.equal(r.totalBlackout, true);
});

test('two files for one URL count once toward the 2-URL blackout threshold', () => {
  const llm = (f) => ({ url: 'https://x.test/same/', fullText: '', wrongProduction: true, wrongProductionNote: 'Collector LLM: wrong production', firstSeenAt: '2026-11-01T00:00:00Z', file: f });
  const r = assessShow(fantasticks, files(llm('a'), { ...llm('b'), url: 'https://X.test/same' }), { nowMs: Date.parse('2026-11-17T04:45:00Z') });
  assert.equal(r.discovered, 1);
  assert.equal(r.totalBlackout, false);
});

test('a fresh stub cannot extend the grace once an older counted URL has waited maxAgeHours', () => {
  const old = { url: 'https://a.test/old', fullText: '', incompleteReason: 'scraper_timeout', fetchAttempts: [{}], firstSeenAt: '2026-11-17T06:00:00Z' };
  const r = assessShow(theater, files(old, fresh('https://a.test/new', '2026-11-17T19:50:00Z')), { nowMs: Date.parse('2026-11-17T20:09:00Z') });
  assert.equal(r.pendingCollection, 1);
  assert.equal(r.totalBlackout, true);
});

test('stubs the collector skips by design are never pending (duplicate, sibling-fetched, future-dated)', () => {
  const nowMs = Date.parse('2026-11-17T20:09:00Z');
  const fetched = { url: 'https://a.test/x', fullText: 'short', textFetchedAt: '2026-11-17T19:00:00Z', firstSeenAt: '2026-11-17T19:00:00Z' };
  const reseed = fresh('https://a.test/x', '2026-11-17T19:55:00Z');
  const dup = { ...fresh('https://a.test/y', '2026-11-17T19:55:00Z'), duplicateOf: 'f9.json' };
  const future = fresh('https://a.test/z', '2026-11-18T20:00:00Z');
  const other = { url: 'https://a.test/w', fullText: '', incompleteReason: 'paywalled', fetchAttempts: [{}], firstSeenAt: '2026-11-17T19:00:00Z' };
  for (const stub of [reseed, dup, future]) {
    const r = assessShow(theater, files(fetched, other, stub), { nowMs });
    assert.equal(r.pendingCollection, 0, stub.url);
    assert.equal(r.totalBlackout, true, stub.url);
  }
});

test('previews collapsed onto the opening are not trusted: the 90-day gap applies (Mother Russia shape)', () => {
  const collapsed = { id: 'mr', status: 'open', previewsStartDate: '2026-03-03', openingDate: '2026-03-03', category: 'off-broadway' };
  const real = (u) => ({ url: u, publishDate: '2026-02-23', fullText: '', wrongProduction: true, wrongProductionReason: 'anticipatory_pre_opening_post', firstSeenAt: '2026-02-24T00:00:00Z' });
  const r = assessShow(collapsed, files(real('https://a.test/1'), real('https://a.test/2')), { nowMs: Date.parse('2026-03-10T00:00:00Z') });
  assert.equal(r.discovered, 2);
  assert.equal(r.totalBlackout, true);
});
