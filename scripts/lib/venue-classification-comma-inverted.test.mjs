// BRO-9671: comma-inverted venue names must classify like their canonical form.
import test from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';
const v = createRequire(import.meta.url)('./venue-classification.js');

test('comma-inverted Theatre Royal Haymarket is West End', () => {
  for (const name of ['Theatre Royal Haymarket', 'Haymarket, Theatre Royal', 'Theatre Royal, Haymarket', 'Theatre Royal, Haymarket, London']) {
    assert.strictEqual(v.isWestEndVenue(name), true, name);
    assert.strictEqual(v.isOffWestEndVenue(name), false, name);
  }
});

test('comma variants do not invent West End matches', () => {
  // Locality suffixes must not concatenate into a listed house (ship-check BRO-9671).
  for (const name of ['Theatre Royal, Bath', 'Almeida, Islington', 'Haymarket, Basingstoke', 'Young Vic',
    'Apollo, Victoria', 'Lyric Theatre, (Hammersmith)', 'Palace Theatre, (Manchester)', 'Lyric, Hammersmith',
    'Theatre Royal, Haymarket, Leicester']) {
    assert.strictEqual(v.isWestEndVenue(name), false, name);
  }
});

test('sanitizeVenueForWrite canonicalises inverted known venues only', () => {
  assert.strictEqual(v.sanitizeVenueForWrite('Haymarket, Theatre Royal'), 'Theatre Royal Haymarket');
  assert.strictEqual(v.sanitizeVenueForWrite(' Theatre Royal, Haymarket '), 'Theatre Royal Haymarket');
  assert.strictEqual(v.sanitizeVenueForWrite('Theatre Royal Haymarket'), 'Theatre Royal Haymarket');
  assert.strictEqual(v.sanitizeVenueForWrite('Theatre Royal, Bath'), 'Theatre Royal, Bath');
});

test('isKnownOffBroadwayVenue keeps comma-bearing list keys; 3-part strings untouched', () => {
  assert.strictEqual(v.isKnownOffBroadwayVenue('Theatre Row, Theatre 5'), true);
  assert.strictEqual(v.isKnownOffBroadwayVenue('Theatre Row Theatre 5'), false); // list key keeps its comma
  assert.strictEqual(v.sanitizeVenueForWrite('Theatre Royal, Haymarket, London'), 'Theatre Royal Haymarket');
  assert.strictEqual(v.sanitizeVenueForWrite('Apollo, Victoria'), 'Apollo, Victoria');
  assert.strictEqual(v.sanitizeVenueForWrite('Shubert Theatre, New Haven, CT'), 'Shubert Theatre, New Haven, CT');
});

// Class guard: a direct WEST_END_VENUES/OFF_BROADWAY_VENUES.has(...) lookup bypasses the
// comma-variant matching (BRO-9671 cousin: promote-we-aggregator-candidates.js). Use the predicates.
test('no direct venue-list .has() lookups outside venue-classification.js', async () => {
  const { execFileSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const root = fileURLToPath(new URL('../../', import.meta.url));
  let out = '';
  try {
    out = execFileSync('git', ['grep', '-nE', '(WEST_END_VENUES|OFF_BROADWAY_VENUES)\\.has\\(', '--', 'scripts', 'src'], { cwd: root, encoding: 'utf8' });
  } catch (e) { if (e.status !== 1) throw e; }
  const hits = out.split('\n').filter(Boolean)
    .filter((l) => !l.startsWith('scripts/lib/venue-classification.js:') && !l.startsWith('src/lib/venue-classification.ts:') && !/\.test\.m?[jt]s$/.test(l.split(':')[0]));
  assert.deepStrictEqual(hits, [], 'use isWestEndVenue/isKnownOffBroadwayVenue instead');
});
