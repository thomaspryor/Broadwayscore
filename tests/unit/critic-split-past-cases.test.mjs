// BRO-8217 class guard: every byline pair that ever turned "reviews.json: no NEW critic page split by a byline spelling
// variant" red (cards BRO-7222, 7855, 8143, 9034), replayed as if seen for the first time: no aliases, no distinct list,
// no votes. Each must be merged by the daily self-heal, left to the daily model vote, or be a joint credit that is no
// split at all. Plus the shape all of them missed: same letters, different apostrophe or word breaks.
// Pure code; reads no live data.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
// Fixture registry: CI commits data/critic-registry.json, and this blocking test must not turn red with it (BRO-8107).
const readFileSync = fs.readFileSync;
fs.readFileSync = function (file, ...rest) {
  const stub = { 'critic-registry.json': '{"critics":{}}', 'auto-critic-aliases.json': '{}', 'outlet-registry.json': '{"outlets":{}}' }[path.basename(String(file))];
  if (stub && !String(file).startsWith(os.tmpdir())) return stub;
  return readFileSync.call(this, file, ...rest);
};
const { buildPages, findSplitPairs, recordMergeAliases, triageSplitPairs } = require('../../scripts/audit-critic-splits.js');
const { recordAlias } = require('../../scripts/lib/critic-alias-picker.js');
const { displayCriticName, displayFormForCanonical, betterRegistrySpelling } = require('../../scripts/lib/critic-display-name.js');
const { CRITIC_ALIASES, normalizeCritic, resetCriticAliasIndex } = require('../../scripts/lib/review-normalization.js');
const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');
const { criticProfileKey } = require('../../scripts/lib/url-slug.js');

const rows = (name, count, ...outlets) => Array.from({ length: count }, (_, i) => ({ criticName: name, outlet: outlets[i % outlets.length] }));
const split = (a, b, extra = [], opts = {}) => findSplitPairs(buildPages([...rows(...a), ...rows(...b), ...extra]), opts);

// [variant, canonical, verdict] with the page sizes and outlets of the day; 'none' = joint credit, two pages by design.
const TIMES = 'The Times (UK)';
const JV = 'The Jewish Voice and Opinion';
const PAST = [
  [['Robert Levin', 1, 'amNewYork'], ['Robert Levine', 3, 'Bachtrack'], 'review'],
  [['The Recs NB - Nicola Berry', 1, 'The Recs'], ['Nicola Berry', 2, 'The Recs'], 'review'],
  [['Celia Armand', 1, 'Fairy Powered Productions'], ['Celia Armand Smith', 3, 'Fairy Powered Productions'], 'review'],
  [['Bree Samani-McGrath', 1, 'Buzznews'], ['Bree Samani', 2, 'Buzznews'], 'review'],
  [['Roma Tore', 1, 'NY1'], ['Roma Torre', 288, 'NY1'], 'merge'],
  [['David Fox and Cameron Kelsall', 1, 'Parterre Box'], ['Cameron Kelsall', 48, 'TheaterMania'], 'none'],
  [['CurtainUp, Elyse Sommer', 2, 'CurtainUp'], ['Elyse Sommer', 106, 'CurtainUp'], 'merge'],
  [['David Dougill, Jane Edwardes, Thomas W Hodgkinson', 1, TIMES], ['Jane Edwardes, Thomas W Hodgkinson', 6, TIMES], 'none'],
  [['David Dougill, Helen Hawkins', 1, TIMES], ['Helen Hawkins', 20, TIMES], 'none'],
  [['CurtainUp Charles Wright', 1, 'CurtainUp'], ['Charles Wright', 49, 'CurtainUp'], 'merge'],
  [['Joe Dziediamowicz', 1, 'New York Daily News'], ['Joe Dziemianowicz', 200, 'New York Daily News'], 'merge'],
  [['Collins- Hughes', 1, 'The New York Times'], ['Laura Collins-Hughes', 111, 'The New York Times'], 'merge'],
  [['Alyssa Mutterper', 1, 'Maryland Theatre Guide'], ['Alyssa Mutterperl', 3, 'Maryland Theatre Guide'], 'merge'],
  [['Michelle Murphy', 1, 'Metro US'], ['T. Michelle Murphy', 2, 'Metro US'], 'review'],
  [['Jane Edwardes, Thomas W Hodgkinson', 1, TIMES], ['Jane Edwardes', 18, 'Time Out London'], 'none'],
  [['The Recs EG - Erik Gunther', 1, 'The Recs'], ['Erik Gunther', 3, 'The Recs'], 'review'],
  [["Aubrey D'Arminio", 1, 'Entertainment Weekly'], ["Aubry D'Arminio", 1, 'Entertainment Weekly'], 'merge'],
  [['Susie Rosenbluth and Sue Weston', 1, JV], ['Sue Weston', 1, JV], 'none'],
  [['Sue Weston and Susan', 1, JV], ['Sue Weston', 1, JV], 'review'],
  [['Caroline Crawford, Bay City News', 1, 'Local News Matters'], ['Caroline Crawford', 2, 'Local News Matters'], 'review'],
  [['Howard Gollop The Chronicle-Telegram', 2, 'The Chronicle-Telegram'], ['Howard Gollop', 1, 'The Chronicle-Telegram'], 'review'],
  [['Scott L. Miley For CNHI News Indiana', 1, 'The Lebanon Reporter'], ['Scott L. Miley', 2, 'The Herald Bulletin'], 'review'],
  [['Harlan Laura Jones', 1, 'BroadwayWorld'], ['Laura Jones', 5, 'BroadwayWorld'], 'review'],
  [['Slobhan Murphy', 1, 'Metro UK'], ['Siobhan Murphy', 25, 'The Stage'], 'review'],
  [['Dollar Quartet. This West End', 1, 'Metro UK'], ['West End', 1, 'West End Wilma'], 'review'],
  [['Ben Powell', 1, 'LondonTheatre1'], ['Ben Dowell', 8, TIMES], 'review'],
  [['David Dougill, Jane Edwardes', 3, TIMES], ['Jane Edwardes', 39, 'The Sunday Times'], 'none'],
  [['Marina Holmes Smith', 1, 'West End Best Friend'], ['Marina Holmes', 2, 'Musical Theatre Review'], 'review'],
];
// The other names in those joint credits have pages of their own.
const COAUTHORS = [...rows('Thomas W Hodgkinson', 11, 'The Sunday Times'), ...rows('David Fox', 3, 'Parterre Box'), ...rows('David Dougill', 1, TIMES)];

