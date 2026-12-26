// LIVE-DATA-LANE: reads data/shows.json (read by the test). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
// structural check only (no title collides with
// another show's title in shows.json) — never pins facts about specific shows.
import '../../scripts/lib/skip-file-unless-core-data.mjs';
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { MEZZANINE_OVERRIDES, normalize, matchProductions, findStaleMezzanineShowIds } = require('../../scripts/scrape-mezzanine-audience.js');
const { shows } = require('../../data/shows.json');

// BRO-86: card #313 fixed 2 title-drift Mezzanine coverage gaps
// (romeo-juliet-2024, hot-mess-a-new-musical-off-west-end-2026). Auditing
// that fix (/what-else lens 1) found the same bug class already live for 4
// more MEZZANINE_OVERRIDES entries with common/frequently-revived titles
// (Cabaret, Little Women, The Little Mermaid, The Fever) — fixed in
// f9e1c76736c. This auditor generalizes the check so a NEW override never
// silently reintroduces the bug: a bare-string override matches ANY
// Mezzanine production with that name (see Strategy 0 in matchProductions,
// scripts/scrape-mezzanine-audience.js) with no venue or year gate, unlike
// the sibling-aware exact-title match (Strategy 1). If the override's name
// collides with another show's own title in shows.json, that other show's
// real Mezzanine production gets merged in — the venue-pinned {name, venue}
// object form is required for any such override.
//
// This check is bounded by our own catalog: it catches collisions with
// OTHER shows we track (which is how Little Women/Little Mermaid/Romeo &
// Juliet/Harry Potter/Six/Heathers were all found), not collisions with
// stray Mezzanine productions outside shows.json (Cabaret/The Fever — those
// were found by manual /what-else audit and are covered by dedicated
// regression tests, not this one).

function buildTitleIndex(showList) {
  const byNorm = new Map();
  for (const s of showList) {
    const norm = normalize(s.title);
    if (!byNorm.has(norm)) byNorm.set(norm, []);
    byNorm.get(norm).push(s.id);
  }
  return byNorm;
}

function findCommonTitleCollisions(overrides, showList) {
  const byNorm = buildTitleIndex(showList);
  const collisions = [];
  for (const [showId, override] of Object.entries(overrides)) {
    const isBare = typeof override === 'string';
    if (!isBare) continue; // venue/other-pinned object form is already safe
    const normOverride = normalize(override);
    const siblingIds = (byNorm.get(normOverride) || []).filter(id => id !== showId);
    if (siblingIds.length > 0) {
      collisions.push({ showId, overrideName: override, collidesWith: siblingIds });
    }
  }
  return collisions;
}

