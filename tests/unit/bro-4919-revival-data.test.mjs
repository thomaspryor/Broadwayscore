// LIVE-DATA-LANE: verifies applied BRO-4919 corrections against private review texts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { explainExclusion } = require('../../scripts/lib/review-guards.js');
const root = process.env.BRO4919_DATA_DIR || 'data';
const showsFile = path.join(root, 'shows.json');
const texts = path.join(root, 'review-texts');
const cases = [
  ['much-ado-about-nothing-west-end-2025/independent--alice-saville.json', 'wrongProduction', 'wrongProductionManualClear'],
  ['whos-afraid-of-virginia-woolf-2012/nydailynews--joe-dziemianowicz.json', 'wrongProduction', 'wrongProductionManualClear'],
  ['whos-afraid-of-virginia-woolf-2005/nytg--unknown.json', 'wrongProduction', 'wrongProductionManualClear'],
  ['miss-saigon-2017/broadwayworld--michael-dale.json', 'wrongShow', 'wrongShowManualClear'],
];
const skip = !fs.existsSync(showsFile) || !fs.existsSync(path.join(texts, cases[0][0]))
  ? 'private review data absent' : false;

test('BRO-4919 corrected reviews remain attached and eligible', { skip }, () => {
  const raw = JSON.parse(fs.readFileSync(showsFile));
  const shows = raw.shows || raw;
  for (const [file, flag, clear] of cases) {
    const record = JSON.parse(fs.readFileSync(path.join(texts, file)));
    const showId = file.split('/')[0];
    const show = shows.find(s => s.id === showId);
    assert.ok(show, `${showId} missing`);
    assert.equal(record.showId, showId, file);
    assert.equal(record[flag], false, file);
    assert.equal(record[clear], true, file);
    assert.equal(explainExclusion(record, show, path.join(texts, file)), null, file);
  }
});

test('BRO-4919 unverified Variety article remains excluded', { skip }, () => {
  const file = 'death-of-a-salesman-2012/variety--marilyn-stasio.json';
  const record = JSON.parse(fs.readFileSync(path.join(texts, file)));
  const raw = JSON.parse(fs.readFileSync(showsFile));
  const show = (raw.shows || raw).find(s => s.id === 'death-of-a-salesman-2012');
  assert.equal(record.wrongShow, true);
  assert.ok(explainExclusion(record, show, path.join(texts, file)));
});
