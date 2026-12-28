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
  assert.ok(show, '2012 production missing');
  if (explainExclusion(record, show, path.join(texts, file))) return;

  // BRO-9616: applied plan bro-4919-d replaced the unrelated documentary on
  // 2026-12-16. A filename is not an article identity. Keep this test's name
  // stable for alert resolution, but allow the verified replacement through.
  // Clearing a flag alone must not make the old, unverified content eligible.
  assert.equal(record.showId, show.id);
  assert.equal(record.outletId, 'variety');
  assert.equal(record.criticName, 'Marilyn Stasio');
  assert.equal(record.publishDate, '2012-03-15');
  assert.equal(record.ingestSource, 'execute-approved-fix');
  assert.ok(record._recreatedAfterDelete?.fixId, 'replacement must have approved-fix provenance');
  assert.equal(record.contentTier, 'complete');
  const text = record.fullText || '';
  for (const evidence of [/Death of a Salesman/i, /Mike Nichols/i, /Philip Seymour Hoffman/i, /Andrew Garfield/i, /Linda Emond/i]) {
    // Assert a boolean so failed CI checks never print private review text.
    assert.ok(evidence.test(text), `replacement missing production evidence: ${evidence}`);
  }
  assert.ok(!/Werner Herzog|Death Row/i.test(text), 'unrelated documentary content returned');
});
