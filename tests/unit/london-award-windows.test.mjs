/** Which London page an award year belongs to (BRO-10106). Fixture shows only. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { normalizeTitle } = require('../../scripts/lib/title-match.js');
const { londonCandidates, isNewWorkCategory, wentToNamesake } = require('../../scripts/lib/precursor-attribution.js');
const { cameFromLondon } = require('../../scripts/lib/olivier-attribution.js');

const show = (id, title, openingDate, extra = {}) => ({ id, title, openingDate, ...extra });
const ids = (title, ...rest) => londonCandidates(normalizeTitle(title), ...rest).map((s) => s.id);

test('a show that opened after spring gets that autumn’s Evening Standard award', () => {
  const shows = [show('stereophonic', 'Stereophonic', '2025-06-14')];
  assert.deepEqual(ids('stereophonic', 'eveningStandard', 2025, shows), ['stereophonic']);
  assert.deepEqual(ids('stereophonic', 'eveningStandard', 2024, shows), []);
});

test('WhatsOnStage honors the year before; Critics’ Circle rows change label after 2019', () => {
  const shows = [show('paddington', 'Paddington: The Musical', '2025-11-30'), show('nine-night', 'Nine Night', '2018-04-30')];
  assert.deepEqual(ids('paddington the musical', 'whatsOnStage', 2026, shows), ['paddington']);
  assert.deepEqual(ids('nine night', 'criticsCircle', 2018, shows), ['nine-night']);
  assert.deepEqual(ids('paddington the musical', 'criticsCircle', 2026, shows), ['paddington']);
});

test('a run that moved carries its honors; an unrelated staging does not', () => {
  const shows = [
    show('dear-england-nt', 'Dear England', '2023-06-20'),
    show('dear-england-we', 'Dear England', '2023-10-19', { priorRuns: [{ id: 'dear-england-nt' }] }),
    show('private-lives-donmar', 'Private Lives', '2023-04-07'),
    show('private-lives-ambassadors', 'Private Lives', '2023-09-13'),
    show('ferryman-court', 'The Ferryman', '2017-05-03'), show('ferryman-gielgud', 'The Ferryman', '2017-06-28'),
  ];
  assert.deepEqual(ids('dear england', 'eveningStandard', 2023, shows), ['dear-england-nt', 'dear-england-we']);
  assert.deepEqual(ids('private lives', 'eveningStandard', 2023, shows), ['private-lives-donmar']);
  assert.deepEqual(ids('The Ferryman', 'eveningStandard', 2017, shows, true), ['ferryman-court', 'ferryman-gielgud'], 'a new play has one staging');
  assert.equal(isNewWorkCategory('Best Play Revival'), false);
  assert.equal(isNewWorkCategory('Best New Musical'), true);
});

test('an exact title beats a longer one, and one word never matches a longer title', () => {
  const shows = [show('hamlet-hail', 'Hamlet Hail to the Thief', '2025-05-07'), show('hamlet-nt', 'Hamlet', '2025-10-02')];
  assert.deepEqual(ids('Hamlet Hail to the Thief', 'whatsOnStage', 2026, [shows[1]]), []);
  assert.deepEqual(ids('hamlet', 'whatsOnStage', 2026, [shows[0]]), []);
});

test('honors of a same-season namesake are refused, its own are kept', () => {
  assert.equal(wentToNamesake('the-wild-party-2000', 'dramadesk', 'Outstanding Music'), true);
  assert.equal(wentToNamesake('the-wild-party-2000', 'dramadesk', 'Outstanding Actress in a Musical'), false);
  assert.equal(wentToNamesake('the-wild-party-2000', 'obie', 'Best Design'), true);
  assert.equal(wentToNamesake('hamilton-2015', 'obie', 'Best New Musical'), false);
});

test('a Broadway page keeps London honors only for the London production', () => {
  assert.equal(cameFromLondon({ id: 'macbeth-2013', isRevival: true }, {}), false);
  assert.equal(cameFromLondon({ id: 'hamlet-2009', isRevival: true }, { olivier: { wins: [] } }), true);
  assert.equal(cameFromLondon({ id: 'betrayal-2019', isRevival: true }, {}), true);
  assert.equal(cameFromLondon({ id: 'prima-facie-2023', isRevival: false }, {}), true);
  assert.equal(cameFromLondon({ id: 'the-father-2016', isRevival: false }, {}), false);
});
