// LIVE-DATA-LANE: reads data/shows.json, data/cast/ (via data/cast-manifest.json) and data/tony-nominations.json (untracked core data). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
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

// Loaded lazily: needs data/cast-manifest.json (prebuild output), built here
// when missing, as the generators do.
async function people() {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const root = path.join(__dirname, '..', '..');
  if (!fs.existsSync(path.join(root, 'data', 'cast-manifest.json'))) {
    const { execFileSync } = await import('node:child_process');
    execFileSync(process.execPath, [path.join(root, 'scripts', 'build-cast-manifest.js')], { stdio: 'inherit' });
  }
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
  const { mobileCastSections, mobileCreativePrincipals, mobileAboutCredits, mobilePeopleShards, peopleBucket, personSlugGuess } = await people();
  const slugOf = (r: { n: string; p?: string | 0 }) => (r.p === 0 ? null : r.p ?? personSlugGuess(r.n));
  const s = mobileCastSections('dear-evan-hansen-2016');
  assert.ok(s.ca && s.ca.length > 5 && s.rp && s.rp.length > 0);
  const platt = s.ca.find(r => r.n === 'Ben Platt');
  assert.equal(platt?.p, undefined); // the app derives "ben-platt"
  assert.equal(slugOf(platt!), 'ben-platt');
  assert.equal(platt?.tw, 1);
  assert.equal(platt?.tc, 'Actor (Musical)');
  // Every linked slug has a person file entry (no dead taps).
  const cast = mobilePeopleShards('cast');
  for (const r of [...s.ca, ...(s.rp ?? [])]) {
    const slug = slugOf(r);
    if (slug) assert.ok(cast[peopleBucket(slug)]?.[slug], `missing person ${slug} (${r.n})`);
  }
  const creative = mobilePeopleShards('creative');
  const ctp = mobileCreativePrincipals('dear-evan-hansen-2016');
  assert.ok(ctp.some(m => m.r === 'Director'));
  for (const m of ctp) {
    const slug = slugOf(m);
    if (slug) assert.ok(creative[peopleBucket(slug)]?.[slug], `missing creative ${slug}`);
  }
  assert.deepEqual(mobileAboutCredits('dear-evan-hansen-2016').slice(-1), ['Directed by Michael Greif.']);
  assert.deepEqual(mobileCastSections('no-such-show'), {});
});

test('personSlugField: p only when the derived slug is wrong', async () => {
  const { personSlugField, personSlugGuess } = await people();
  assert.equal(personSlugGuess("Lin-Manuel Miranda"), 'lin-manuel-miranda');
  assert.equal(personSlugField('Ben Platt', 'ben-platt'), undefined);
  assert.equal(personSlugField('John Smith', 'john-smith-2'), 'john-smith-2'); // duplicate-name suffix (BRO-5165)
  assert.equal(personSlugField('Zoë Wanamaker', 'zoe-wanamaker'), 'zoe-wanamaker'); // accents: site folds, app guess does not
  assert.equal(personSlugField('Nobody', null), 0);
});

test('every cast row of every show resolves to a real person or has p:0', async () => {
  const { mobileCastSections, mobilePeopleShards, peopleBucket, personSlugGuess } = await people();
  const cast = mobilePeopleShards('cast');
  let rows = 0;
  for (const id of ['hamilton-2015', 'the-great-gatsby-2024', 'just-in-time-2025', 'les-miserables-1987']) {
    const s = mobileCastSections(id);
    const cc = (s.cc ?? []).map(r => (typeof r === 'number' ? s.ca![r] : r));
    for (const r of [...(s.ca ?? []), ...cc, ...(s.rp ?? [])]) {
      rows++;
      if (r.p === 0) continue;
      const slug = r.p ?? personSlugGuess(r.n);
      assert.equal(cast[peopleBucket(slug)]?.[slug]?.n !== undefined, true, `${id}: ${r.n} -> ${slug}`);
    }
  }
  assert.ok(rows > 50);
});

test('feed size: current cast reuses opening rows, replacements capped', async () => {
  const { mobileCastSections, REPLACEMENTS_IN_FEED } = await people();
  const h = mobileCastSections('hamilton-2015');
  assert.ok((h.rp?.length ?? 0) <= REPLACEMENTS_IN_FEED);
  assert.ok((h.rpn ?? 0) > REPLACEMENTS_IN_FEED);
  const g = mobileCastSections('the-great-gatsby-2024');
  assert.ok(g.cc?.some(r => typeof r === 'number'), 'gatsby current cast should reference OBC rows');
  for (const r of g.cc ?? []) if (typeof r === 'number') assert.ok(g.ca![r]);
});
