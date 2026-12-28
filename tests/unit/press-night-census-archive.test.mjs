import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { buildPressNightCensus } = require('../../scripts/lib/press-night-census.js');
const { censusVerdict } = require('../../scripts/lib/review-census.js');
const londonDirs = ['theatre-reviews', 'lbo-roundups', 'thestage-roundups', 'westendtheatre'];
const nycDirs = ['bww-roundups', 'dtli', 'playbill-verdict', 'show-score'];

function fixture(t, dirs = []) {
  const root = fs.mkdtempSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '.press-night-census-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const dir of dirs) fs.mkdirSync(path.join(root, dir));
  return root;
}

const input = (archiveDir, market = 'off-west-end') => ({
  showId: 'example-2026', market, show: { title: 'Example', openingDate: '2026-12-18' },
  archiveDir, noFetch: true,
});

test('missing archive checkout is an error, not evidence that no census exists (BRO-9617)', async t => {
  const root = fixture(t);
  for (const market of ['west-end', 'off-west-end', 'broadway', 'off-broadway']) {
    await assert.rejects(buildPressNightCensus(input(path.join(root, 'missing'), market)),
      /Aggregator archive directory unavailable/);
  }
});

test('partial checkout and a source that is a file cannot silently shrink the census', async t => {
  const root = fixture(t, londonDirs.filter(dir => dir !== 'westendtheatre'));
  await assert.rejects(buildPressNightCensus(input(root)), /Aggregator archive directory unavailable/);
  fs.writeFileSync(path.join(root, 'westendtheatre'), 'not a directory');
  await assert.rejects(buildPressNightCensus(input(root)), /Aggregator archive directory unavailable/);
});

test('a complete market checkout with no roundup for this show stays unknown', async t => {
  for (const market of ['west-end', 'off-west-end', 'broadway', 'off-broadway']) {
    const root = fixture(t, market.includes('west-end') ? londonDirs : nycDirs);
    const { census, note } = await buildPressNightCensus(input(root, market));
    assert.equal(census.count, 0);
    assert.equal(census.hadAnySource, false);
    assert.equal(censusVerdict(census, new Set()).verdict, 'no-census-yet');
    assert.equal(note, 'archive only');
  }
});

test('London census still reads independent archive rows and keeps missing outlets visible', async t => {
  const root = fixture(t, londonDirs);
  fs.writeFileSync(path.join(root, 'westendtheatre', 'example-2026.json'), JSON.stringify({
    reviews: [{ outlet: 'The Guardian' }, { outlet: 'The Stage' }],
  }));
  for (const market of ['west-end', 'off-west-end']) {
    const { census } = await buildPressNightCensus(input(root, market));
    assert.equal(census.count, 2);
    assert.deepEqual(census.sourcesPresent, ['westendtheatre']);
    assert.deepEqual(census.entries.map(row => row.outletId).sort(), ['guardian', 'thestage']);
    const verdict = censusVerdict(census, new Set(['guardian']));
    assert.equal(verdict.verdict, 'incomplete');
    assert.deepEqual(verdict.missing.map(row => row.outletId), ['thestage']);
  }
});
