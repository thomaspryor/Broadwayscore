// LIVE-DATA-LANE: drives the real writer and name cleaner, which read shows.json, the critic registry and the auto-written critic aliases
// BRO-9034: a publication run onto the critic's name minted its own critic page ("Scott L. Miley For CNHI News
// Indiana" beside "Scott L. Miley"). Uses the outlet registry (tracked) and an injected critic registry, so it does not
// depend on core data. Every string in the first two tables is a real corpus byline.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { findUrlWipeHolds } = require('../../scripts/lib/url-wipe-hold.js');
const display = require('../../scripts/lib/critic-display-name.js');
const { displayCriticName, stripOutletFromByline } = display;

before(() => display._useCriticRegistry({ critics: {} }));
after(() => display._useCriticRegistry(null));

test('an outlet run onto the name is dropped', () => {
  for (const [raw, outlet, want] of [
    ['Scott L. Miley For CNHI News Indiana', 'the-herald-bulletin', 'Scott L. Miley'],
    ['Scott L. Miley For The Herald Bulletin', 'the-herald-bulletin', 'Scott L. Miley'],
    ['Howard Gollop The Chronicle-Telegram', 'chronicle-telegram', 'Howard Gollop'],
    ['Howard Gollop\\nThe Chronicle-Telegram', 'the-chronicle', 'Howard Gollop'],
    ['Leslie Katz, Bay City News', 'localnewsmatters', 'Leslie Katz'],
    ['Jean Schiffman, Bay City News', 'localnewsmatters', 'Jean Schiffman'],
    ['Woody Weingarten, Bay City News', 'localnewsmatters', 'Woody Weingarten'],
    ['Alexandra Cohen The Suburban', 'thesuburban', 'Alexandra Cohen'],
    ['Anikka Stanley The Daily', 'the-daily', 'Anikka Stanley'],
    ['Kaitlyn McGrath The Canadian Press', 'toronto-star', 'Kaitlyn McGrath'],
    ['Vincent Harris Special to The Post and Courier', 'post-and-courier', 'Vincent Harris'],
    ['Chad Jones, Special to The Chronicle', 'sfgate', 'Chad Jones'],
    ['Claire Allfree for Metro', 'metro-uk', 'Claire Allfree'],
    ["Keith O'Connor - for MassLive", 'masslive', "Keith O'Connor"],
    ['A. A. Gill for The Sunday Times', 'sunday-times', 'A. A. Gill'],
  ]) {
    assert.equal(displayCriticName(raw, outlet), want, raw);
    assert.equal(stripOutletFromByline(raw, outlet), want, raw);
  }
});

test('names, joint credits and outlets are left whole', () => {
  for (const [raw, outlet] of [
    ['Matt Austin', 'newtownbee'],
    ['Things for kids in Kent', 'thingsforkidsinkent'],
    ['Adam Feldman and David Cote', 'timeout'],
    ['Sara Holdren, Jesse David Fox', 'vulture'],
    ['Fort Worth Star-Telegram', 'chicagotribune'],
    ['The Globe and Mail', 'globe-and-mail'],
    ['Salterton Arts Review', 'saltertonartsreview'],
    ['Juan de la Cruz', 'variety'],
    ['Jane Doe for Sarah Smith', 'variety'],
    ['Jane Doe, John Roe', 'variety'],
  ]) assert.equal(stripOutletFromByline(raw, outlet), raw, raw);
});

test('a bare name is never sent to a spelling that carries the outlet', () => {
  assert.equal(displayCriticName('Leslie Katz', 'piedmontexedra'), 'Leslie Katz');
  assert.equal(displayCriticName('Jean Schiffman', 'examiner'), 'Jean Schiffman');
});

test('no auto alias sends a bare name to a canonical that is the same name plus an outlet', () => {
  const { aliases } = JSON.parse(fs.readFileSync(new URL('../../data/auto-critic-aliases.json', import.meta.url), 'utf8'));
  const { mergeBlock } = require('../../scripts/lib/critic-split-settlement.js');
  const { buildOutletSlugs } = require('../../scripts/lib/critic-alias-picker.js');
  const { loadOutletRegistry } = require('../../scripts/lib/review-normalization.js');
  const { slugify } = require('../../scripts/lib/url-slug.js');
  const registry = loadOutletRegistry();
  const outletSlugs = new Set(buildOutletSlugs(registry));
  for (const o of Object.values(registry.outlets)) for (const a of o.aliases || []) if (/ /.test(a)) outletSlugs.add(slugify(a));
  const suffixed = (canonical, alias) => mergeBlock(
    { canonical: { slug: canonical }, variant: { slug: slugify(alias), name: alias } }, { outletSlugs },
  ) === 'canonical name carries an outlet suffix';
  assert.equal(suffixed('leslie-katz-bay-city-news', 'leslie katz'), true, 'the check sees the BRO-9550 case');
  const bad = Object.entries(aliases).flatMap(([c, list]) => list.filter((a) => suffixed(c, a)).map((a) => `${a} -> ${c}`));
  assert.deepEqual(bad, []);
});

