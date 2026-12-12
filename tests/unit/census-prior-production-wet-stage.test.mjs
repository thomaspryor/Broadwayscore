// BRO-9077: the census must not count notices from another staging of the same title
// (Hamilton WE 2021, Lion King 1997) from the WestEndTheatre or The Stage roundups.
// Guards live in review-census.js (wetArchiveRejected, validateStageDate); this pins them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { buildCensusFromArchives } = require('../../scripts/lib/review-census.js');

const show = { id: 'x-west-end-2026', title: 'X', category: 'west-end', openingDate: '2026-11-10', previewsStartDate: '2026-10-28', status: 'open' };
const wet = (postDate) => JSON.stringify({
  title: 'X', extractedTitle: 'X', postDate,
  reviews: [{ outlet: 'The Guardian', outletId: 'guardian', critic: 'A Critic', stars: 4, url: 'https://www.theguardian.com/stage/x-review' }],
});

function withArchive(sub, ext, content, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'census-prior-'));
  try {
    fs.mkdirSync(path.join(dir, sub));
    fs.writeFileSync(path.join(dir, sub, `${show.id}.${ext}`), content);
    return fn(() => buildCensusFromArchives(show.id, { show, market: 'west-end', archiveDir: dir }));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('WET roundup posted years before this opening is dropped as another production', () => {
  withArchive('westendtheatre', 'json', wet('2021-08-10'), (run) => {
    const c = run();
    assert.equal(c.entries.length, 0);
    assert.ok(c.wrongProductionPage.includes('westendtheatre'));
  });
});

test('WET roundup posted around this opening is kept', () => {
  withArchive('westendtheatre', 'json', wet('2026-11-12'), (run) => {
    const c = run();
    assert.equal(c.entries.length, 1);
    assert.ok(!c.wrongProductionPage.includes('westendtheatre'));
  });
});

test('The Stage roundup carries an article date; one from 1997 is dropped', () => {
  const page = (d) => `<html><body><div class="aos-FeatureArticle"><div class="aos-ArticleMetaData"><span class="aos-ArticleDate">${d}</span></div><div class="aos-ArticleTextContainer"><p>Reviews</p></div></div></body></html>`;
  const { extractStageArticleDate } = require('../../scripts/lib/aggregator-page-production.js');
  assert.equal(extractStageArticleDate(page('Mar 3, 1997')), '1997-03-03');
  withArchive('thestage-roundups', 'html', page('Mar 3, 1997'), (run) => {
    const c = run();
    assert.ok(c.wrongProductionPage.includes('thestage'));
  });
});

test('The Stage roundup dated within this run is not rejected as another production', () => {
  const html = '<html><body><div class="aos-FeatureArticle"><div class="aos-ArticleMetaData"><span class="aos-ArticleDate">Nov 12, 2026</span></div><div class="aos-ArticleTextContainer"><p>Reviews</p></div></div></body></html>';
  withArchive('thestage-roundups', 'html', html, (run) => {
    assert.ok(!run().wrongProductionPage.includes('thestage'));
  });
});
