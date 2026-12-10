/**
 * BRO-9111: the app's cast/creative links and person pages. Calls the real
 * exported functions (CLAUDE.md rule 15). The bucket vectors are shared with
 * the app's lib/people.ts test, so both sides pick the same file.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { abbreviateTonyCategory } from '../../src/lib/cast-tony-label';
import { getCreativePrincipals } from '../../src/lib/show-credits';
import { mobileComparisons } from '../../src/lib/mobile-show-extras';

// Loaded lazily: needs data/cast-manifest.json (prebuild output).
async function people() {
  return import('../../src/lib/mobile-show-people');
}

test('peopleBucket: FNV-1a vectors shared with the app', async () => {
  const { peopleBucket, PEOPLE_BUCKETS } = await people();
  assert.equal(PEOPLE_BUCKETS, 1024);
  assert.equal(peopleBucket(''), '1c5');
  assert.equal(peopleBucket('ben-platt'), '200');
  assert.equal(peopleBucket('steven-levenson'), '001');
  for (const s of ['jonathan-groff', 'a', 'éclair-name']) assert.match(peopleBucket(s), /^[0-9a-f]{3}$/);
});

test('abbreviateTonyCategory prefers acting categories', () => {
  assert.equal(abbreviateTonyCategory(['Best Actor in a Musical']), 'Actor (Musical)');
  assert.equal(abbreviateTonyCategory(['Best Musical', 'Best Featured Actress in a Play']), 'Featured Actress (Play)');
});

test('getCreativePrincipals keeps writers and director only', () => {
  const team = [
    { name: 'A', role: 'Director' }, { name: 'B', role: 'Book' }, { name: 'C', role: 'Lighting Design' },
    { name: 'D', role: 'Music and Lyrics' }, { name: 'E', role: 'Orchestrations' },
  ];
  assert.deepEqual(getCreativePrincipals(team).map(m => m.name), ['A', 'B', 'D']);
  assert.deepEqual(getCreativePrincipals(null), []);
});

test('mobileComparisons matches the web "vs X" labels', () => {
  const cmp = mobileComparisons('dear-evan-hansen-2016');
  assert.ok(cmp.length > 0 && cmp.length <= 6);
  for (const c of cmp) {
    assert.match(c.s, /dear-evan-hansen/);
    assert.doesNotMatch(c.o, /\d{4}$|-/);
  }
});

test('cast sections: grouped, linked and chipped like the web CastSection', async () => {
  const { mobileCastSections, mobileCreativePrincipals, mobileAboutCredits, mobilePeopleShards, peopleBucket } = await people();
  const s = mobileCastSections('dear-evan-hansen-2016');
  assert.ok(s.ca && s.ca.length > 5 && s.rp && s.rp.length > 0);
  const platt = s.ca.find(r => r.n === 'Ben Platt');
  assert.equal(platt?.p, 'ben-platt');
  assert.equal(platt?.tw, 1);
  assert.equal(platt?.tc, 'Actor (Musical)');
  // Every linked slug has a person file entry (no dead taps).
  const cast = mobilePeopleShards('cast');
  for (const r of [...s.ca, ...(s.rp ?? [])]) {
    if (r.p) assert.ok(cast[peopleBucket(r.p)]?.[r.p], `missing person ${r.p}`);
  }
  const creative = mobilePeopleShards('creative');
  const ctp = mobileCreativePrincipals('dear-evan-hansen-2016');
  assert.ok(ctp.some(m => m.r === 'Director'));
  for (const m of ctp) if (m.p) assert.ok(creative[peopleBucket(m.p)]?.[m.p], `missing creative ${m.p}`);
  assert.deepEqual(mobileAboutCredits('dear-evan-hansen-2016').slice(-1), ['Directed by Michael Greif.']);
  assert.deepEqual(mobileCastSections('no-such-show'), {});
});