test('the review writer stores the bare name, and a re-scrape lands on the file already stored under the long one', () => {
  const { createOrMergeReviewFile } = require('../../scripts/lib/review-file-writer');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bro9034-'));
  const input = {
    outletId: 'the-herald-bulletin', outlet: 'The Herald Bulletin', criticName: 'Scott L. Miley For The Herald Bulletin',
    url: 'https://www.heraldbulletin.com/community/entertainment/review-test/article_1.html',
    fields: { fullText: 'A wonderful, full-length review of the show with lots of detail. '.repeat(6) },
  };
  try {
    const fresh = createOrMergeReviewFile('s1', input, { reviewTextsDir: path.join(root, 'a') });
    assert.equal(fresh.action, 'new');
    assert.equal(path.basename(fresh.filepath), 'the-herald-bulletin--scott-l-miley.json');
    assert.equal(JSON.parse(fs.readFileSync(fresh.filepath, 'utf8')).criticName, 'Scott L. Miley');

    const dir = path.join(root, 'b', 's1');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'the-herald-bulletin--scott-l-miley-for-the-herald-bulletin.json'),
      JSON.stringify({ showId: 's1', outletId: input.outletId, outlet: input.outlet, criticName: input.criticName, url: input.url, ...input.fields }));
    createOrMergeReviewFile('s1', input, { reviewTextsDir: path.join(root, 'b') });
    assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith('.json')).length, 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a re-scrape with no URL, or a changed one, still lands on the file stored under the long name', () => {
  const { createOrMergeReviewFile } = require('../../scripts/lib/review-file-writer');
  const { findExistingReviewFile } = require('../../scripts/lib/review-normalization');
  const body = 'A wonderful, full-length review of the show with lots of detail. '.repeat(6);
  for (const [outletId, outlet, long, bare, file, host] of [
    ['the-herald-bulletin', 'The Herald Bulletin', 'Scott L. Miley For CNHI News Indiana', 'Scott L. Miley', 'the-herald-bulletin--scott-l-miley-for-cnhi-news-indiana.json', 'www.heraldbulletin.com'],
    ['thesuburban', 'The Suburban', 'Mike Cohen The Suburban', 'Mike Cohen', 'thesuburban--mike-cohen-the-suburban.json', 'www.thesuburban.com'],
  ]) {
    for (const url of [null, `https://${host}/entertainment/moved/article_2.html`]) {
      for (const criticName of [long, bare]) {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bro9034-'));
        try {
          const dir = path.join(root, 's1');
          fs.mkdirSync(dir);
          fs.writeFileSync(path.join(dir, file), JSON.stringify({ showId: 's1', outletId, outlet, criticName: long, url: `https://${host}/entertainment/article_1.html`, fullText: body }));
          assert.equal(findExistingReviewFile(dir, outletId, criticName, url)?.filename, file, `${criticName} ${url}`);
          assert.equal(findExistingReviewFile(dir, outletId, 'Jane Doe', url), null, 'another critic stays separate');
          createOrMergeReviewFile('s1', { outletId, outlet, criticName, url, fields: { fullText: body } }, { reviewTextsDir: root });
          assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('_')), [file], `${criticName} ${url}`);
        } finally { fs.rmSync(root, { recursive: true, force: true }); }
      }
    }
  }
});

test('the url-wipe hold finds a long-byline file behind its bare published row', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bro9034-hold-'));
  const dir = path.join(root, 's');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'a.json'), JSON.stringify({ outletId: 'the-herald-bulletin', criticName: 'Scott L. Miley For The Herald Bulletin' }));
  const row = { showId: 's', outletId: 'the-herald-bulletin', criticName: 'Scott L. Miley' };
  const { skipped } = findUrlWipeHolds({ previousRows: [row], newRows: [], reviewTextsDir: root });
  assert.equal(skipped.get('no-source-file'), undefined);
});

test('a re-scrape of a flagged long-byline file lands on it, not on a clean twin', () => {
  const { createOrMergeReviewFile } = require('../../scripts/lib/review-file-writer.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bro9034-flagged-'));
  const dir = path.join(root, 's1');
  fs.mkdirSync(dir);
  const name = 'Kaitlyn McGrath The Canadian Press';
  const url = 'https://www.thestar.com/entertainment/x/article_1.html';
  fs.writeFileSync(path.join(dir, 'toronto-star--kaitlyn-mcgrath-the-canadian-press.json'),
    JSON.stringify({ showId: 's1', outletId: 'toronto-star', outlet: 'Toronto Star', criticName: name, url, wrongProduction: true }));
  createOrMergeReviewFile('s1', { outletId: 'toronto-star', outlet: 'Toronto Star', criticName: name, url, fields: {} }, { reviewTextsDir: root });
  assert.deepEqual(fs.readdirSync(dir), ['toronto-star--kaitlyn-mcgrath-the-canadian-press.json']);
});
