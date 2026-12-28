import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { extractOverviewEntries } = require('../../scripts/lib/evening-standard-parser.js');

const html = `<div class="mw-heading"><h3>Best Musical</h3></div>
  <ul><li>2017 – <i>Hamilton</i></li><li>2018 – <i>no award</i></li>
  <li>2019 – <i>Come From Away</i> and <i>Company</i></li></ul>
  <div class="mw-heading"><h3>Best Designer</h3></div><ul><li>2016 – Bunny Christie for <i>Heisenberg</i></li></ul>`;

test('reads winners from the overview list, joint winners included, "no award" skipped', () => {
  assert.deepEqual(extractOverviewEntries(html, 'Best Musical'), [
    { year: 2017, winner: 'Hamilton', nominees: ['Hamilton'] },
    { year: 2019, winner: 'Come From Away', winners: ['Come From Away', 'Company'], nominees: ['Come From Away', 'Company'] },
  ]);
  assert.equal(extractOverviewEntries(html, 'Best Designer')[0].winner, 'Heisenberg');
});

test('a missing section is an error, never an empty result', () => {
  assert.throws(() => extractOverviewEntries(html, 'Best Play'), /no "Best Play" section/);
});
