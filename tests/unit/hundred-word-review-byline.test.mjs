// The 100 Word Review signs its critic at the end of the text and publishes no author metadata.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { extractBylineFromText, BYLINE_READER_OUTLETS } = require('../../scripts/lib/byline-from-text.js');
const { HEAD_READER_OUTLETS } = require('../../scripts/lib/critic-byline-backfill.js');
const { orderCriticCandidates, storedBylineFor, STORED_TEXT_VERSION } = require('../../scripts/backfill-unknown-critics.js');

const ID = 'the-100-word-review';
const read = (t) => (extractBylineFromText(ID, t) || {}).name || null;

test('reads the closing sign-off before the venue line, a photo credit or the end', () => {
  assert.equal(read('But a game cast does its best. – Adam Z. Horvath At 59E59 Theaters, through Dec. 27, 2026; 59e59.org .'), 'Adam Z. Horvath');
  assert.equal(read('A strong turn as Scrooge. – Justin McCallum At Perelman Performing Arts Center, through Jan. 3, 2027; pacnyc.org.'), 'Justin McCallum');
  assert.equal(read('A strong foundation. – Justin McCallum. (Photo on home page by Valerie Terranova.) Presented by American Sing-Song at Playwrights Horizons, through Jan. 31, 2027; playwrightshorizons.org.'), 'Justin McCallum');
  assert.equal(read('They are difficult to unearth. – Justin McCallum (photo on home page by Matthew Murphy) At Studio Seaview, through April 4, 2027.'), 'Justin McCallum');
  assert.equal(read('The performance is quite good. – Benjamin Waterhouse Presented by En Garde Arts at Theatre Row, through Jan. 3.'), 'Benjamin Waterhouse');
  assert.equal(read('An awkward enterprise. – Adam Z. Horvath'), 'Adam Z. Horvath');
});

test('unsigned pages, dash asides and photo credits name nobody', () => {
  assert.equal(read('The number belongs to Joy Woods, who plays the daughter. At the Shubert Theatre; galileomusical.com.'), null);
  assert.equal(read('A slight play – say, compared to “The Weir” – but still good stuff. At Irish Rep, through Dec. 20, 2026; irishrep.org.'), null);
  assert.equal(read('It dulls the edge – Slam Frank At the Orpheum Theatre, through Nov. 30, 2026.'), null);
  assert.equal(read('It dulls whatever edge it had. At the Orpheum Theatre; slamfrankmusical.com. (Photo on home page by Shawn Salley.)'), null);
});

test('a file stamped no-author by an older reader generation is retried once, not after the current one', () => {
  const now = Date.parse('2026-12-22T00:00:00Z');
  const mk = (textV) => ({ dir: 'x', file: 'f', outletId: ID, url: 'https://www.the100wordreview.com/x', data: { outletId: ID, criticName: 'Unknown', fullText: 'It does its best. – Adam Z. Horvath At 59E59 Theaters, through Dec. 27, 2026.', criticBackfillAttempt: { at: '2026-12-20T20:26:23.355Z', result: 'no-author', textV } } });
  const old = mk(STORED_TEXT_VERSION - 1);
  assert.deepEqual(orderCriticCandidates([old, mk(STORED_TEXT_VERSION)], { now }), [old]);
  assert.deepEqual(storedBylineFor(old), { critic: 'Adam Z. Horvath', method: 'stored-text', outletRule: true });
});

// Class guard: a new outlet reader without a version bump leaves already-stamped files hidden behind the
// 14-day cooldown (43 files at other outlets were, when this was written). Add the outlet here AND bump both numbers.
test('adding an outlet reader requires bumping STORED_TEXT_VERSION', () => {
  const READERS_AT_VERSION = {
    version: 5,
    outlets: [
      'a-youngish-perspective', 'all-that-dazzles-uk', 'artsdesk', 'chicagotheaterandarts', 'firstnightmagazine',
      'islingtontribune', 'loureviews', 'markaspen', 'nytg', 'plays-international', 'sierz-co-uk', 'south-london', 'stage-raw',
      'talkinbroadway', 'the-100-word-review', 'the-morning-star', 'the-show-report', 'theater-scene',
      'theatreandtonic', 'timeout', 'timeout-london',
    ],
  };
  const outlets = [...new Set([...BYLINE_READER_OUTLETS, ...HEAD_READER_OUTLETS])].sort();
  assert.deepEqual({ version: STORED_TEXT_VERSION, outlets }, READERS_AT_VERSION, 'outlet readers changed: bump STORED_TEXT_VERSION in backfill-unknown-critics.js, then update this list');
});
