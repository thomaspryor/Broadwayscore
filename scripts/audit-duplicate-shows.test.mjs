// BRO-4503: audit-duplicate-shows.js missed the Jena Friedman: Motherfucker pair
// because the title-fragment pass demanded byte-identical venues
// ("SoHo Playhouse" vs "Soho Playhouse Main Stage"). Requires the real detector.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { findTitleFragmentDupes, sameVenueOrRoom, canonicalVenue } = require('./lib/show-duplicate-detection.js');

const jena = { id: 'jena-friedman-motherfucker-off-broadway-2026', title: 'Jena Friedman: Motherfucker', venue: 'SoHo Playhouse', openingDate: '2026-10-01', closingDate: '2026-10-11' };
const bare = { id: 'motherfucker-off-broadway-2026', title: 'Motherfucker', venue: 'Soho Playhouse Main Stage', openingDate: '2026-10-01', closingDate: null };

test('flags the Jena Friedman / Motherfucker pair (venue + room suffix, colon-segment title)', () => {
  const d = findTitleFragmentDupes([jena, bare]);
  assert.equal(d.length, 1);
  assert.deepEqual([d[0].a, d[0].b].sort(), [bare.id, jena.id].sort());
});

test('sameVenueOrRoom: room suffix matches, different houses and TBA do not', () => {
  const v = (s) => canonicalVenue({ venue: s });
  assert.ok(sameVenueOrRoom(v('SoHo Playhouse'), v('Soho Playhouse Main Stage')));
  assert.ok(sameVenueOrRoom(v('New World Stages'), v('New World Stages - Stage 5')));
  assert.ok(!sameVenueOrRoom(v('Lyric Theatre'), v('Lyric Hammersmith')));
  assert.ok(!sameVenueOrRoom(v('Park'), v('Park Avenue Armory')));
  assert.ok(sameVenueOrRoom(v('59E59 Theaters'), v('59E59 Theaters, Theater B')));
  assert.ok(!sameVenueOrRoom(v('New World Stages - Stage 1'), v('New World Stages - Stage 5')));
  assert.ok(!sameVenueOrRoom(v('59E59 Theaters - Theater A'), v('59E59 Theaters - Theater C')));
  assert.ok(!sameVenueOrRoom('tba', 'tba'));
  assert.ok(!sameVenueOrRoom('', 'soho playhouse'));
});

test('does NOT flag a same-title fragment at a different house or a later run', () => {
  assert.equal(findTitleFragmentDupes([jena, { ...bare, venue: 'Public Theater' }]).length, 0);
  assert.equal(findTitleFragmentDupes([jena, { ...bare, openingDate: '2026-12-01', closingDate: '2026-12-20' }]).length, 0);
});

// BRO-5314: same-title productions in different cities / at their own announced
// venue were flagged as duplicates (Triumph Almeida vs Public, Fly You Fools
// SoHo vs Southwark, Jane Eyre Southwark vs Rose Kingston, AYLI Globe vs RSC).
const { sameMarketPair, stubIsUnplacedDupe } = require('./lib/show-duplicate-detection.js');
const toks = (...t) => new Set(t);

test('sameMarketPair: different markets are never duplicates; missing market is not exculpatory', () => {
  assert.equal(sameMarketPair({ market: 'west-end' }, { market: 'broadway' }), false);
  assert.equal(sameMarketPair({ market: 'west-end' }, { market: 'regional' }), false);
  assert.equal(sameMarketPair({ market: 'broadway' }, { market: 'broadway' }), true);
  assert.equal(sameMarketPair({ market: 'broadway' }, {}), true);
});

test('stubIsUnplacedDupe: TBA-venue stub flags, stub at its own distinct venue does not', () => {
  assert.equal(stubIsUnplacedDupe(true, toks(), toks('southwark')), true);
  assert.equal(stubIsUnplacedDupe(true, toks('rose', 'kingston'), toks('southwark', 'elephant')), false);
  assert.equal(stubIsUnplacedDupe(true, toks('southwark'), toks('southwark', 'elephant')), true);
  assert.equal(stubIsUnplacedDupe(false, toks(), toks('x')), false);
});

// BRO-8454: the duplicate audit's venue words and leading-title pass.
{
  const { auditVenueTokens, findSameRunLeadingTitleDupes } = require('./lib/show-duplicate-detection.js');
  test('auditVenueTokens: a US city/state suffix is not a shared venue word (BRO-8454)', () => {
    const a = auditVenueTokens('Jentes Family Courtyard Theater, Chicago, IL');
    const b = auditVenueTokens('Mrs. Murphy and Sons Irish Bistro, Chicago, IL');
    assert.deepEqual([...a].filter((t) => b.has(t)), []);
    // The house name itself still counts.
    assert.ok(auditVenueTokens('Goodman Theatre, Chicago, IL').has('goodman'));
    // A non-US venue string is unchanged.
    assert.ok(auditVenueTokens("King's Head Theatre, London").has('head'));
  });
  test('findSameRunLeadingTitleDupes: pairs a short title with its long-subtitle listing (BRO-8454)', () => {
    const kept = { id: 'iceboy-regional-2026', title: 'Iceboy!', venue: 'Goodman Theatre, Chicago, IL', category: 'regional', previewsStartDate: '2026-06-20', openingDate: '2026-06-29', closingDate: '2026-08-16' };
    const long = { id: 'iceboy-long', title: "Iceboy! or or The Completely Untrue Story of How Eugene O'Neill Came to Write The Iceman Cometh", venue: 'Goodman Theatre, Chicago, IL', category: 'regional', openingDate: '2026-06-30', closingDate: '2026-08-16' };
    const other = { id: 'iceboy-elsewhere', title: 'Iceboy! The Sequel', venue: 'Steppenwolf Theatre, Chicago, IL', category: 'regional', openingDate: '2026-06-30', closingDate: '2026-08-16' };
    const hits = findSameRunLeadingTitleDupes([kept, long, other]);
    assert.deepEqual(hits.map((h) => [h.a, h.b]), [['iceboy-regional-2026', 'iceboy-long']]);
  });
}

// BRO-6280: the drift gate runs the audit with --strict --include-closed, so a baseline
// written by --update-baseline must scan closed shows too, or it comes out empty of the
// closed pairs and turns that gate red. Source guard: the script is a CLI with a fixed root.
test('--update-baseline scans closed shows like the drift gate does', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('./audit-duplicate-shows.js', import.meta.url), 'utf8');
  assert.match(src, /INCLUDE_CLOSED\s*=[^;]*UPDATE_BASELINE[^;]*;/);
});