test('every past case is healed, voted on or no split; none needs a person', () => {
  for (const [variant, canonical, want] of PAST) {
    const ours = new Set([variant, canonical].map(([n]) => criticProfileKey(n)));
    const pairs = split(variant, canonical, COAUTHORS).filter((p) => ours.has(p.canonical.slug) && ours.has(p.variant.slug));
    assert.equal(pairs[0]?.verdict || 'none', want, `${variant[0]} / ${canonical[0]}`);
    if (want === 'review') assert.deepEqual(triageSplitPairs(pairs, new Set(), {}).failing, [], variant[0]);
    if (want === 'merge') assert.ok(recordMergeAliases({}, pairs) > 0, `${variant[0]}: the self-heal wrote nothing`);
  }
});

test('same letters, other apostrophe or word breaks: one person, and the real spelling wins', () => {
  for (const [a, b, canonical] of [
    [['John OBrien', 7, 'LondonTheatre1'], ["John O'Brien", 6, 'LondonTheatre1'], 'john-o-brien'],
    [['Aubry Darminio', 1, 'Entertainment Weekly'], ['Aubry D Arminio', 1, 'Entertainment Weekly'], 'aubry-d-arminio'],
    [['JR Deeter', 1, 'Media Mikes'], ['J. R. Deeter', 1, 'Media Mikes'], 'j-r-deeter'],
    [['CherylMarkosky', 1, 'London Theatre'], ['Cheryl Markosky', 9, 'London Theatre'], 'cheryl-markosky'],
  ]) {
    const [p] = split(a, b);
    assert.deepEqual([p?.verdict, p?.relation, p?.canonical.slug], ['merge', 'spacing', canonical], a[0]);
  }
  assert.equal(split(['John OBrien', 1, 'A'], ["John O'Brien", 9, 'B'])[0].verdict, 'review', 'no shared outlet: the vote decides');
});

test('a voted "different people" pair with an apostrophe stays settled', () => {
  const args = [['Ann O\'Mahoney', 1, 'A'], ["Ann O'Mahony", 3, 'B']];
  assert.equal(split(...args).length, 1);
  assert.deepEqual(split(...args, [], { distinct: new Set(['ann-o-mahoney|ann-o-mahony']) }), []);
});