describe('Mezzanine override collision auditor', () => {
  test('no bare-string override collides with another tracked show\'s own title', () => {
    const collisions = findCommonTitleCollisions(MEZZANINE_OVERRIDES, shows);
    assert.deepStrictEqual(
      collisions,
      [],
      `Found ${collisions.length} un-pinned common-title collision(s): ${JSON.stringify(collisions, null, 2)}\n` +
        'Fix: convert the bare-string override to { name, venue } in MEZZANINE_OVERRIDES ' +
        '(scripts/scrape-mezzanine-audience.js), pinning to the venue of the correct production.'
    );
  });

  test('every MEZZANINE_OVERRIDES key exists in shows.json (no dead config)', () => {
    const showIds = new Set(shows.map(s => s.id));
    const deadKeys = Object.keys(MEZZANINE_OVERRIDES).filter(id => !showIds.has(id));
    assert.deepStrictEqual(deadKeys, [], `Dead MEZZANINE_OVERRIDES keys (no matching show): ${deadKeys.join(', ')}`);
  });

  test('every venue-pinned override has a non-empty venue string', () => {
    const badPins = Object.entries(MEZZANINE_OVERRIDES)
      .filter(([, override]) => typeof override === 'object' && override !== null)
      .filter(([, override]) => typeof override.venue !== 'string' || override.venue.trim().length === 0)
      .map(([showId]) => showId);
    assert.deepStrictEqual(badPins, [], `Overrides with empty/missing venue pin: ${badPins.join(', ')}`);
  });

  // Regression fixtures for the collision class this auditor generalizes.
  // Reproduces the bug directly: a synthetic sibling show sharing an
  // override's normalized title must be caught by findCommonTitleCollisions.
  test('detects a synthetic bare-string collision against a same-titled sibling', () => {
    const syntheticOverrides = { 'show-a': 'Common Title' };
    const syntheticShows = [
      { id: 'show-a', title: 'Common Title (Our Production)' },
      { id: 'show-b', title: 'Common Title' },
    ];
    const collisions = findCommonTitleCollisions(syntheticOverrides, syntheticShows);
    assert.strictEqual(collisions.length, 1);
    assert.strictEqual(collisions[0].showId, 'show-a');
    assert.deepStrictEqual(collisions[0].collidesWith, ['show-b']);
  });

  test('venue-pinned object-form overrides are never flagged even if they collide', () => {
    const syntheticOverrides = { 'show-a': { name: 'Common Title', venue: 'Some Venue' } };
    const syntheticShows = [
      { id: 'show-a', title: 'Common Title (Our Production)' },
      { id: 'show-b', title: 'Common Title' },
    ];
    const collisions = findCommonTitleCollisions(syntheticOverrides, syntheticShows);
    assert.deepStrictEqual(collisions, []);
  });

  test('all four originally-flagged card #313 titles (Cabaret, Little Women, Little Mermaid, The Fever) are venue-pinned', () => {
    const originallyFlagged = [
      'cabaret-at-the-kit-kat-club-west-end-2021',
      'little-women-the-musical-off-broadway-2026',
      'the-little-mermaid-the-musical-off-broadway-2026',
      'the-fever-greenwich-house-theater-off-broadway-2026',
    ];
    for (const showId of originallyFlagged) {
      const override = MEZZANINE_OVERRIDES[showId];
      assert.ok(override, `expected an override for ${showId}`);
      assert.strictEqual(typeof override, 'object', `expected ${showId} override to be venue-pinned object form, got bare string`);
    }
  });

  // End-to-end proof (not just config shape) that one of the 3 newly-pinned
  // overrides actually changes matchProductions() behavior: without the venue
  // pin, Strategy 0 would attach the Broadway Lyric Theatre production to the
  // West End show too, inflating its ratings with an unrelated market's data.
  test('Harry Potter venue pin excludes the separate Broadway production from the West End match', () => {
    const westEndShow = shows.find(s => s.id === 'harry-potter-and-the-cursed-child-both-parts-west-end-2021');
    assert.ok(westEndShow, 'fixture show missing from shows.json');
    const productions = [
      { objectId: 'palace-uk', show: { name: 'Harry Potter and the Cursed Child' }, ratingsCount: 40, averageRating: 4.2, theater: { name: 'Palace Theatre' } },
      { objectId: 'lyric-broadway', show: { name: 'Harry Potter and the Cursed Child' }, ratingsCount: 60, averageRating: 3.5, theater: { name: 'Lyric Theatre' } },
    ];
    const matches = matchProductions(productions, [westEndShow]);
    assert.strictEqual(matches.length, 1);
    assert.deepStrictEqual(matches[0].prodIds, ['palace-uk'], `expected only the Palace production, got ${JSON.stringify(matches[0].prodIds)} (Broadway leak if lyric-broadway is included)`);
    assert.strictEqual(matches[0].ratingsCount, 40, `expected 40 ratings (Palace only), got ${matches[0].ratingsCount} (merge bug if 100)`);
  });

  test('Hot Mess keeps only the matching venue even when one production or its dates disappear', () => {
    const palace = { id: 'hot-mess-a-new-musical-off-west-end-2026', title: 'Hot Mess: A New Musical', venue: 'The Other Palace - Main Theatre', openingDate: '2026-06-24' };
    const southwark = { id: 'hot-mess-off-west-end-2025', title: 'Hot Mess', venue: 'Southwark Playhouse Elephant', openingDate: '2025-10-22' };
    const houses = ['The Other Palace', 'Southwark Playhouse Elephant', 'Pleasance Courtyard'];
    const rows = [palace, southwark];
    // Missing dates need the name override. Nearby dates also trigger the
    // prefix fallback, which must respect the venue even on a partial feed.
    const previous = Object.fromEntries(rows.map(s => [s.id, { sources: { mezzanine: { reviewCount: 10 } } }]));
    for (const flat of [false, true]) for (const dated of [false, true]) {
      const sources = houses.map((name, i) => ({
        objectId: String(i), show: { name: 'Hot Mess' }, ratingsCount: 10 + i, averageRating: 3 + i,
        ...(flat ? { theaterName: name } : { theater: { name } }),
        ...(dated ? { opened: i === 0 ? '2026-06-24' : '2025-10-22' } : {}),
      }));
      for (let mask = 0; mask < 8; mask++) {
        const feed = sources.filter((_, i) => mask & (1 << i));
        // Three rotations and their reversals cover every order of three.
        const orders = feed.length < 3 ? [feed] : [feed, [feed[1], feed[2], feed[0]], [feed[2], feed[0], feed[1]]];
        for (const shows of [rows, [palace], [southwark]]) {
          const expected = shows.filter(s => mask & (1 << rows.indexOf(s))).map(s => [s.id, [String(rows.indexOf(s))]]);
          for (const order of orders.flatMap(seq => [seq, [...seq].reverse()])) {
            const actual = matchProductions(order, shows).map(m => [m.showId, m.prodIds]);
            assert.deepStrictEqual(actual.sort(), expected.sort(), JSON.stringify({ flat, dated, mask }));
            const missing = shows.filter(s => !(mask & (1 << rows.indexOf(s)))).map(s => s.id);
            assert.deepStrictEqual(findStaleMezzanineShowIds(shows, new Set(actual.map(([id]) => id)), previous), missing);
          }
        }
      }
    }
    for (const theaterName of [null, undefined, {}, 'The Other Palace - Studio', 'Southwark Playhouse Borough']) {
      const stray = { objectId: 'wrong', showName: 'Hot Mess', theaterName, ratingsCount: 10, averageRating: 4, opened: '2026-06-24' };
      assert.deepStrictEqual(matchProductions([stray], rows), []);
    }
    const dual = { objectId: 'dual', showName: 'Hot Mess', theater: { name: 'Other Palace' }, ratingsCount: 11, averageRating: 4 };
    // Mezzanine uses a short Palace label with a date matching first preview.
    const run = { ...palace, previewsStartDate: '2026-06-13', closingDate: '2026-09-06' };
    const original = { ...dual, theater: { name: 'The Other Palace' }, opened: { iso: run.previewsStartDate } };
    assert.deepStrictEqual(matchProductions([original], [run]).map(m => m.prodIds), [['dual']]);
    for (const other of [
      { opened: '2023-06-13' }, { firstPreview: '2028-06-13' },
      { closed: '2026-02-10' }, { opened: '2026-12-05' },
      { closed: { iso: '2029-02-02' } }, { opened: '2026-06-24', firstPreview: '2022-06-01' },
    ]) {
      const revival = { ...dual, ...other, objectId: 'revival' };
      assert.deepStrictEqual(matchProductions([revival], [run]), []);
      assert.deepStrictEqual(matchProductions([original, revival], [run]).map(m => m.prodIds), [['dual']]);
    }
    const compatible = { ...dual, theaterName: palace.venue };
    assert.deepStrictEqual(matchProductions([compatible], rows).map(m => m.showId), [palace.id]);
    // Even when the catalogue uses a shortened name, the full pin must
    // protect against the other auditorium in either provider shape.
    for (const showName of ['Hot Mess', palace.title]) {
      for (const source of [{ theater: { name: 'The Other Palace - Studio' } }, { theaterName: 'Other Palace - Studio' }]) {
        const studio = { objectId: 'studio', showName, ratingsCount: 12, averageRating: 3, ...source };
        assert.deepStrictEqual(matchProductions([studio], [{ ...palace, venue: 'The Other Palace' }]), []);
      }
    }
    assert.deepStrictEqual(matchProductions([{ ...dual, theaterName: southwark.venue }], rows), []);
    assert.deepStrictEqual(matchProductions([{ ...dual, theaterName: 'Other Palace - Studio' }], rows), []);
    for (const [row, venue, name] of [
      [palace, 'The Other Palace - Studio', 'The Other Palace - Studio'],
      [southwark, 'Southwark Playhouse Borough', 'Southwark Playhouse'],
    ]) {
      const moved = { ...row, venue };
      assert.deepStrictEqual(matchProductions([{ ...dual, theater: { name } }], [moved]), []);
    }
    // A feed can switch to the full title. A venue pin must not turn off
    // exact matching here and cause the stale-data pass to erase a valid run.
    for (const opened of [null, '2026-06-24']) {
      for (const theaterName of ['The Other Palace', palace.venue, 'The Other Palace - Studio', southwark.venue, null]) {
        const full = { objectId: 'full', showName: palace.title, theaterName, ratingsCount: 22, averageRating: 4, opened };
        const valid = theaterName === 'The Other Palace' || theaterName === palace.venue;
        const matches = matchProductions([full], [palace]);
        assert.deepStrictEqual(matches.map(m => [m.showId, m.score]), valid ? [[palace.id, 80]] : []);
        assert.deepStrictEqual(matchProductions([full], [{ ...palace, venue: southwark.venue }]), []);
      }
    }
  });

  // BRO-5070: Mezzanine lists Coriolanus at 11 venues; the bare 'Coriolanus'
  // override was flagged once coriolanus-west-end-2024 joined shows.json.
  test('Coriolanus venue pin keeps only the TFANA production for the Off-Broadway show', () => {
    const obShow = shows.find(s => s.id === 'the-tragedy-of-coriolanus-off-broadway-2026');
    assert.ok(obShow, 'fixture show missing from shows.json');
    const productions = [
      { objectId: 'tfana', show: { name: 'Coriolanus (The Tragedy of)' }, ratingsCount: 12, averageRating: 2.8, theater: { name: 'TFANA - Polonsky Shakespeare Center' } },
      { objectId: 'delacorte', show: { name: 'Coriolanus (The Tragedy of)' }, ratingsCount: 30, averageRating: 4.0, theater: { name: 'The Public - Delacorte Theater in Central Park' } },
    ];
    const matches = matchProductions(productions, [obShow]);
    assert.strictEqual(matches.length, 1);
    assert.deepStrictEqual(matches[0].prodIds, ['tfana'], `expected only the TFANA production, got ${JSON.stringify(matches[0].prodIds)}`);
  });
});
