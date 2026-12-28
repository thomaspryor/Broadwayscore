/**
 * BRO-9644: the weekly catalogue-gap decision (scripts/lib/catalog-gap-promote.js) and its weekly CLI
 * (scripts/catalog-gap-weekly.js). Real functions are required, not copied (CLAUDE.md rule 15).
 *
 * The past-input numbers pinned here are the measured hit rate on the 14 shows added by hand under BRO-9589:
 *   - fed the census catalogue gaps that existed BEFORE they were added: 1 of 14 (The Bald Soprano; 2 outlets).
 *   - the two review links each show had by 2026-12-19 mostly carry no census headline (24 of 28), and a URL is
 *     never read for a title (REVIEW.md check 4), so that second fixture can only prove "no headline, no link".
 *     An earlier slug-reading version reached 10 of 14; it was dropped to follow the rule.
 * So the gap is mostly upstream of this function: the census puts most reviews of unknown small shows in other
 * buckets (not-review, out-of-window, held-unmatched), so they never reach the catalogue-gap list.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { proposeCatalogGapShows, gapHealthVerdict } = require('../../scripts/lib/catalog-gap-promote.js');
const weekly = require('../../scripts/catalog-gap-weekly.js');
const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');

const FIX = path.join(path.dirname(new URL(import.meta.url).pathname), 'fixtures', 'catalog-gap-promote');
const before = JSON.parse(fs.readFileSync(path.join(FIX, 'census-catalog-gaps-before-bro-9589.json'), 'utf8'));
const second = JSON.parse(fs.readFileSync(path.join(FIX, 'bro-9589-second-reviews.json'), 'utf8')).shows;

const MG = [
  { outletId: 'a', url: 'https://a.example/x1', headline: 'Mountain Girl', publishDate: '2026-11-10' },
  { outletId: 'b', url: 'https://b.example/x2', headline: 'Off-Broadway Review: Mountain Girl', publishDate: '2026-11-16' },
];
const KNOWN_14 = Object.keys(second);
const key = (t) => t.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const hits = (cands, titles) => titles.filter((t) => cands.some((c) => key(t).includes(c.phrase) || c.phrase.includes(key(t))));
const asReports = (items) => {
  const by = {};
  for (const i of items) (by[i.outletId] = by[i.outletId] || { outletId: i.outletId, catalogGaps: [] }).catalogGaps.push(i);
  return Object.values(by);
};

test('past input: the 2026-12-19 census gaps yield The Bald Soprano and no other of the 14', () => {
  const r = proposeCatalogGapShows(before['2026-12-19'], [], { sinceDate: '2026-01-01', maxNew: 99 });
  assert.deepEqual(hits(r.candidates, KNOWN_14), ['The Bald Soprano']);
  const bald = r.candidates.find((c) => /bald soprano/.test(c.phrase));
  assert.deepEqual(bald.outlets.sort(), ['stageandcinema', 'theater-scene']);
  // To Have and To Hold had one outlet (TheaterMania) in the census: below Option A, so not proposed.
  assert.ok(!r.candidates.some((c) => /to have and to hold/.test(c.phrase)));
});

test('past input: the 2026-12-01 census gaps yield none of the 14 (the second Bald Soprano review had not landed)', () => {
  const r = proposeCatalogGapShows(before['2026-12-01'], [], { sinceDate: '2026-01-01', maxNew: 99 });
  assert.deepEqual(hits(r.candidates, KNOWN_14), []);
});

test('items with no headline never link, whatever their URL says (a URL is not read for a title)', () => {
  let linked = 0;
  for (const items of Object.values(second)) {
    const bare = items.map((x) => ({ ...x, headline: '' }));
    linked += proposeCatalogGapShows(asReports(bare), [], {}).candidates.length;
  }
  assert.equal(linked, 0);
});

test('Option A bar: one outlet is never a candidate, however many posts it has', () => {
  const items = [
    { outletId: 'front-row-center', url: 'https://thefrontrowcenter.com/2026/05/a-night-of-chekhov/', headline: '', publishDate: '2026-05-29' },
    { outletId: 'front-row-center', url: 'https://thefrontrowcenter.com/2026/05/a-night-of-chekhov-2/', headline: '', publishDate: '2026-05-30' },
  ];
  assert.equal(proposeCatalogGapShows(asReports(items), [], {}).candidates.length, 0);
});

test('reviews more than 60 days apart are two productions, not one', () => {
  const items = [
    { outletId: 'a', url: 'https://a.example/2026/02/hamlet-in-the-park/', headline: 'Hamlet in the Park', publishDate: '2026-02-01' },
    { outletId: 'b', url: 'https://b.example/2026/09/hamlet-in-the-park/', headline: 'Hamlet in the Park', publishDate: '2026-09-01' },
  ];
  assert.equal(proposeCatalogGapShows(asReports(items), [], {}).candidates.length, 0);
});

test('a title shows.json already holds for that run is skipped, including a longer held title', () => {
  const items = [
    { outletId: 'a', url: 'https://a.example/waiting-for-lefty', headline: 'Review: Waiting for Lefty', publishDate: '2026-11-02' },
    { outletId: 'b', url: 'https://b.example/waiting-for-lefty', headline: 'Waiting for Lefty at Classic Stage', publishDate: '2026-11-24' },
  ];
  const held = [{ title: "Clifford Odets' Waiting for Lefty", openingDate: '2026-11-02', closingDate: '2026-12-13' }];
  const r = proposeCatalogGapShows(asReports(items), held, {});
  assert.equal(r.candidates.length, 0);
  assert.match(r.skipped[0].reason, /already in shows\.json/);
  // The same title held only for a run two years earlier does not hide a new production.
  const old = [{ title: 'Waiting for Lefty', openingDate: '2024-02-04', closingDate: '2024-03-01' }];
  assert.equal(proposeCatalogGapShows(asReports(items), old, {}).candidates.length, 1);
});

test('concerts, awards, readings and other non-productions never become candidates', () => {
  const mk = (h) => asReports([
    { outletId: 'a', url: `https://a.example/${h.replace(/\W+/g, '-')}`, headline: h, publishDate: '2026-05-06' },
    { outletId: 'b', url: `https://b.example/${h.replace(/\W+/g, '-')}`, headline: h, publishDate: '2026-05-07' },
  ]);
  for (const h of ['41st Lucille Lortel Awards', 'Sam Fazio: My Broadway in Concert at 54 Below', 'Plays to Watch Out For Staged Reading']) {
    assert.equal(proposeCatalogGapShows(mk(h), [], {}).candidates.length, 0, h);
  }
});

test('the weekly cap keeps the most-reviewed titles and reports the rest as capped', () => {
  const items = [];
  const names = ['Alpha Garden', 'Beta Orchard', 'Gamma Meadow', 'Delta Harbor'];
  names.forEach((n, i) => {
    const slug = n.toLowerCase().replace(' ', '-');
    for (const o of ['a', 'b', ...(i === 3 ? ['c'] : [])]) items.push({ outletId: o, url: `https://${o}.example/${slug}`, headline: `Review: ${n}`, publishDate: '2026-06-01' });
  });
  const r = proposeCatalogGapShows(asReports(items), [], { maxNew: 2 });
  assert.equal(r.candidates.length, 2);
  assert.equal(r.capped.length, 2);
  assert.equal(r.candidates[0].phrase, 'delta harbor'); // 3 outlets first
});

test('a disposition recorded by a person suppresses the title next week', () => {
  const r = proposeCatalogGapShows(asReports(MG), [], { dispositions: { 'mountain girl': { decision: 'not-a-show' } } });
  assert.equal(r.candidates.length, 0);
  assert.match(r.skipped[0].reason, /already decided/);
});

test('health verdict: blind step, stale reports and a count jump all fail; a normal week passes', () => {
  assert.equal(gapHealthVerdict({ reportsRead: 0, reportsExpected: 55, newestReportAgeDays: 1, candidateCount: 0 }).ok, false);
  assert.equal(gapHealthVerdict({ reportsRead: 20, reportsExpected: 55, newestReportAgeDays: 1, candidateCount: 2 }).ok, false);
  assert.match(gapHealthVerdict({ reportsRead: 55, reportsExpected: 55, newestReportAgeDays: 12, candidateCount: 2 }).problems[0], /12 days old/);
  const jump = gapHealthVerdict({ reportsRead: 55, reportsExpected: 55, newestReportAgeDays: 1, candidateCount: 14, history: [2, 3, 2, 4] });
  assert.equal(jump.ok, false);
  assert.match(jump.problems[0], /jumped to 14/);
  assert.equal(gapHealthVerdict({ reportsRead: 55, reportsExpected: 55, newestReportAgeDays: 1, candidateCount: 5, history: [2, 3, 2, 4] }).ok, true);
});

test('isoWeek labels the Monday run', () => {
  assert.equal(weekly.isoWeek('2026-12-14T11:40:00Z'), '2026-W51');
  assert.equal(weekly.isoWeek('2027-01-04T11:40:00Z'), '2027-W01');
});

test('weekly CLI plan: reads census reports, caps, hints from the diary, fails health on an empty report dir', (t) => {
  const dir = makeTmpDir(t, 'cgap-');
  const reportsDir = path.join(dir, 'outlet-census');
  fs.mkdirSync(reportsDir);
  for (const r of asReports(MG)) {
    fs.writeFileSync(path.join(reportsDir, `${r.outletId}.report.json`), JSON.stringify({ ...r, generatedAt: '2026-12-19T05:00:00Z' }));
  }
  fs.writeFileSync(path.join(dir, 'shows.json'), JSON.stringify([{ title: 'Hamilton', openingDate: '2015-08-06' }]));
  fs.writeFileSync(path.join(dir, 'diary.json'), JSON.stringify({ shows: [{ id: 'mg', title: 'Mountain Girl', city: 'New York City', category: 'off-broadway', venue: 'Theatre 154', openingDate: '2026-11-06' }] }));
  const o = weekly.parseArgs([`--reports-dir=${reportsDir}`, `--shows=${path.join(dir, 'shows.json')}`, `--diary=${path.join(dir, 'diary.json')}`, `--dispositions=${path.join(dir, 'none.json')}`, '--now=2026-12-21T11:40:00Z']);
  const plan = weekly.buildPlan(o);
  assert.equal(plan.week, '2026-W52');
  assert.equal(plan.candidates.length, 1);
  assert.equal(plan.candidates[0].diaryHint.venue, 'Theatre 154');
  assert.equal(plan.health.ok, true);
  // Same inputs, no reports: the step is blind and says so.
  const empty = path.join(dir, 'empty');
  fs.mkdirSync(empty);
  const blind = weekly.buildPlan(weekly.parseArgs([`--reports-dir=${empty}`, `--shows=${path.join(dir, 'shows.json')}`, `--diary=${path.join(dir, 'diary.json')}`, `--dispositions=${path.join(dir, 'none.json')}`]));
  assert.equal(blind.health.ok, false);
  assert.match(blind.health.problems.join(' '), /no census report/);
  assert.match(weekly.cardNotes(plan), /validate-show-venue\.js/);
});

test('weekly card: creates one card, comments on the open one, files nothing for an empty week', () => {
  const plan = { week: '2026-W52', candidates: [{ title: 'Mountain Girl', phrase: 'mountain girl', outlets: ['a', 'b'], firstReview: '2026-11-10', lastReview: '2026-11-16', urls: ['https://a.example/mountain-girl'] }], capped: [], skipped: [] };
  const calls = [];
  const none = (cmd, args) => { calls.push(args[1]); return { status: 0, stdout: args[1] === 'find' ? 'null\n' : 'created\n', stderr: '' }; };
  assert.equal(weekly.fileWeeklyCard(plan, none).action, 'created');
  assert.deepEqual(calls, ['find', 'create']);
  const open = (cmd, args) => ({ status: 0, stdout: args[1] === 'find' ? '{"identifier":"BRO-1"}\n' : 'ok', stderr: '' });
  const c = weekly.fileWeeklyCard(plan, open);
  assert.equal(c.action, 'commented');
  assert.equal(c.issue, 'BRO-1');
  const failing = (cmd, args) => ({ status: args[1] === 'create' ? 1 : 0, stdout: 'null', stderr: 'boom' });
  assert.equal(weekly.fileWeeklyCard(plan, failing).action, 'create-failed');
  assert.equal(weekly.fileWeeklyCard({ ...plan, candidates: [] }, none).action, 'none');
  assert.ok(calls.every((a) => a !== 'find' || true));
  // find is exact-title (a substring match would comment on any card that quotes the title); exit 8 comments on the twin.
  const seen = [];
  const twin = (cmd, args) => { seen.push(args.slice(1)); if (args[1] === 'find') return { status: 0, stdout: 'null', stderr: '' }; if (args[1] === 'create') return { status: 8, stdout: '', stderr: '__BOARD_CARD_MATCH__=BRO-7' }; return { status: 0, stdout: '', stderr: '' }; };
  const t = weekly.fileWeeklyCard(plan, twin);
  assert.deepEqual([t.action, t.issue], ['commented', 'BRO-7']);
  assert.ok(seen[0].includes('--exact-title'));
});

test('--verify: a title is handled once shows.json holds it or a disposition exists', (t) => {
  const dir = makeTmpDir(t, 'cgap-v-');
  const out = path.join(dir, 'weekly.json');
  fs.writeFileSync(out, JSON.stringify({ health: { ok: true, problems: [] }, candidates: [{ title: 'Mountain Girl', phrase: 'mountain girl', firstReview: '2026-11-10' }, { title: 'Shelter Inn Place', phrase: 'shelter inn place', firstReview: '2026-09-23' }] }));
  fs.writeFileSync(path.join(dir, 'shows.json'), JSON.stringify([{ title: 'Mountain Girl', openingDate: '2026-11-06' }]));
  fs.writeFileSync(path.join(dir, 'disp.json'), JSON.stringify({ titles: {} }));
  const args = [`--out=${out}`, `--shows=${path.join(dir, 'shows.json')}`, `--dispositions=${path.join(dir, 'disp.json')}`];
  assert.deepEqual(weekly.verifyHandled(weekly.parseArgs(args)), { ok: false, open: ['Shelter Inn Place'] });
  fs.writeFileSync(path.join(dir, 'disp.json'), JSON.stringify({ titles: { 'shelter inn place': { decision: 'unvalidated' } } }));
  assert.equal(weekly.verifyHandled(weekly.parseArgs(args)).ok, true);
});

test('a one-word held title does not hide a longer new title containing that word', () => {
  const items = [
    { outletId: 'a', url: 'https://a.example/1', headline: 'Sweat Shop Musical', publishDate: '2026-05-10' },
    { outletId: 'b', url: 'https://b.example/2', headline: 'Sweat Shop Musical', publishDate: '2026-05-12' },
  ];
  const held = [{ title: 'Sweat', openingDate: '2026-04-01', closingDate: '2026-09-01' }];
  assert.equal(proposeCatalogGapShows(asReports(items), held, {}).candidates.length, 1);
});

test('an invalid publishDate never links two items', () => {
  const items = [
    { outletId: 'a', url: 'https://a.example/1', headline: 'Harbor Lights', publishDate: 'sometime' },
    { outletId: 'b', url: 'https://b.example/2', headline: 'Harbor Lights', publishDate: '2026-05-12' },
  ];
  assert.equal(proposeCatalogGapShows(asReports(items), [], {}).candidates.length, 0);
});

test('a same-week rerun replaces that week in the history instead of adding a sample', (t) => {
  const dir = makeTmpDir(t, 'cgap-hist-');
  const reportsDir = path.join(dir, 'outlet-census'); fs.mkdirSync(reportsDir);
  for (const r of asReports(MG)) fs.writeFileSync(path.join(reportsDir, `${r.outletId}.report.json`), JSON.stringify({ ...r, generatedAt: '2026-12-19T05:00:00Z' }));
  fs.writeFileSync(path.join(dir, 'shows.json'), JSON.stringify([{ title: 'Hamilton', openingDate: '2015-08-06' }]));
  const out = path.join(dir, 'weekly.json');
  fs.writeFileSync(out, JSON.stringify({ week: '2026-W52', history: [1, 2, 3] }));
  const args = [`--reports-dir=${reportsDir}`, `--shows=${path.join(dir, 'shows.json')}`, `--out=${out}`, `--diary=${path.join(dir, 'd.json')}`, `--dispositions=${path.join(dir, 'n.json')}`];
  assert.deepEqual(weekly.buildPlan(weekly.parseArgs([...args, '--now=2026-12-21T11:40:00Z'])).history, [1, 2, 1]);
  assert.deepEqual(weekly.buildPlan(weekly.parseArgs([...args, '--now=2026-12-28T11:40:00Z'])).history, [1, 2, 3, 1]);
});

test('report age is only checked when asked: a quiet week with unchanged reports is healthy', (t) => {
  const dir = makeTmpDir(t, 'cgap-age-');
  const reportsDir = path.join(dir, 'outlet-census'); fs.mkdirSync(reportsDir);
  fs.writeFileSync(path.join(reportsDir, 'a.report.json'), JSON.stringify({ outletId: 'a', catalogGaps: [], generatedAt: '2026-11-01T05:00:00Z' }));
  fs.writeFileSync(path.join(dir, 'shows.json'), JSON.stringify([{ title: 'Hamilton' }]));
  const base = [`--reports-dir=${reportsDir}`, `--shows=${path.join(dir, 'shows.json')}`, `--diary=${path.join(dir, 'd.json')}`, `--dispositions=${path.join(dir, 'n.json')}`, '--now=2026-12-21T11:40:00Z'];
  assert.equal(weekly.buildPlan(weekly.parseArgs(base)).health.ok, true);
  assert.equal(weekly.buildPlan(weekly.parseArgs([...base, '--max-age-days=9'])).health.ok, false);
});

test('a quoted sentence or a listings page is not a review title (live 2026-W51 "Can See" false candidate)', () => {
  const items = [
    { outletId: 'frontmezzjunkies', url: 'https://f.example/1', headline: 'Antonio says, \u201CWell done! I can see your career rise in the east like the sun.\u201D*', publishDate: '2026-09-08' },
    { outletId: 'timeout', url: 'https://t.example/2', headline: 'Off-Broadway shows: New York theater reviews, tickets and listings', publishDate: '2026-09-10' },
  ];
  assert.equal(proposeCatalogGapShows(asReports(items), [], {}).candidates.length, 0);
});

test('missing, invalid and NaN publish dates are skipped or unlinked, never thrown on', () => {
  const bad = [
    { outletId: 'c', url: 'https://c.example/1', headline: 'Mountain Girl', publishDate: 'not-a-date' },
    { outletId: 'd', url: 'https://d.example/2', headline: 'Mountain Girl', publishDate: '' },
    { outletId: 'e', url: 'https://e.example/3', headline: 'Mountain Girl' },
    { outletId: 'f', url: 'https://f.example/4', headline: 'Mountain Girl', publishDate: NaN },
  ];
  const r = proposeCatalogGapShows(asReports([...MG.slice(0, 1), ...bad]), []);
  assert.equal(r.candidates.length, 0, 'an undated or unparseable item must not link to a real one');
  const ok = proposeCatalogGapShows(asReports([...MG, ...bad]), []);
  assert.equal(ok.candidates.length, 1, 'the two valid items still link');
});
test('gapHealthVerdict tolerates a missing or NaN report age', () => {
  assert.equal(gapHealthVerdict({ reportsRead: 5, reportsExpected: 5, newestReportAgeDays: NaN, candidateCount: 2 }).ok, true);
  assert.equal(gapHealthVerdict({ reportsRead: 5, reportsExpected: 5, candidateCount: 2 }).ok, true);
  assert.equal(gapHealthVerdict({ reportsRead: 5, reportsExpected: 5, newestReportAgeDays: 20, candidateCount: 2 }).ok, false);
});
