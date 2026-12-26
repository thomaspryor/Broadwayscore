// BRO-8477: a season-page row must never mint an ALL-CAPS title (validate-data "looks shouted" fails live).
// Lamb's Players' page lists "LAMB'S FESTIVAL OF CHRISTMAS"; the reader copied it into an add-show plan.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const S = require('./city-season.js');
const { isShoutedTitle } = require('./title-display-case.js');

const theatre = { name: "Lamb's Players Theatre", city: 'Coronado' };
const base = { theatre, pageUrl: 'https://x.org/shows', today: '2026-11-29' };
const llm = (title) => [{ title, start: '2026-11-20', end: '2026-12-27', type: 'play' }];

test('shouted title with a mixed-case spelling elsewhere on the page: the page spelling is used', () => {
  const text = "LAMB'S FESTIVAL OF CHRISTMAS Nov 20 - Dec 27. Tickets for Lamb's Festival of Christmas on sale.";
  const out = S.fromPageRows(llm("LAMB'S FESTIVAL OF CHRISTMAS"), { ...base, pageText: text });
  assert.equal(out.length, 1);
  assert.equal(out[0].title, "Lamb's Festival of Christmas");
});

test('shouted title with no cased spelling anywhere: the row is held, never minted shouted', () => {
  const text = "LAMB'S FESTIVAL OF CHRISTMAS Nov 20 - Dec 27";
  const out = S.fromPageRows(llm("LAMB'S FESTIVAL OF CHRISTMAS"), { ...base, pageText: text });
  assert.deepEqual(out, []);
});

test('no row that fromPageRows returns is shouted', () => {
  const text = "A CHRISTMAS CAROL Nov 20 - Dec 27. Hamlet Nov 20 - Dec 27. SIX Nov 20 - Dec 27";
  for (const t of ['A CHRISTMAS CAROL', 'Hamlet', 'SIX']) {
    for (const r of S.fromPageRows(llm(t), { ...base, pageText: text })) assert.equal(isShoutedTitle(r.title), false, r.title);
  }
});

test('a normally cased title is untouched', () => {
  const out = S.fromPageRows(llm('Hamlet'), { ...base, pageText: 'Hamlet Nov 20 - Dec 27' });
  assert.equal(out[0].title, 'Hamlet');
});

test('lowercase prose mention is not a title spelling: held (reviewer finding)', () => {
  const text = 'THE GREAT GATSBY Nov 20 - Dec 27. the great gatsby soundtrack';
  assert.deepEqual(S.fromPageRows(llm('THE GREAT GATSBY'), { ...base, pageText: text }), []);
});

test("curly apostrophe on the page still recovers the cased title", () => {
  const text = "LAMB'S FESTIVAL OF CHRISTMAS Nov 20 - Dec 27. Lamb\u2019s Festival of Christmas tickets";
  const out = S.fromPageRows(llm("LAMB'S FESTIVAL OF CHRISTMAS"), { ...base, pageText: text });
  assert.equal(out[0].title, 'Lamb\u2019s Festival of Christmas');
});

test('a longer-word match is not a spelling', () => {
  const text = 'ANGELS IN AMERICA Nov 20 - Dec 27. angels in americanas';
  assert.deepEqual(S.fromPageRows(llm('ANGELS IN AMERICA'), { ...base, pageText: text }), []);
});

// BRO-9317: BroadwayWorld's listing rows are capitals ("THE FULL MONTY"); the theatre's own page metadata carries
// the real casing. casedFromMeta reads it; a page whose metadata is capitals too gives nothing.
test('casedFromMeta: the og:title segment with the same words is used', () => {
  const html = '<meta property="og:title" content="The Full Monty | Smash Hit Musical Comedy  | San Jose Stage"/>';
  assert.equal(S.casedFromMeta('THE FULL MONTY', html), 'The Full Monty');
  assert.equal(S.casedFromMeta('TOPDOG/UNDERDOG', '<title>Topdog/Underdog - San Jose Stage</title>'), 'Topdog/Underdog');
});

test('casedFromMeta: capitals-only metadata or a different title gives null', () => {
  assert.equal(S.casedFromMeta('THE FULL MONTY', '<script type="application/ld+json">{"name": "THE FULL MONTY at San Jose Stage Company"}{"name": "THE FULL MONTY"}</script>'), null);
  // a lowercase "name" in page state is not a title, and a "name" outside JSON-LD is not read
  assert.equal(S.casedFromMeta('THE FULL MONTY', '<script type="application/ld+json">{"name": "the full monty"}</script>'), null);
  assert.equal(S.casedFromMeta('THE FULL MONTY', '<script>window.__S={"name": "The Full Monty"}</script>'), null);
  assert.equal(S.casedFromMeta('THE FULL MONTY', '<title>The Full Monty Returns</title>'), null);
  assert.equal(S.casedFromMeta('THE FULL MONTY', ''), null);
});

test('casedFromMeta: apostrophes inside a quoted og:title, JSON-LD name, and a title that itself has a spaced dash', () => {
  assert.equal(S.casedFromMeta("LAMB'S FESTIVAL OF CHRISTMAS", `<meta property="og:title" content="Lamb's Festival of Christmas | Lamb's Players">`), "Lamb's Festival of Christmas");
  // an apostrophe must not cut the capture short into a false match
  assert.equal(S.casedFromMeta('THE FULL MONTY', `<meta property="og:title" content="The Full Monty's Return | X">`), null);
  assert.equal(S.casedFromMeta('THE FULL MONTY', '<script type="application/ld+json">{"name": "The Full Monty"}</script>'), 'The Full Monty');
  assert.equal(S.casedFromMeta('A CHRISTMAS CAROL - A GHOST STORY', '<title>A Christmas Carol - A Ghost Story</title>'), 'A Christmas Carol - A Ghost Story');
});
