import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
// The review writer looks the show up in shows.json: a fixed empty list keeps this test off live data.
process.on('exit', require('./shows-json-fixture.js').useShowsFixture([]));
const R = require('./reprint-adoption.js');
const { rejectedAdoptions } = require('./url-discovery.js');
const { undoReprints } = require('../settle-cross-outlet-bylines.js');

const words = (tag, n) => Array.from({ length: n }, (_, i) => `${tag}${i}`).join(' ');
const REPRINT = words('stasio', 400);
const QUOTE = words('jones', 40);
const NEW = 'https://www.chicagotribune.com/2014/03/13/broadway-review-rocky-the-musical/';
const OLD = 'http://www.chicagotribune.com/entertainment/theater/ct-rocky-broadway-review,0,153483.column';
const tribune = (o = {}) => ({ showId: 'rocky-2014', outletId: 'chicagotribune', outlet: 'Chicago Tribune', criticName: 'Chris Jones', url: NEW, previousUrl: OLD,
  urlDiscoveryMethod: 'google-serp', fullText: REPRINT, bwwExcerpt: QUOTE, assignedScore: 79, llmPullQuote: words('stasio', 12), ...o });
const variety = (o = {}) => ({ showId: 'rocky-2014', outletId: 'variety', outlet: 'Variety', criticName: 'Marilyn Stasio', url: 'http://variety.com/2014/rocky-1201132095/', fullText: REPRINT, ...o });
const NUMBERS = { 'chicagotribune|chris jones': 300, 'variety|marilyn stasio': 500, 'chicagotribune|marilyn stasio': 6 };
const count = (o, c) => NUMBERS[`${o}|${c.toLowerCase()}`] || 0;
const find = (d, o = variety(), holders) => R.findReprintAdoptions([['t.json', d], ['v.json', o]], count, holders);

test('Rocky (2014): the Tribune link opened a Variety reprint, the roundup quote is not in it', () => {
  assert.deepEqual(find(tribune()), [{ file: 't.json', critic: 'Chris Jones', url: OLD, twin: 'v.json' }]);
});

test('the same after the settler put the reprint writer on it', () => {
  const d = tribune({ criticName: 'Marilyn Stasio', crossOutletOriginalCritic: 'Chris Jones', criticEnrichedFrom: 'page-byline:settle-cross-outlet' });
  assert.equal(find(d)[0].critic, 'Chris Jones');
});

test('left alone: the quote is in the text, no quote, a short quote, own text, same link, hand-set, flagged', () => {
  assert.deepEqual(find(tribune({ bwwExcerpt: words('stasio', 40) })), []);
  assert.deepEqual(find(tribune({ dtliExcerpt: words('stasio', 40) })), []); // one source says the text is right
  assert.deepEqual(find(tribune({ bwwExcerpt: undefined })), []);
  assert.deepEqual(find(tribune({ bwwExcerpt: words('jones', 8) })), []);
  assert.deepEqual(find(tribune({ fullText: words('own', 400) })), []);
  assert.deepEqual(find(tribune({ previousUrl: NEW.replace('https://www.', 'http://') })), []);
  assert.deepEqual(find(tribune({ serpDowngradeVerifiedUrl: NEW })), []);
  assert.deepEqual(find(tribune({ criticNameManual: true })), []);
  assert.deepEqual(find(tribune({ wrongProduction: true })), []);
  assert.deepEqual(find(tribune({ urlDiscoveryMethod: 'protocol-upgrade' })), []);
});

test('left alone: the credited critic is no regular here, or the other writer is this outlet\'s own', () => {
  assert.deepEqual(find(tribune({ criticName: 'David Nounou' })), []);
  const d = tribune({ outletId: 'variety', criticName: 'Chris Jones' });
  assert.deepEqual(R.findReprintAdoptions([['t.json', d], ['v.json', variety({ outletId: 'x' })]], (o, c) => (/stasio/i.test(c) && o === 'variety' ? 500 : 6)), []);
});

test('left alone: the quote is from the same critic\'s review for another outlet (Almost Famous, 2022)', () => {
  const guide = { outletId: 'nytg', criticName: 'Chris Jones', fullText: `${QUOTE} ${words('more', 200)}` };
  assert.deepEqual(R.findReprintAdoptions([['t.json', tribune()], ['v.json', variety()], ['g.json', guide]], count), []);
});

