// LIVE-DATA-LANE: checks the sourced BRO-9950 cast file and pending data plan, not a blocking unit guard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { applyDataEdit } = require('../../scripts/lib/data-edit-action.js');
const { pageHasCast, castEditWarnings } = require('../../scripts/lib/cast-page-gaps.js');
const readJson = (relative) => JSON.parse(fs.readFileSync(new URL(relative, import.meta.url), 'utf8'));
const productions = [{
  showId: 'death-of-a-salesman-west-end-2026',
  creativeTeam: [{ name: 'Arthur Miller', role: 'Playwright' }, { name: 'Rebecca Frecknall', role: 'Director' }],
  expectedCast: [
    ['Tracy Letts', 'Willy Loman'],
    ['Monica Dolan', 'Linda Loman'],
    ['Paul Mescal', 'Biff Loman'],
    ['Ciarán Hinds', 'Uncle Ben'],
    ['Peter Corboy', 'Howard'],
    ['Eimhin Fitzgerald Doherty', 'Stanley'],
    ['Aisling Loftus', 'Miss Forsythe'],
    ['Julian Moore-Cook', 'Bernard'],
  ],
}, {
  showId: 'a-whistle-in-the-dark-west-end-2026',
  creativeTeam: [{ name: 'Tom Murphy', role: 'Playwright' }, { name: 'Caitríona McLaughlin', role: 'Director' }, { name: 'Renell Shaw', role: 'Composer' }],
  expectedCast: [
    ['Paul Mescal', 'Michael Carney'],
    ['Peter Corboy', 'Hugo Carney'],
    ['Eimhin Fitzgerald Doherty', 'Des Carney'],
    ['Ryan Donaldson', 'Iggy Carney'],
    ['Ciarán Hinds', 'Dada'],
    ['Aisling Loftus', 'Betty'],
    ['Julian Moore-Cook', 'Mush'],
  ],
}];

// The same repertory announcement supplies both casts. Keep their roles separate.
for (const { showId, creativeTeam, expectedCast } of productions) {
  test(`BRO-9950: ${showId} page has its source-verified National Theatre cast`, () => {
    const cast = readJson(`../../data/cast/${showId}.json`);
    assert.equal(cast.showId, showId);
    assert.equal(cast.source, 'manual-verified');
    assert.match(cast.sourceUrl, /^https:\/\//);
    assert.equal(pageHasCast(cast), true);
    assert.deepEqual(cast.openingNightCast.map(({ name, role }) => [name, role]), expectedCast);
  });

  test(`BRO-9950: ${showId} plan fills metadata without inventing performance dates`, () => {
    const plan = readJson('../../data/pending-fixes/bro-9950.json');
    const cast = readJson(`../../data/cast/${showId}.json`);
    // A small fixture exercises the real executor. Never load private shows.json here.
    const show = {
      id: showId, status: 'announced', venue: 'Lyttelton Theatre',
      cast: [], creativeTeam: [], announcedRunWindow: null,
      openingDate: null, previewsStartDate: null, closingDate: null,
    };
    const other = { id: 'another-production', cast: [], creativeTeam: [] };
    const data = { shows: [show, structuredClone(other)] };
    assert.equal(plan.plan.actions.length, 6);
    assert.ok(plan.plan.actions.every((action) => productions.some((production) => production.showId === action.showId)));
    const actions = plan.plan.actions.filter((action) => action.showId === showId);
    assert.equal(actions.length, 3);
    assert.deepEqual(actions.map((action) => action.field).sort(), ['announcedRunWindow', 'cast', 'creativeTeam']);
    for (const action of actions) {
      assert.equal(action.type, 'data-edit');
      assert.equal(action.file, 'shows.json');
      assert.equal(action.showId, showId);
      const result = applyDataEdit(data, action);
      assert.equal(result.ok, true, result.reason);
    }
    assert.deepEqual(show.cast, cast.openingNightCast);
    assert.deepEqual(show.creativeTeam, creativeTeam);
    assert.equal(show.announcedRunWindow.start, '2027-06-01');
    assert.equal(show.announcedRunWindow.end, '2027-11-30');
    assert.match(show.announcedRunWindow.sourceUrl, /^https:\/\//);
    assert.deepEqual([show.openingDate, show.previewsStartDate, show.closingDate], [null, null, null]);
    assert.equal(show.status, 'announced');
    assert.equal(show.venue, 'Lyttelton Theatre');
    assert.deepEqual(data.shows[1], other);
    assert.deepEqual(castEditWarnings(actions, () => cast), []);
  });
}
