// BRO-8476: the two deterministic reasons Betrayal and Moon Man Walk (Gloucester Stage) were held on every re-read.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const A = createRequire(import.meta.url)('./bww-review-add.js');

const FILLER = 'The production runs through the end of the month and the cast is strong. '.repeat(8);
const today = '2026-11-29';

test('a reading wrapped in a one-element JSON array is the reading (Betrayal)', () => {
  const text = `Harold Pinter's Betrayal is given a sterling production at Gloucester Stage Company through August 1. ${FILLER}`;
  const reading = [{ title: 'Betrayal', kind: 'professional', type: 'play', theatre: 'Gloucester Stage Company', company: 'Gloucester Stage Company', town: 'Gloucester', state: 'MA', closingDate: null }];
  const r = A.checkReading(reading, { text, today, headline: "Review: Gloucester Stage Company's BETRAYAL is True to Pinter" });
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.facts.theatre, 'Gloucester Stage Company');
});

test('an empty or several-element array is still held, never guessed', () => {
  const text = `Betrayal at Gloucester Stage Company. ${FILLER}`;
  assert.equal(A.checkReading([], { text, today }).ok, false);
  const two = [{ title: 'Betrayal', kind: 'professional', theatre: 'Gloucester Stage Company' }, { title: 'Other', kind: 'professional', theatre: 'Gloucester Stage Company' }];
  assert.equal(A.checkReading(two, { text, today }).ok, false);
  assert.deepEqual(A.unwrapReading({ a: 1 }), { a: 1 });
});

test('a hyphenated theatre the review prints is found (Natti-Willsky Performance Center, Boyd-Quinson Theatre)', () => {
  const text = `With Moon Man Walk presented by Gloucester Stage Company at the Natti-Willsky Performance Center through September 26, it is a regional premiere. ${FILLER}`;
  const r = A.checkReading({ title: 'Moon Man Walk', kind: 'professional', type: 'play', theatre: 'Natti-Willsky Performance Center', company: 'Gloucester Stage Company', town: 'Gloucester', state: 'MA' }, { text, today, headline: "Review: Gloucester Stage's MOON MAN WALK Shows Gravitational Pull of Grief" });
  assert.equal(r.ok, true, r.reason);
  const b = A.checkReading({ title: 'Noises Off', kind: 'professional', theatre: 'Boyd-Quinson Theatre' }, { text: `Noises Off at the Boyd-Quinson Theatre. ${FILLER}`, today, headline: 'Review: NOISES OFF at Barrington Stage Company' });
  assert.equal(b.ok, true, b.reason);
});

test('a hyphenated title is found in the text and the headline (Spider-Man)', () => {
  const r = A.checkReading({ title: 'Spider-Man', kind: 'professional', theatre: 'Lyric Stage' }, { text: `Spider Man at the Lyric Stage. ${FILLER}`, today, headline: 'Review: SPIDER MAN at Lyric Stage' });
  assert.equal(r.ok, true, r.reason);
});

test('a theatre the text really does not print is still refused', () => {
  const text = `A fine night of Betrayal at Gloucester Stage Company. ${FILLER}`;
  const r = A.checkReading({ title: 'Betrayal', kind: 'professional', theatre: 'Natti-Willsky Performance Center' }, { text, today, headline: 'Betrayal' });
  assert.equal(r.ok, false);
  assert.match(r.reason, /theatre ".*" not in the text/);
});

test('a hyphenated theatre of short pieces is not vacuously "printed" (Gemini ship-check finding)', () => {
  assert.equal(A.printedIn(' a fine night at some other house ', 'Co-op', { minLen: 2 }), false);
});

test('BRO-8455: a text that says the run was one performance only is not a professional hub run (We the People)', () => {
  const text = `The Washington National Opera called We the People a celebration, and the concert at Constitution Hall delivered. ${'The soprano and the baritone sang with real warmth. '.repeat(8)} We the People was a one-performance-only engagement in Constitution Hall, November 22, 2026.`;
  const reading = { title: 'We the People', kind: 'professional', type: 'opera', theatre: 'Constitution Hall', company: 'Washington National Opera', town: 'Washington', state: 'DC' };
  const r = A.checkReading(reading, { text, today, headline: 'Review: WE THE PEOPLE at Constitution Hall' });
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.facts.kind, 'not-theatre');
  // a normal run is untouched
  const run = A.checkReading({ ...reading, title: 'Betrayal', theatre: 'Gloucester Stage Company' }, { text: `Betrayal at Gloucester Stage Company runs through August 1. ${FILLER}`, today });
  assert.equal(run.facts.kind, 'professional');
  for (const s of ['for one night only', 'a one-night-only gala', 'a single-performance-only event']) assert.ok(A.ONE_PERFORMANCE_RE.test(s), s);
  // real false hits from the dry run: a song title and a figure of speech
  for (const s of ['C.C. writes a song for Effie called One Night Only', 'will stick with you for more than one night only']) assert.ok(!A.ONE_PERFORMANCE_RE.test(s), s);
  assert.ok(!A.ONE_PERFORMANCE_RE.test('one performance a night, eight shows a week'));
  // a normal run that mentions a one-night extra stays professional
  const gala = A.checkReading({ ...reading, title: 'Betrayal', theatre: 'Gloucester Stage Company' }, { text: `Betrayal at Gloucester Stage Company runs through August 1, with a one-night-only gala on July 20. ${FILLER}`, today });
  assert.equal(gala.facts.kind, 'professional');
});