test('a link taken back is not adopted again, whatever the caller passes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reprint-'));
  try {
    const filePath = path.join(dir, 'a.json');
    fs.writeFileSync(filePath, JSON.stringify({ serpRejectedUrls: [NEW] }));
    assert.deepEqual(rejectedAdoptions({ filePath }), [NEW]);
    assert.deepEqual(rejectedAdoptions({ serpRejectedUrls: [OLD], filePath }), [OLD, NEW]);
    assert.deepEqual(rejectedAdoptions({ filePath: path.join(dir, 'none.json') }), []);
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
});

test('left alone: another production\'s record holds the old link (Death of a Salesman 2012 behind 2026)', () => {
  assert.deepEqual(find(tribune(), variety(), R.linkHolders([{ url: OLD }])), []);
  assert.equal(find(tribune(), variety(), R.linkHolders([{ url: 'https://example.com/other' }])).length, 1);
});

test('on disk: link, name and file name go back, the reprint leaves nothing behind, and a second run finds nothing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reprint-'));
  try {
    const put = (show, file, d) => { fs.mkdirSync(path.join(dir, show), { recursive: true }); fs.writeFileSync(path.join(dir, show, file), JSON.stringify(d)); };
    const shows = new Map([['rocky-2014', { id: 'rocky-2014', title: 'Rocky' }]]);
    for (let i = 0; i < 6; i++) {
      shows.set(`s${i}`, { id: `s${i}`, title: `S${i}` });
      put(`s${i}`, 'chicagotribune--chris-jones.json', { outletId: 'chicagotribune', criticName: 'Chris Jones', url: `https://www.chicagotribune.com/${i}/` });
      put(`s${i}`, 'variety--marilyn-stasio.json', { outletId: 'variety', criticName: 'Marilyn Stasio', url: `https://variety.com/${i}/` });
    }
    put('rocky-2014', 'chicagotribune--marilyn-stasio.json', tribune({ criticName: 'Marilyn Stasio', crossOutletOriginalCritic: 'Chris Jones', criticEnrichedFrom: 'page-byline:settle-cross-outlet' }));
    put('rocky-2014', 'variety--marilyn-stasio.json', variety({ duplicateTextOf: 'chicagotribune--marilyn-stasio.json' }));
    // Name set where it lay: the file already has the name it goes back to.
    shows.set('bullets', { id: 'bullets', title: 'Bullets' });
    put('bullets', 'chicagotribune--chris-jones.json', tribune({ showId: 'bullets', url: NEW.replace('rocky', 'bullets'), previousUrl: OLD.replace('rocky', 'bullets'), criticName: 'Marilyn Stasio', crossOutletOriginalCritic: 'Chris Jones', crossOutletVerified: true, criticEnrichedFrom: 'page-byline:settle-cross-outlet' }));
    put('bullets', 'variety--marilyn-stasio.json', variety({ showId: 'bullets', url: 'http://variety.com/2014/bullets/' }));
    assert.equal(undoReprints({ apply: false, shows, reviewDir: dir }).undone.length, 2);
    assert.ok(fs.existsSync(path.join(dir, 'rocky-2014', 'chicagotribune--marilyn-stasio.json')));
    const done = undoReprints({ apply: true, shows, reviewDir: dir });
    assert.equal(done.refused, 0);
    assert.deepEqual(done.undone.sort(), ['bullets/chicagotribune--chris-jones.json', 'rocky-2014/chicagotribune--marilyn-stasio.json']);
    const b = JSON.parse(fs.readFileSync(path.join(dir, 'bullets', 'chicagotribune--chris-jones.json'), 'utf8'));
    assert.equal(b.criticName, 'Chris Jones');
    assert.ok(!('crossOutletVerified' in b), 'the verdict on the reprint page goes with it');
    const v = JSON.parse(fs.readFileSync(path.join(dir, 'rocky-2014', 'variety--marilyn-stasio.json'), 'utf8'));
    assert.ok(!v.duplicateTextOf, 'the real Variety review is no copy any more');
    const d = JSON.parse(fs.readFileSync(path.join(dir, 'rocky-2014', 'chicagotribune--chris-jones.json'), 'utf8'));
    assert.ok(!fs.existsSync(path.join(dir, 'rocky-2014', 'chicagotribune--marilyn-stasio.json')));
    assert.equal(d.criticName, 'Chris Jones');
    assert.equal(d.url, OLD);
    assert.deepEqual(d.serpRejectedUrls, [NEW]);
    assert.equal(d.bwwExcerpt, QUOTE);
    assert.ok(!JSON.stringify(d).includes('stasio1 '), 'no words of the reprint are left');
    assert.equal(d.assignedScore ?? null, null);
    assert.equal(d.needsRescore, true);
    assert.deepEqual(undoReprints({ apply: true, shows, reviewDir: dir }).undone, []);
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
});
