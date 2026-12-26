// LIVE-DATA-LANE: reads data/shows.json (untracked core data). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101); split out of show-score-wrong-production.test.mjs by BRO-8815.
// BRO-5866: removing what a wrong-production Show Score page put on a show.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { skipUnlessData } from './core-data-present.mjs';

const require = createRequire(import.meta.url);
const { removeWrongProductionShowScore, findWrongProductionMappings, planWrongProductionPurge, applyWrongProductionPurge } = require('./show-score-wrong-production.js');
const { isProductionMismatch, recordProductionMismatch } = require('./show-score-url-map.js');

const WRONG = 'https://www.show-score.com/off-broadway-shows/safe-house';
const show = { id: 'safe-house-off-broadway-2026', previewsStartDate: '2026-09-04', openingDate: '2026-09-18', venue: 'Theatre Row', status: 'open', category: 'off-broadway' };
const showsById = { [show.id]: show };
const stAnnsCritics = ['February 21st, 2025', 'February 24th, 2025', 'February 25th, 2025'].map((date) => ({ date }));

function fixture() {
  return {
    urlData: { shows: { [show.id]: WRONG } },
    showScoreData: { _meta: {}, shows: { [show.id]: { criticReviews: stAnnsCritics } } },
    audienceBuzz: { shows: { [show.id]: { combinedScore: 63.68, designation: 'Disliking', sources: { showScore: { score: 63, reviewCount: 17 }, mezzanine: { score: 66, reviewCount: 5 } } } } },
  };
}

function recordedFixture() {
  return {
    urlData: { shows: { [show.id]: WRONG, 'other-show-2026': 'https://www.show-score.com/broadway-shows/other' } },
    showScoreData: { _meta: { wrongProduction: {
      [show.id]: { url: `${WRONG}/`, reason: 'wrong-production page: dates' },
      'gone-show-2020': { url: null, reason: 'unmapped' },
    } }, shows: {} },
  };
}

test('extractor wiring: healUrlMap rewrites show-score-urls.json from the run\'s findings', { skip: skipUnlessData('data/shows.json') }, async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { healUrlMap } = require('../extract-show-score-reviews.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro-7655-'));
  const file = path.join(dir, 'show-score-urls.json');
  const f = recordedFixture();
  fs.writeFileSync(file, JSON.stringify(f.urlData));
  const healed = healUrlMap(f.showScoreData, { file, byId: showsById });
  assert.deepEqual(healed.map((h) => h.showId), [show.id]);
  const written = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(written.shows[show.id], undefined);
  assert.ok(written._productionMismatch[show.id]);
  fs.rmSync(dir, { recursive: true, force: true });
});
