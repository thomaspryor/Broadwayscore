/**
 * BRO-10367 / BRO-9183: one article published at two outlets counted twice. The last test runs the real detector
 * script on a scratch show, so it fails if the pass is unwired.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { findSameTextCopies, matchPublishedFiles, sixWordRuns, runOverlap } = require('../../scripts/lib/same-text-across-outlets.js');

const words = (tag, n) => Array.from({ length: n }, (_, i) => `${tag}${i.toString(36)}`).join(' ');
const article = words('story', 400);
const file = (outletId, critic, fullText, extra = {}) => ({ file: `${outletId}--${(critic || 'unknown').toLowerCase().replace(/\W+/g, '-')}.json`, outletId, data: { outletId, criticName: critic, fullText, url: `https://${outletId}.example/r`, ...extra } });
const tiers = { broadwayworld: 2, newsbreak: 3, guardian: 1 };
const find = (files, show) => findSameTextCopies(files, { show, getTier: (o) => tiers[o] || 3 }).map((r) => `${r.copy} -> ${r.keep}`);

test('a blank-byline copy buried in page clutter is found although it is the longer text', () => {
  const got = find([file('newsbreak', null, `${article} ${words('menu', 3000)}`), file('broadwayworld', 'Mary Lincer', article)]);
  assert.deepEqual(got, ['newsbreak--unknown.json -> broadwayworld--mary-lincer.json']);
});

test('the same critic with a cut-down copy is found; two separate reviews by one critic are not', () => {
  const cut = `${words('story', 230)} ${words('fresh', 150)}`;
  assert.equal(find([file('one', 'Jo Bloggs', article), file('two', 'Jo Bloggs', cut)]).length, 1);
  assert.deepEqual(find([file('one', 'Jo Bloggs', article), file('two', 'Jo Bloggs', words('other', 400))]), []);
});

test('two different named critics with one text are a wrong-text case and never hidden', () => {
  assert.deepEqual(find([file('guardian', 'Ann Able', article), file('independent', 'Ben Baker', article)]), []);
  assert.deepEqual(find([file('front-row-center', 'Tulis McCall', article), file('nytg', 'Marc Miller', article)]), [], 'sister outlets too');
});

test('a blank byline needs a near-identical text', () => {
  const half = `${words('story', 230)} ${words('fresh', 150)}`;
  assert.deepEqual(find([file('guardian', 'Ann Able', article), file('soz6', null, half)]), []);
});

test('a multi-show column with a broken byline gives way to the full record', () => {
  const column = file('times-uk', 'Maxie Szalwinska and', `${words('hoard', 200)} ${article}`);
  assert.deepEqual(find([column, file('sunday-times', 'Quentin Letts', article, { url: null })]),
    ['times-uk--maxie-szalwinska-and.json -> sunday-times--quentin-letts.json']);
});

test('the Daily News copy is kept for a Chris Jones review of a New York show, even when its byline is blank', () => {
  const show = { category: 'broadway', openingDate: '2025-03-01' };
  const files = [file('nydailynews', null, article), file('chicagotribune', 'Chris Jones', article)];
  assert.deepEqual(find(files, show), ['chicagotribune--chris-jones.json -> nydailynews--unknown.json']);
  assert.deepEqual(find(files, { ...show, openingDate: '2019-10-06' }), ['nydailynews--unknown.json -> chicagotribune--chris-jones.json']);
});

test('a file a person chose to keep is not hidden; an automatic clear can be overruled', () => {
  const pair = (why) => [file('newsbreak', null, article, { crossOutletClearReason: why }), file('broadwayworld', 'Mary Lincer', article)];
  assert.deepEqual(find(pair('BRO-6759: read by hand, must not be hidden')), []);
  assert.equal(find(pair('audit-duplicate-of-url-mismatch')).length, 1);
});

test('three copies leave exactly one visible and every pointer names it', () => {
  const rows = findSameTextCopies([file('aa', 'Jo Bloggs', article), file('bb', 'Jo Bloggs', article), file('cc', 'Jo Bloggs', article)], { getTier: () => 3 });
  assert.equal(rows.length, 2);
  assert.equal(new Set(rows.map((r) => r.keep)).size, 1);
  assert.ok(!rows.some((r) => r.copy === rows[0].keep));
});

test('the AP original is never the copy, whatever the tiers say', () => {
  const ap = file('ap', 'Mark Kennedy', `NEW YORK (AP) ${article}`);
  assert.deepEqual(find([file('guardian', null, article), ap]), ['guardian--unknown.json -> ap--mark-kennedy.json']);
});

test('a page holding two reviews does not tie the two reviews together', () => {
  const second = words('second', 400);
  const rows = findSameTextCopies([file('guardian', 'Jo Bloggs', article), file('digest', null, `${article} ${second}`), file('bbb', 'Jo Bloggs', second)], { getTier: (o) => (o === 'guardian' ? 1 : 3) });
  assert.deepEqual(rows.map((r) => r.copy), ['digest--unknown.json']);
});

test('a published row belongs to the file with its address, never to an unpublished sibling of the same name', () => {
  const pub = { file: 'a.json', outletId: 'x', data: { criticName: 'Jo Bloggs', url: 'https://www.x.com/review/?utm=1' } };
  const sib = { file: 'b.json', outletId: 'x', data: { criticName: 'Jo Bloggs', url: 'https://x.com/other' } };
  const row = { outletId: 'x', criticName: 'Jo Bloggs', url: 'https://x.com/review' };
  assert.deepEqual([...matchPublishedFiles([sib, pub], [row]).keys()], ['a.json']);
  assert.deepEqual([...matchPublishedFiles([sib, { ...pub, data: { criticName: 'Jo Bloggs' } }], [{ ...row, url: null }]).keys()], []);
});

test('run overlap is null when the shorter text is too short to judge', () => {
  assert.equal(runOverlap(sixWordRuns('a few words only here now'), sixWordRuns(article)), null);
});

test('detect-syndicated-duplicates.js runs this pass on published files only', () => {
  const src = fs.readFileSync(new URL('../../scripts/detect-syndicated-duplicates.js', import.meta.url), 'utf8');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'same-text-'));
  try {
    const { spawnSync } = require('node:child_process');
    const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
    const scripts = path.join(root, 'scripts');
    const show = path.join(root, 'data/review-texts/demo-2026');
    fs.mkdirSync(scripts); fs.mkdirSync(show, { recursive: true });
    fs.symlinkSync(path.join(repo, 'scripts/lib'), path.join(scripts, 'lib'));
    fs.writeFileSync(path.join(scripts, 'detect-syndicated-duplicates.js'), src);
    const story = Array.from({ length: 400 }, (_, i) => `the production holds scene${i} together`).join(' ');
    const mk = (o, c, t) => ({ showId: 'demo-2026', outletId: o, outlet: o, criticName: c, url: `https://${o}.example/demo`, fullText: t, assignedScore: 70, llmScore: { score: 70 }, contentTier: 'complete' });
    const recs = [mk('newsbreak', null, `${story} ${words('menu', 2500)}`), mk('broadwayworld', 'Mary Lincer', story), mk('unpublished', 'Mary Lincer', story)];
    for (const r of recs) fs.writeFileSync(path.join(show, `${r.outletId}--x.json`), JSON.stringify(r));
    fs.writeFileSync(path.join(root, 'data/shows.json'), JSON.stringify({ shows: [{ id: 'demo-2026', title: 'Demo', category: 'regional', openingDate: '2026-05-01' }] }));
    fs.writeFileSync(path.join(root, 'data/reviews.json'), JSON.stringify({ reviews: recs.slice(0, 2).map((r) => ({ showId: r.showId, outletId: r.outletId, criticName: r.criticName, url: r.url, assignedScore: 70 })) }));
    const run = spawnSync(process.execPath, [path.join(scripts, 'detect-syndicated-duplicates.js')], { encoding: 'utf8', env: { ...process.env, SHOWS_JSON_PATH: path.join(root, 'data/shows.json') } });
    assert.equal(run.status, 0, run.stderr);
    const read = (o) => JSON.parse(fs.readFileSync(path.join(show, `${o}--x.json`), 'utf8'));
    assert.equal(read('newsbreak').isSyndicatedDuplicate, true, run.stdout);
    assert.equal(read('newsbreak').syndicatedPrimaryFile, 'demo-2026/broadwayworld--x.json');
    assert.equal(read('newsbreak').syndicationMethod, 'same-text');
    assert.notEqual(read('broadwayworld').isSyndicatedDuplicate, true);
    assert.notEqual(read('unpublished').isSyndicatedDuplicate, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
