// BRO-9657: auto-draft of missing productions from failing orphan clusters. Requires the real functions (CLAUDE.md §15).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const D = require('./orphan-auto-draft.js');

const NOW = Date.parse('2026-12-21');
const ms = (d) => Date.parse(d);
// Shape of the real BRO-9657 case: 3 Dec 2026 Chicago reviews parked on the 2025 Lifeline run.
const host = { id: 'jacob-marleys-christmas-carol-regional-2025', title: "Jacob Marley's Christmas Carol", venue: 'Lifeline Theatre, Chicago, IL', category: 'regional', market: 'regional', type: 'play', openingDate: '2025-12-05', closingDate: '2025-12-21' };
const cluster = { title: host.title, firstMs: ms('2026-12-02'), lastMs: ms('2026-12-15') };
const evidence = [
  { url: 'https://chicagoreader.com/performing-arts/theater/theater-review/jacob-marleys-christmas-carol-lifeline-theatre-2026/', text: '' },
  { url: 'https://www.chicagotheatrereview.com/2026/12/masterful-storytelling/', text: 'at Lifeline Theatre in Rogers Park' },
  { url: 'https://thirdcoastreview.com/stages/2026/12/07/review-lifeline-theatre-jacob-marleys-christmas-carol', text: '' },
];

test('return engagement: same venue, category and market as the host, new year id, priorRunOf, estimated dates', () => {
  const d = D.returnEngagementDraft(cluster, [host], evidence, new Set([host.id]), NOW);
  assert.equal(d.kind, 'return-engagement');
  assert.equal(d.spec.id, 'jacob-marleys-christmas-carol-regional-2026');
  assert.equal(d.spec.venue, host.venue);
  assert.equal(d.spec.market, 'regional');
  assert.equal(d.spec.category, 'regional');
  assert.equal(d.spec.priorRunOf, host.id);
  assert.equal(d.spec.openingDate, '2026-12-02');
  assert.equal(d.spec.closingDate, null, 'last review 6 days ago: run may still be on');
  assert.equal(d.spec.openingDateSource, 'orphan-review-dates-estimate');
});

test('return engagement needs the venue named in at least half the reviews, and a free id', () => {
  const noVenue = evidence.map((e) => ({ url: 'https://x.example/review', text: 'a fine show' }));
  assert.equal(D.returnEngagementDraft(cluster, [host], noVenue, new Set(), NOW), null);
  const taken = new Set(['jacob-marleys-christmas-carol-regional-2026']);
  assert.equal(D.returnEngagementDraft(cluster, [host], evidence, taken, NOW).spec.id, 'jacob-marleys-christmas-carol-regional-2026-2');
  const old = { ...cluster, firstMs: ms('2025-02-01'), lastMs: ms('2025-03-01') };
  assert.equal(D.returnEngagementDraft(old, [host], evidence, new Set(), NOW).spec.closingDate, '2025-03-01');
});

test('playbill draft must cover every review date and come from a market this drafter adds', () => {
  const v = (dates, market = 'Off-Broadway') => ({ result: 'mismatch', playbillUrl: 'https://playbill.com/production/x', parsed: { titleParse: { market, venue: 'Daryl Roth Theatre', year: 2026 }, dates } });
  const mid = { title: 'Midnight', firstMs: ms('2026-06-18'), lastMs: ms('2026-08-04') };
  // Real past case: Playbill run opens 2026-10-15, reviews Jun-Aug were announcements -> refuse.
  assert.match(D.playbillDraft(mid, v({ firstPreview: '2026-09-20', openingDate: '2026-10-15', closingDate: '2027-01-03' }), new Set(), NOW).refuse, /does not cover/);
  const ok = D.playbillDraft(mid, v({ firstPreview: '2026-06-01', openingDate: '2026-06-15', closingDate: '2026-08-30' }), new Set(), NOW);
  assert.equal(ok.spec.id, 'midnight-off-broadway-2026');
  assert.equal(ok.spec.market, 'broadway');
  assert.equal(ok.spec.category, 'off-broadway');
  assert.match(D.playbillDraft(mid, v({ openingDate: '2026-06-15' }, 'Regional'), new Set(), NOW).refuse, /market/);
  assert.match(D.playbillDraft(mid, { result: 'no-playbill-url', playbillUrl: null, parsed: null }, new Set(), NOW).refuse, /no Playbill page/);
});

test('only a validate-show-venue match is added without a vote', () => {
  assert.equal(D.validationDecision({ result: 'match' }), 'add');
  for (const r of ['mismatch', 'no-playbill-url', 'venue-unverified', 'fetch-error', 'exempt-no-playbill']) assert.equal(D.validationDecision({ result: r }), 'hold');
  assert.equal(D.validationDecision(null), 'hold');
});

