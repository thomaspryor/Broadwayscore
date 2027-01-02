import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([]));
const gate = require('../../scripts/lib/gap-acceptance');
const gt = require('../../scripts/lib/generic-title-matching');

test('body identity needs a distinctive occupied venue and a full production cast name', () => {
  gt._resetCachesForTest(new Map([['christmas', 20], ['carol', 20]]));
  try {
    const show = { title: 'A Christmas Carol', venue: 'The Old Vic', cast: [{ name: 'Giles Terera' }], openingDate: '2026-11-24' };
    const base = { outletId: 'times-uk', headline: 'A Christmas Carol review', show, showTitle: show.title };
    const judge = (body, s = show) => gate.headlineIdentity({ ...base, show: s, body }).ok;
    assert.equal(judge('The audience takes its seats in the Old Vic stalls. Giles Terera plays Scrooge.'), true);
    assert.equal(judge('A different production, unlike the Old Vic. Giles Terera is mentioned.'), false);
    assert.equal(judge('The audience sits in the Old Vic stalls.'), false);
    assert.equal(judge('The Old Vic is mentioned in passing. Giles Terera appears.'), false);
    assert.equal(judge('Previously I sat in the Old Vic stalls. Giles Terera appears.'), false);
    assert.equal(judge('An Olivier award goes to Giles Terera.', { ...show, venue: 'Olivier, National Theatre' }), false);
    assert.equal(judge('It builds a bridge between worlds. Giles Terera appears.', { ...show, venue: 'Bridge Theatre' }), false);
    assert.equal(judge('Maria gives a fine performance. Giles Terera appears.', { ...show, venue: 'Maria' }), false);
    assert.equal(judge('The audience sits in the Old Vic stalls. Terera appears.'), false);
  } finally { gt._resetCachesForTest(null); }
});

test('recovery uses body corroboration and rejects an old page date', () => {
  gt._resetCachesForTest(new Map([['christmas', 20], ['carol', 20]]));
  try {
    const show = { id: 'carol', title: 'A Christmas Carol', venue: 'The Old Vic', cast: [{ name: 'Giles Terera' }], openingDate: '2026-11-24' };
    const existing = { showId: show.id, outletId: 'times-uk', criticName: 'Clive Davis', url: 'https://www.thetimes.com/review', publishDate: '2026-11-25', contentTier: 'stub' };
    const body = 'The audience takes its seats in the Old Vic stalls. Giles Terera plays Scrooge. ' + 'A warm and engaging production, with a fine central performance. '.repeat(25);
    const candidate = { rawText: body, headline: 'A Christmas Carol review: a seasonal delight' };
    const ctx = { show, showId: show.id };
    const accepted = gate.acceptRecoveredText(existing, candidate, ctx);
    assert.equal(accepted.accept, true, accepted.reason);
    assert.equal(gate.acceptRecoveredText(existing, { ...candidate, pageDate: '2025-11-26' }, ctx).code, 'date_implausible');
  } finally { gt._resetCachesForTest(null); }
});
