// LIVE-DATA-LANE: reads the real data/shows.json and the private review-texts corpus (incident files); runs in check-corpus-drift.yml
// BRO-9342 live half of same-title-sibling-guard.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { skipUnlessData } from './core-data-present.mjs';

const require = createRequire(import.meta.url);
const { findSameTitleSiblingMismatch } = require('./same-title-sibling-guard.js');
const pad = (s) => (s + ' ').repeat(12);

// ── Real incident files (BRO-7756): all four must be caught; the live Lyric reviews must not be ──
const HOME = process.env.HOME || '';
const DIRS = ['data/review-texts', path.join(HOME, 'Broadwayscore/data/review-texts')];
const TEXTS = DIRS.map((d) => path.join(d, 'cinderella-lyric-hammersmith-off-west-end-2026')).find((d) => fs.existsSync(d));
const INCIDENT = ['times-uk--debra-craine', 'londonlivinglarge--unknown', 'a-youngish-perspective--unknown', 'thereviewshub--the-reviews-hub-yorkshire-and-north-east'];
const realOpts = { skip: skipUnlessData('data/shows.json') || (!TEXTS && 'review-texts corpus not present') };

test('real files: the 4 incident reviews are flagged against the real shows.json', realOpts, () => {
  const shows = require('./shows-json-path').readShowsList();
  const lyric = shows.find((s) => s.id === 'cinderella-lyric-hammersmith-off-west-end-2026');
  for (const f of INCIDENT) {
    const j = JSON.parse(fs.readFileSync(path.join(TEXTS, f + '.json'), 'utf8'));
    const r = findSameTitleSiblingMismatch(j.fullText, lyric, shows);
    assert.ok(r, `${f} should be flagged`);
    if (f !== INCIDENT[3]) assert.equal(r.routeTo, 'matthew-bournes-cinderella-off-west-end-2026', f);
    else assert.equal(r.kind, 'elsewhere');
  }
});

test('real files: no review that is still live on the Lyric show is flagged', realOpts, () => {
  const shows = require('./shows-json-path').readShowsList();
  const lyric = shows.find((s) => s.id === 'cinderella-lyric-hammersmith-off-west-end-2026');
  const wrong = [];
  for (const f of fs.readdirSync(TEXTS).filter((x) => x.endsWith('.json'))) {
    const j = JSON.parse(fs.readFileSync(path.join(TEXTS, f), 'utf8'));
    if (j.wrongShow || j.wrongProduction || j.isRoundupArticle || j.duplicateOf) continue;
    if (findSameTitleSiblingMismatch(j.fullText, lyric, shows)) wrong.push(f);
  }
  assert.deepEqual(wrong, []);
});

// ── Writer wiring: a new Bourne review written under the Lyric show is stamped wrongShow ──
const { createOrMergeReviewFile } = require('./review-file-writer.js');
const LYRIC_ID = 'cinderella-lyric-hammersmith-off-west-end-2026';
const writeCase = (text) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sibling-guard-'));
  try {
    createOrMergeReviewFile(LYRIC_ID, {
      outletId: 'thestage', outlet: 'The Stage', criticName: 'Unknown',
      url: 'https://www.thestage.co.uk/reviews/cinderella-test-' + Math.random().toString(36).slice(2),
      source: 'submit-review-form', fields: { fullText: text },
    }, { reviewTextsDir: dir });
    const d = path.join(dir, LYRIC_ID);
    return JSON.parse(fs.readFileSync(path.join(d, fs.readdirSync(d)[0]), 'utf8'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
};

test('writer: Bourne review under the Lyric show is stamped wrongShow with a route note', { skip: skipUnlessData('data/shows.json') }, () => {
  const d = writeCase(pad("Matthew Bourne's Cinderella at Sadler's Wells is a ravishing wartime romance, and the dancing is superb."));
  assert.equal(d.wrongShow, true);
  assert.match(d.wrongShowNote, /matthew-bournes-cinderella-off-west-end-2026/);
});

test('writer: a Lyric Hammersmith review is not stamped', { skip: skipUnlessData('data/shows.json') }, () => {
  const d = writeCase(pad('The Lyric Hammersmith panto is a riot of glitter and groan-worthy puns.'));
  assert.notEqual(d.wrongShow, true);
});