test('held drafts settle by vote: full-panel new-run adds only a return engagement; not-production parks; else retry then park', () => {
  const v = (...xs) => xs.map((verdict, i) => ({ model: `m${i}`, verdict }));
  assert.equal(D.settleHeld({}, v('new-run', 'new-run', 'new-run'), { canAdd: true, now: NOW }).outcome, 'add');
  // No real venue (no host named): never added, however the models vote.
  assert.equal(D.settleHeld({}, v('new-run', 'new-run', 'new-run'), { canAdd: false, now: NOW }).outcome, 'held');
  // Two agreeing models are not a full panel for an add (The Bridge: 2 x new-run, really an Edinburgh run).
  assert.equal(D.settleHeld({}, v('new-run', 'new-run'), { canAdd: true, now: NOW }).outcome, 'held');
  assert.equal(D.settleHeld({}, v('not-production', 'not-production'), { canAdd: true, now: NOW }).outcome, 'c');
  const split = D.settleHeld({ tries: 1 }, v('new-run', 'not-production'), { canAdd: true, now: NOW });
  assert.deepEqual([split.outcome, split.tries], ['held', 2]);
  assert.ok(Date.parse(split.nextTryAfter) > NOW);
  assert.equal(D.settleHeld({ tries: 2 }, v('unsure', 'new-run'), { canAdd: true, now: NOW }).outcome, 'parked-no-source');
  // A round with fewer than 2 answers (outage) is not counted.
  assert.equal(D.settleHeld({ tries: 2 }, v(null, 'new-run', null), { canAdd: true, now: NOW }).tries, 2);
});

test('parseVote reads only the allowed verdicts', () => {
  assert.equal(D.parseVote('{"verdict":"new-run","why":"x"}'), 'new-run');
  assert.equal(D.parseVote('Sure! {"verdict":"not-production"}'), 'not-production');
  assert.equal(D.parseVote('{"verdict":"yes"}'), null);
  assert.equal(D.parseVote('no json'), null);
});

test('pendingClusters skips settled rows and held rows before their retry date', () => {
  const p = (key, proposedId) => ({ key, proposedId });
  const props = [p('a|broadway', 'a-2026'), p('b|broadway', 'b-2026'), p('c|west-end', 'c-west-end-2026'), p('d|broadway', 'd-2026'), p('z|broadway', 'z-2026')];
  const rows = [
    { proposedId: 'b-2026', status: 'c' },
    { clusterKey: 'c|west-end', status: D.HELD_STATUS, nextTryAfter: '2027-01-01T00:00:00Z' },
    { clusterKey: 'd|broadway', status: D.HELD_STATUS, nextTryAfter: '2026-12-01T00:00:00Z' },
  ];
  assert.deepEqual(D.pendingClusters(props, ['a|broadway', 'b|broadway', 'c|west-end', 'd|broadway'], rows, NOW).map((x) => x.key), ['a|broadway', 'd|broadway']);
});

test('absorbBaselineKey adds only that key and never shrinks it', () => {
  assert.deepEqual(D.absorbBaselineKey({ x: 4 }, 'y|broadway', 3), { x: 4, 'y|broadway': 3 });
  assert.deepEqual(D.absorbBaselineKey({ x: 4 }, 'x', 2), { x: 4 });
});

test('apply-orphan-production --add keeps a regional market and priorRunOf (was forced to broadway)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oad-'));
  const showsFile = path.join(dir, 'shows.json');
  fs.writeFileSync(showsFile, JSON.stringify({ shows: [{ ...host, slug: 'jacob-marleys-christmas-carol-regional' }] }, null, 2));
  const d = D.returnEngagementDraft(cluster, [host], evidence, new Set([host.id]), NOW);
  const specFile = path.join(dir, 'spec.json');
  fs.writeFileSync(specFile, JSON.stringify([{ ...d.spec, discoverySource: 'orphan-auto-draft-bro-9657' }]));
  const r = spawnSync(process.execPath, [path.join(import.meta.dirname, '..', 'apply-orphan-production.js'), specFile, '--add'], { env: { ...process.env, SHOWS_FILE: showsFile }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const added = JSON.parse(fs.readFileSync(showsFile, 'utf8')).shows.find((s) => s.id === d.spec.id);
  assert.equal(added.market, 'regional');
  assert.equal(added.category, 'regional');
  assert.equal(added.priorRunOf, host.id);
  assert.equal(added.provisional, true);
  assert.equal(added.discoverySource, 'orphan-auto-draft-bro-9657');
});