test('the weekly (filename) and daily (page) writers never make two keys for one critic', () => {
  const [pair] = split(["Aubrey D'Arminio", 1, 'EW'], ["Aubry D'Arminio", 1, 'EW']);
  const merge = { ...pair, canonical: { slug: 'aubry-d-arminio', name: "Aubry D'Arminio" }, variant: { slug: 'aubrey-d-arminio', name: "Aubrey D'Arminio", spellings: ["Aubrey D'Arminio"] } };
  const weekly = (t) => recordAlias(t, 'aubry-darminio', 'aubrey-darminio');
  const oldKey = (t) => recordAlias(t, 'aubry-d-arminio', 'aubrey-d-arminio');
  const daily = (t) => recordMergeAliases(t, [merge]);
  for (const order of [[weekly, daily], [daily, weekly], [weekly, oldKey], [oldKey, weekly]]) {
    const table = {};
    order.forEach((write) => write(table));
    assert.equal(Object.keys(table).length, 1, JSON.stringify(table));
  }
});

test('after the self-heal both spellings show the apostrophe, on one page, under the filename already on disk', (t) => {
  const names = ['Zedd OQuillby', "Zedd O'Quillby"];
  const files = names.map(normalizeCritic);
  const table = {};
  recordMergeAliases(table, split([names[0], 7, 'Test Outlet'], [names[1], 6, 'Test Outlet']));
  Object.assign(CRITIC_ALIASES, table);
  resetCriticAliasIndex();
  t.after(() => { Object.keys(table).forEach((k) => delete CRITIC_ALIASES[k]); resetCriticAliasIndex(); });
  for (const n of names) assert.equal(displayCriticName(n, 'Test Outlet'), "Zedd O'Quillby", n);
  assert.deepEqual(names.map(normalizeCritic), files, 'a merge must not rename review files');
});

test('"West End", the page the Dollar Quartet fragment was matched to, is not a critic', () => {
  assert.equal(displayCriticName('West End', 'West End Wilma'), null);
});

// ---- review of b65780e6 ----
const S = require('../../scripts/lib/critic-split-settlement.js');
const landed = { verdict: 'merge', canonical: { slug: 'mary-o-dell', name: "Mary O'Dell" }, variant: { slug: 'mary-odel', name: 'Mary ODel', spellings: ['Mary ODel'] } };

