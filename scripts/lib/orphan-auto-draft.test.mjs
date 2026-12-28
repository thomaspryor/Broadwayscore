// BRO-9657: auto-draft of missing productions from failing orphan clusters. Requires the real functions (CLAUDE.md §15).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { makeTmpDir } = require('./tmpdir-for-tests.js');
const D = require('./orphan-auto-draft.js');

const NOW = Date.parse('2026-12-21');
const ms = (d) => Date.parse(d);
// Shape of the real BRO-9657 case: 3 Dec 2026 Chicago reviews parked on the 2025 Lifeline run.
const host = { id: 'jacob-marleys-christmas-carol-regional-2025', title: "Jacob Marley's Christmas Carol", venue: 'Lifeline Theatre, Chicago, IL', category: 'regional', market: 'regional', type: 'play', openingDate: '2025-12-05', closingDate: '2025-12-21' };
const cluster = { title: host.title, market: 'broadway', firstMs: ms('2026-12-02'), lastMs: ms('2026-12-15') };
// Evidence = outlet + headline/first ~800 chars of the review text (all 3 real files name Lifeline near the top).
// URLs carry no weight (CLAUDE.md 3), so these do not name the venue.
const evidence = [
  { outlet: 'Chicago Reader', url: 'https://chicagoreader.com/r1/', text: "Lifeline Theatre's Jacob Marley's Christmas Carol returns" },
  { outlet: 'Chicago Theatre Review', url: 'https://www.chicagotheatrereview.com/2026/12/masterful-storytelling/', text: 'at Lifeline Theatre in Rogers Park' },
  { outlet: 'Third Coast Review', url: 'https://thirdcoastreview.com/r3', text: 'a holiday staple at Lifeline Theatre' },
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
  const mid = { title: 'Midnight', market: 'broadway', firstMs: ms('2026-06-18'), lastMs: ms('2026-08-04') };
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
  const p = (key, proposedId) => ({ id: `${key}|2026-01`, key, proposedId });
  const props = [p('a|broadway', 'a-2026'), p('b|broadway', 'b-2026'), p('c|west-end', 'c-west-end-2026'), p('d|broadway', 'd-2026'), p('z|broadway', 'z-2026')];
  const rows = [
    { proposedId: 'b-2026', status: 'c' }, // an older hand-written row: matched by proposed id
    { clusterId: 'c|west-end|2026-01', status: D.HELD_STATUS, nextTryAfter: '2027-01-01T00:00:00Z' },
    { clusterId: 'd|broadway|2026-01', status: D.HELD_STATUS, nextTryAfter: '2026-12-01T00:00:00Z' },
  ];
  assert.deepEqual(D.pendingClusters(props, ['a|broadway', 'b|broadway', 'c|west-end', 'd|broadway'], rows, NOW).map((x) => x.key), ['a|broadway', 'd|broadway']);
});

test('absorbBaselineKey adds only that key and never shrinks it', () => {
  assert.deepEqual(D.absorbBaselineKey({ x: 4 }, 'y|broadway', 3), { x: 4, 'y|broadway': 3 });
  assert.deepEqual(D.absorbBaselineKey({ x: 4 }, 'x', 2), { x: 4 });
});

