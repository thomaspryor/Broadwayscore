// BRO-9342: Bourne's Cinderella (Sadler's Wells) reviews were ingested live onto the Lyric Hammersmith panto.
// Pure-decision tests run on synthetic shows; the "real files" tests read the 4 incident files from the
// private review-texts corpus and the real shows.json (skipped where those are absent, e.g. CI without data).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { findSameTitleSiblingMismatch, baseTitle } = require('./same-title-sibling-guard.js');

const LYRIC = { id: 'cinderella-lyric', title: 'Cinderella', venue: 'Lyric Hammersmith Theatre', category: 'off-west-end', openingDate: '2026-11-21', closingDate: '2027-01-10' };
const BOURNE = { id: 'bourne-cinderella', title: "Matthew Bourne's Cinderella", venue: "Sadler's Wells", category: 'off-west-end', openingDate: '2026-12-08', closingDate: '2027-01-17' };
const PALLADIUM = { id: 'cinderella-palladium', title: 'Cinderella', venue: 'London Palladium', category: 'west-end', openingDate: '2026-12-17', closingDate: '2027-01-31' };
const OLD = { ...BOURNE, id: 'bourne-2021', openingDate: '2021-12-01', closingDate: '2022-01-10' };
const pad = (s) => (s + ' ').repeat(12);

test('baseTitle strips the possessive creator and subtitle', () => {
  assert.equal(baseTitle("Matthew Bourne's Cinderella"), 'cinderella');
  assert.equal(baseTitle('Cinderella: Buttons Undone!'), 'cinderella');
  assert.equal(baseTitle('The Cinderella'), 'cinderella');
});

test('flags text naming the sibling venue and creator, routes to the sibling', () => {
  const r = findSameTitleSiblingMismatch(pad("Matthew Bourne's Cinderella opens at Sadler's Wells with a dazzling Blitz-era score."), LYRIC, [LYRIC, BOURNE]);
  assert.equal(r.kind, 'sibling');
  assert.equal(r.routeTo, 'bourne-cinderella');
});

test('keeps a review that names its own venue even if it mentions the sibling', () => {
  const t = pad("At the Lyric Hammersmith this panto is a delight; Matthew Bourne's Cinderella at Sadler's Wells is a different beast.");
  assert.equal(findSameTitleSiblingMismatch(t, LYRIC, [LYRIC, BOURNE]), null);
});

test('a passing single mention of the sibling venue deep in the text is not evidence', () => {
  const t = pad('A lively evening of panto with a strong cast and sharp jokes.') + " Unlike Sadler's Wells' offering, this one is silly.";
  assert.equal(findSameTitleSiblingMismatch(t, LYRIC, [LYRIC, BOURNE]), null);
});

test('no same-title sibling, or a sibling whose run is long over: guard stands down', () => {
  const t = pad("Matthew Bourne's Cinderella opens at Sadler's Wells.");
  assert.equal(findSameTitleSiblingMismatch(t, LYRIC, [LYRIC]), null);
  assert.equal(findSameTitleSiblingMismatch(t, LYRIC, [LYRIC, OLD]), null);
});

test('one-word generic title staged elsewhere (regional panto news) is flagged', () => {
  const t = pad('As rehearsals commence for Sheffield Lyceum’s annual pantomime, the full cast has been announced.');
  const r = findSameTitleSiblingMismatch(t, LYRIC, [LYRIC, BOURNE]);
  assert.equal(r.kind, 'elsewhere');
  assert.equal(findSameTitleSiblingMismatch(t.replace('Sheffield', 'London'), LYRIC, [LYRIC, BOURNE]), null);
  assert.equal(findSameTitleSiblingMismatch(t, LYRIC, [LYRIC]), null);
});

test('same-market only: a West End sibling is compared, a Broadway one is not', () => {
  const t = pad("Matthew Bourne's Cinderella opens at Sadler's Wells.");
  assert.equal(findSameTitleSiblingMismatch(t, PALLADIUM, [PALLADIUM, BOURNE]).routeTo, 'bourne-cinderella');
  assert.equal(findSameTitleSiblingMismatch(t, PALLADIUM, [PALLADIUM, { ...BOURNE, category: 'broadway' }]), null);
});

test('kill switch and short text fail open', () => {
  const t = pad("Matthew Bourne's Cinderella opens at Sadler's Wells.");
  assert.equal(findSameTitleSiblingMismatch('Sadler’s Wells', LYRIC, [LYRIC, BOURNE]), null);
  process.env.SAME_TITLE_SIBLING_GUARD_DISABLED = '1';
  try { assert.equal(findSameTitleSiblingMismatch(t, LYRIC, [LYRIC, BOURNE]), null); } finally { delete process.env.SAME_TITLE_SIBLING_GUARD_DISABLED; }
});

test('BRO-9342 review: short venue, own cast, one-off place and prior-run link do not flag real reviews', () => {
  const withCast = { ...LYRIC, cast: [{ name: 'Jane Panto', role: 'Cinderella' }] };
  assert.equal(findSameTitleSiblingMismatch(pad("The Lyric's panto beats Matthew Bourne's Cinderella and Matthew Bourne's dancers."), LYRIC, [LYRIC, BOURNE]), null, 'the Lyric');
  assert.equal(findSameTitleSiblingMismatch(pad("Jane Panto shines; unlike Matthew Bourne's Cinderella, Matthew Bourne's version is silent."), withCast, [withCast, BOURNE]), null, 'own cast');
  assert.equal(findSameTitleSiblingMismatch('This Manchester-born star is a hoot as the Fairy. ' + 'The staging is bright and the jokes land well enough for a family night out. '.repeat(6), LYRIC, [LYRIC, BOURNE]), null, 'one place mention');
  const returned = { ...LYRIC, priorRuns: [{ id: 'bourne-cinderella' }] };
  assert.equal(findSameTitleSiblingMismatch(pad("Matthew Bourne's Cinderella at Sadler's Wells."), returned, [returned, BOURNE]), null, 'declared prior run');
  assert.equal(baseTitle("Disney's Cinderella"), 'cinderella');
  assert.equal(baseTitle("Matthew Bourne's The Red Shoes"), 'red shoes');
  assert.equal(baseTitle("The Old Vic's Cinderella"), 'cinderella');
  const transfer = { ...BOURNE, priorRuns: [{ id: LYRIC.id }] };
  assert.equal(findSameTitleSiblingMismatch(pad("Matthew Bourne's Cinderella at Sadler's Wells."), LYRIC, [LYRIC, transfer]), null, 'sibling declares the return');
});


// 2026-12-27: the Telegraph's French & Saunders review ("at the Palladium", never "London Palladium")
// went live under the Lyric Hammersmith panto and moved its score.
test('a sibling venue named without its city still counts ("the Palladium")', () => {
  const t = pad('On the strength of their turns as the Ugly Sisters at the Palladium, they still have their old charm.');
  const r = findSameTitleSiblingMismatch(t, LYRIC, [LYRIC, PALLADIUM]);
  assert.equal(r && r.routeTo, 'cinderella-palladium');
  // The Palladium show itself is never flagged by its own short name.
  assert.equal(findSameTitleSiblingMismatch(t, PALLADIUM, [LYRIC, PALLADIUM]), null);
  // "London Theatre" minus the city is a common noun, not evidence.
  const generic = { ...PALLADIUM, id: 'generic', venue: 'London Theatre' };
  assert.equal(findSameTitleSiblingMismatch(pad('A lively evening at the theatre for all the family.'), LYRIC, [LYRIC, generic]), null);
});