test('a lost apostrophe merge is written back exactly as it was', () => {
  const first = {};
  recordMergeAliases(first, [landed]);
  assert.deepEqual(Object.keys(first), ['mary-odell']);
  const row = { variant: 'mary-odel', canonical: 'mary-o-dell', spellings: ['Mary ODel'] };
  for (const lost of [
    S.lostMerges([{ ...row, canonicalName: "Mary O'Dell" }], {}),
    S.lostMerges([row], {}, new Set(), (slug) => ({ 'mary-o-dell': "Mary O'Dell" })[slug]), // a row from before canonicalName
  ]) {
    const again = {};
    recordMergeAliases(again, lost.map((p) => ({ ...p, verdict: 'merge' })));
    assert.deepEqual(again, first);
  }
  const src = fs.readFileSync(new URL('../../scripts/settle-critic-splits.js', import.meta.url), 'utf8');
  assert.match(src, /canonicalName: pair\.canonical\.name/, 'the ledger must keep the name');
  assert.match(src, /S\.lostMerges\([^\n]*pages\.get\(slug\)\?\.name/, 'older ledger rows must look the name up');
});

test('no writer makes a second key for a critic in the built-in alias table', () => {
  for (const [canonical, typo, key] of [['a-d-amorosi', 'a-d-amorossi', 'ad-amorosi'], ['j-d-knapp', 'j-d-knap', 'jd-knapp']]) {
    const table = {};
    recordAlias(table, canonical, typo);
    assert.deepEqual(Object.keys(table), [key]);
  }
  const table = {};
  recordMergeAliases(table, split(['JD Knapp', 1, 'Variety'], ['J.D. Knapp', 9, 'Variety']));
  assert.deepEqual(Object.keys(table), ['jd-knapp']);
});

test('the settler sees an alias that landed under a same-letters key', () => {
  const table = { 'mary-odell': ['mary odell'] };
  const pair = { ...landed, canonical: { slug: 'mary-o-dell', name: 'Mary O Dell' } };
  recordMergeAliases(table, [pair]);
  assert.ok(table['mary-odell'].includes('mary odel'));
  assert.equal(S.aliasLanded(table, pair), true);
  assert.equal(S.aliasLanded({ 'mary-odell': ['mary odell'] }, pair), false);
});

test('a canonical routed to a same-letters key is listed there too, or the merge has not landed', () => {
  const pairs = split(['JX Deeterly', 1, 'Test Outlet'], ['J. X. Deeterly', 9, 'Test Outlet']);
  const table = { 'jx-deeterly': ['jx deeterly'] };
  assert.equal(pairs[0].canonical.slug, 'j-x-deeterly');
  assert.equal(S.aliasLanded(table, pairs[0]), false);
  assert.ok(recordMergeAliases(table, pairs) > 0);
  assert.deepEqual(Object.keys(table), ['jx-deeterly']);
  for (const form of ['j x deeterly', 'j. x. deeterly']) assert.ok(table['jx-deeterly'].includes(form), form);
  assert.equal(S.aliasLanded(table, pairs[0]), true);
});

test('the registry spelling with the apostrophe wins, in either order', () => {
  for (const other of ['John O Brien', 'John OBrien']) {
    assert.equal(betterRegistrySpelling("John O'Brien", other), true, other);
    assert.equal(betterRegistrySpelling(other, "John O'Brien"), false, other);
  }
  assert.equal(betterRegistrySpelling('Michael Arditti', 'MichaelArditti'), true);
  assert.equal(betterRegistrySpelling('Jean Paul Roux', 'Jean-Paul Roux'), false);
});

test('build-slug-redirects sends a merged critic page to the surviving one, never away from a live page', (t) => {
  const dir = makeTmpDir(t, 'critic-merge-redirects-');
  const write = (f, v) => fs.writeFileSync(path.join(dir, f), JSON.stringify(v));
  write('shows.json', { shows: [{ id: 'a-show-2020', slug: 'a-show-2020', title: 'A Show', category: 'broadway', status: 'closed', openingDate: '2020-01-01' }] });
  write('auto-critic-aliases.json', { aliases: { 'john-obrien': ['john obrien', "john o'brien"], 'j-r-deeter': ['j r deeter', 'jr deeter'], 'gone-critic': ['gone critic', 'gon critic'] } });
  const run = (names) => {
    write('reviews.json', { reviews: names.map((criticName) => ({ criticName, showId: 'a-show-2020' })) });
    execFileSync('node', ['scripts/build-slug-redirects.js'], { cwd: new URL('../../', import.meta.url), stdio: 'pipe', env: { ...process.env,
      SLUG_REDIRECTS_SHOWS_PATH: path.join(dir, 'shows.json'), SLUG_REDIRECTS_OUT_DIR: dir, SLUG_REDIRECTS_COMPLEXES_DIR: dir,
      SLUG_REDIRECTS_CAST_MANIFEST_PATH: path.join(dir, 'none.json'), CRITIC_SLUG_ALIASES_PATH: path.join(dir, 'none.json') } });
    const map = JSON.parse(fs.readFileSync(path.join(dir, 'slug-redirects-compact.json'), 'utf8'));
    return Object.fromEntries(Object.entries(map).filter(([k]) => k.startsWith('critic:')));
  };
  assert.deepEqual(run(["John O'Brien", 'J. R. Deeter']), { 'critic:john-obrien': 'john-o-brien', 'critic:jr-deeter': 'j-r-deeter' });
  assert.deepEqual(run(["John O'Brien", 'John OBrien']), {}, 'both pages still live before the rebuild');
});

test('a registry holding only the spelling without the apostrophe does not undo the alias spelling', (t) => {
  // Last definition wins; this file's process has no later test that reads the registry's display names.
  require('../../scripts/lib/critic-registry-reads.js').defineLookup('display-names', (key) => ({ zeddoquillby: 'Zedd O Quillby', annmacbee: 'Ann MacBee' })[key]);
  Object.assign(CRITIC_ALIASES, { 'zedd-oquillby': ['zedd oquillby', "zedd o'quillby"], 'ann-macbee': ['ann macbee'] });
  t.after(() => { delete CRITIC_ALIASES['zedd-oquillby']; delete CRITIC_ALIASES['ann-macbee']; });
  assert.equal(displayFormForCanonical('zedd-oquillby'), "Zedd O'Quillby");
  assert.equal(displayFormForCanonical('ann-macbee'), 'Ann MacBee', 'the registry capital, which title-casing cannot produce');
});