test('apply-orphan-production --add keeps a regional market and priorRunOf (was forced to broadway)', (t) => {
  const dir = makeTmpDir(t, 'oad-');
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

// ---- Review fixes (FIX-FIRST on e5ed5019d) ----

test('venueNeedle drops generic words: "Public Theater" and "New York Theatre Workshop" give no loose needle', () => {
  assert.equal(D.venueNeedle('The Public Theater'), null);
  assert.equal(D.venueNeedle('Second Stage Theater'), null);
  assert.equal(D.venueNeedle('New York City Center'), null);
  assert.equal(D.venueNeedle('New York Theatre Workshop'), 'workshop');
  assert.equal(D.venueNeedle('Lifeline Theatre, Chicago, IL'), 'lifeline');
  assert.equal(D.venueNeedle('Daryl Roth Theatre'), 'daryl roth');
  assert.equal(D.venueNeedle('Ars Nova'), 'ars nova');
  assert.equal(D.venueNeedle('Arc'), null, 'shorter than 6 letters');
});

test('hasNeedle is a whole-word match', () => {
  assert.ok(D.hasNeedle('https://x.com/review-lifeline-theatre-2026/', 'lifeline'));
  assert.ok(!D.hasNeedle('https://x.com/lifelines-of-a-city/', 'lifeline'));
  assert.ok(!D.hasNeedle('https://x.com/pipeline-review/', 'pipeline-x'));
});

test('return engagement: "public" / "new york" in text never makes one, and a URL naming the venue does not count', () => {
  const pub = { ...host, id: 'hamlet-2024', title: 'Hamlet', venue: 'The Public Theater', category: 'off-broadway', market: 'broadway' };
  const c = { title: 'Hamlet', market: 'broadway', firstMs: ms('2026-06-01'), lastMs: ms('2026-06-20') };
  const ev = [1, 2, 3].map((i) => ({ outlet: 'News', url: `https://news.example/public-theater-review-${i}`, text: 'the public loved it in new york' }));
  assert.equal(D.returnEngagementDraft(c, [pub], ev, new Set(), NOW), null, 'no needle for The Public Theater');
  const nytw = { ...pub, venue: 'New York Theatre Workshop' };
  assert.equal(D.returnEngagementDraft(c, [nytw], ev, new Set(), NOW), null, '"new york" in text is not the venue');
  // CLAUDE.md 3: the venue only in the URL slug is not evidence.
  const urlOnly = evidence.map((e) => ({ outlet: e.outlet, url: 'https://x.example/lifeline-theatre-review', text: 'a fine holiday show' }));
  assert.equal(D.returnEngagementDraft(cluster, [host], urlOnly, new Set(), NOW), null);
  // Named in the outlet counts (a venue's own house magazine, say).
  const byOutlet = evidence.map(() => ({ outlet: 'Lifeline Theatre Blog', text: 'a fine holiday show' }));
  assert.ok(D.returnEngagementDraft(cluster, [host], byOutlet, new Set(), NOW));
});

test('playbill draft must match the cluster market (a West End cluster never takes a Broadway page)', () => {
  const v = { result: 'mismatch', playbillUrl: 'https://playbill.com/production/x', parsed: { titleParse: { market: 'Broadway', venue: 'Booth Theatre', year: 2026 }, dates: { openingDate: '2026-04-01' } } };
  const we = { title: 'Some Play', market: 'west-end', firstMs: ms('2026-04-10'), lastMs: ms('2026-04-20') };
  assert.match(D.playbillDraft(we, v, new Set(), NOW).refuse, /does not match the cluster market west-end/);
  assert.match(D.playbillDraft({ ...we, market: undefined }, v, new Set(), NOW).refuse, /unknown/);
  assert.equal(D.playbillDraft({ ...we, market: 'broadway' }, v, new Set(), NOW).spec.category, 'broadway');
});

test('two runs of one title (same key) are separate clusters; the key is absorbed only once both settle, at the remaining total', () => {
  const a = { id: 'medea|west-end|2025-02', key: 'medea|west-end', proposedId: 'medea-west-end-2025', reviewCount: 4 };
  const b = { id: 'medea|west-end|2026-03', key: 'medea|west-end', proposedId: 'medea-west-end-2026', reviewCount: 3 };
  assert.deepEqual(D.pendingClusters([a, b], [a.key], [], NOW).map((x) => x.id), [a.id, b.id], 'second cluster under the key is not dropped');
  const rows = [{ clusterId: a.id, status: 'c' }];
  assert.deepEqual(D.pendingClusters([a, b], [a.key], rows, NOW).map((x) => x.id), [b.id]);
  assert.equal(D.baselineTotalForKey([a, b], a.key, rows), null, 'b still open: do not absorb (would silence b)');
  rows.push({ clusterId: b.id, status: 'parked-no-source' });
  assert.equal(D.baselineTotalForKey([a, b], a.key, rows), 7, 'the gate total for the key, not one cluster');
  rows[1].status = 'a-auto-drafted';
  assert.equal(D.baselineTotalForKey([a, b], a.key, rows), 4, 'a drafted cluster leaves the key total (its reviews are covered)');
});

test('an add-started row blocks a second draft and is what the retry pass finishes', () => {
  const p = { id: 'jacobmarleyschristmascarol|broadway|2026-12', key: 'jacobmarleyschristmascarol|broadway', proposedId: 'jacob-marleys-christmas-carol-off-broadway-2026', market: 'broadway', reviewCount: 3, hosts: { [host.id]: 3 } };
  const rows = [{ clusterId: p.id, clusterKey: p.key, status: D.HELD_STATUS, tries: 1 }];
  D.upsertHeldRow(rows, D.addStartedRow(p, 'jacob-marleys-christmas-carol-regional-2026', 'data/orphan-production-specs/auto-x.json', NOW));
  assert.equal(rows.length, 1, 'replaces the held row');
  assert.deepEqual(D.pendingClusters([p], [p.key], rows, NOW), [], 'crash after add: never drafted again (no -2 entry)');
  assert.deepEqual(D.unfinishedAdds(rows).map((r) => r.specPath), ['data/orphan-production-specs/auto-x.json']);
  D.upsertHeldRow(rows, { clusterId: p.id, clusterKey: p.key, status: 'a-auto-drafted' });
  assert.deepEqual(D.unfinishedAdds(rows), []);
  assert.equal(rows.length, 1);
});

test('rehomeOutcome: ok only on exit 0 with reviews moved (REHOME_RESULT line)', () => {
  const line = (moved) => `x: moved=${moved}\nREHOME_RESULT ${JSON.stringify({ id: 'x', moved, dupeLeft: 0, rejected: 2, heldLeft: 0, dry: false })}`;
  assert.equal(D.rehomeOutcome(0, line(3)).ok, true);
  const zero = D.rehomeOutcome(0, line(0));
  assert.deepEqual([zero.ok, zero.added, zero.moved], [false, true, 0], 'exit 0 but nothing moved: unfinished, not settled');
  assert.equal(D.rehomeOutcome(0, line(0), { alreadyHomed: 3 }).ok, true, 'a retry after an earlier move is done');
  assert.equal(D.rehomeOutcome(0, 'no machine line').ok, false);
  const bad = D.rehomeOutcome(1, 'target missing');
  assert.deepEqual([bad.ok, bad.added], [false, true]);
  assert.match(bad.note, /exit 1/);
});

test('entryFrom (apply-orphan-production --add row): market passthrough, priorRunOf, discoverySource, provisional', () => {
  const { entryFrom } = require('./orphan-production-entry.js');
  const now = new Date('2026-12-21T00:00:00Z');
  const base = { id: 'x-regional-2026', title: 'X', venue: 'Lifeline Theatre, Chicago, IL', openingDate: '2026-12-02', type: 'play', category: 'regional', market: 'regional' };
  const e = entryFrom({ ...base, priorRunOf: 'x-regional-2025', discoverySource: 'orphan-auto-draft-bro-9657' }, new Set(), now);
  assert.deepEqual([e.market, e.category, e.priorRunOf, e.discoverySource, e.provisional, e.status], ['regional', 'regional', 'x-regional-2025', 'orphan-auto-draft-bro-9657', true, 'open']);
  assert.equal(entryFrom({ ...base, category: 'tour', market: 'tour', id: 'x-tour-2026' }, new Set(), now).market, 'tour');
  // Hand-written BRO-7929 specs keep their old defaults.
  const old = entryFrom({ ...base, category: undefined, market: 'broadway', id: 'x-off-broadway-2026' }, new Set(), now);
  assert.deepEqual([old.market, old.category, old.discoverySource, old.priorRunOf], ['broadway', 'off-broadway', 'orphan-cluster-bro-7929', undefined]);
  const we = entryFrom({ ...base, market: 'west-end', category: undefined, id: 'x-off-west-end-2026' }, new Set(), now);
  assert.deepEqual([we.market, we.category], ['west-end', 'off-west-end']);
  assert.equal(entryFrom({ ...base, closingDate: '2026-12-01' }, new Set(), now).status, 'closed');
  assert.equal(entryFrom(base, new Set(['x-regional']), now).slug, 'x-regional-2026', 'taken year-stripped slug keeps the id');
});

test('clearOwnSentinel removes only a sentinel this check created', (t) => {
  const dir = makeTmpDir(t, 'oad-sentinel-');
  const s = path.join(dir, '.skip-push-core-data');
  assert.equal(D.clearOwnSentinel(s, false), false, 'nothing to clear');
  fs.writeFileSync(s, 'validate-data failed');
  assert.equal(D.clearOwnSentinel(s, true), false, 'pre-existing sentinel kept');
  assert.ok(fs.existsSync(s));
  assert.equal(D.clearOwnSentinel(s, false), true);
  assert.ok(!fs.existsSync(s));
});

test('a vote may add only a return engagement with no page to compare against (a contradicting page blocks it)', () => {
  const ret = { kind: 'return-engagement', spec: {} };
  assert.equal(D.voteCanAdd(ret, { result: 'no-playbill-url' }), true);
  assert.equal(D.voteCanAdd(ret, { result: 'mismatch' }), false, 'Midnight: Playbill says October, reviews were June announcements');
  assert.equal(D.voteCanAdd(ret, { result: 'fetch-error' }), false);
  assert.equal(D.voteCanAdd({ kind: 'playbill', spec: {} }, { result: 'no-playbill-url' }), false);
  assert.equal(D.voteCanAdd(null, { result: 'no-playbill-url' }), false);
});

test('demoteUnpushedAdds: this run\'s adds go back to held + specPath (retry pass finishes them); earlier adds untouched', () => {
  const before = [{ clusterId: 'old|broadway|2026-01', proposedId: 'old-2026', status: 'a-auto-drafted' }];
  const rows = [
    { ...before[0] },
    { clusterId: 'jacob|broadway|2026-12', proposedId: 'jacob-marleys-christmas-carol-regional-2026', status: 'a-auto-drafted', reason: 'x' },
    { clusterId: 'c|west-end|2026-02', proposedId: 'c-2026', status: 'c' },
  ];
  const ids = D.demoteUnpushedAdds(rows, before, (id) => `data/orphan-production-specs/auto-${id}.json`);
  assert.deepEqual(ids, ['jacob-marleys-christmas-carol-regional-2026']);
  assert.equal(rows[0].status, 'a-auto-drafted');
  assert.equal(rows[2].status, 'c');
  assert.deepEqual(D.unfinishedAdds(rows).map((r) => r.specPath), ['data/orphan-production-specs/auto-jacob-marleys-christmas-carol-regional-2026.json']);
  assert.deepEqual(D.pendingClusters([{ id: 'jacob|broadway|2026-12', key: 'jacob|broadway', proposedId: 'jacob-x' }], ['jacob|broadway'], rows, NOW), [], 'never re-drafted');
});
