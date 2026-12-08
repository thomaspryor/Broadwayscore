// BRO-7354: a live show with a same-title, same-market production 3+ years
// earlier is a revival. shows-write-guard sets the flag at every save, so the
// revival-unverified sweep no longer files a card per show (BRO-5439, 6509,
// 6706, 7336, 8352, 8622, 8788, 8984 were each one hand-written plan).
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { decideRevivalByTitleGap, resolveTitleGapRevivals } = require('./revival-title-gap.js');
const { createShowsWriteGuard } = require('./shows-write-guard.js');
const revivalUnverified = require('./opening-night-checks/revival-unverified.check.js');

const NOW = new Date('2026-12-08T00:00:00Z');
const show = (id, title, openingDate, extra = {}) => ({
  id, title, openingDate, status: 'open', category: 'west-end', market: 'west-end', type: 'play', tags: [], ...extra,
});

test('a same-title production 3+ years earlier makes a live show a revival (Nine Night 2018 -> 2026)', () => {
  const shows = [show('nine-night-2018', 'Nine Night', '2018-04-30', { status: 'closed' }), show('nine-night-2026', 'Nine Night', '2026-11-20')];
  const d = decideRevivalByTitleGap(shows[1], shows, { now: NOW });
  assert.equal(d.revival, true);
  assert.equal(d.priorId, 'nine-night-2018');
});

test('an undated announced show measures the gap from today (The Truth 2016 -> 2027)', () => {
  const shows = [show('truth-2016', 'The Truth', '2016-06-27', { status: 'closed' }), show('truth-2027', 'The Truth', null, { status: 'announced' })];
  assert.equal(decideRevivalByTitleGap(shows[1], shows, { now: NOW }).revival, true);
});

test('under 3 years is left for a person: return runs and repertory are mixed (Stick Man 2025 -> 2026)', () => {
  const shows = [show('stick-2025', 'Stick Man', '2025-12-04', { status: 'closed' }), show('stick-2026', 'Stick Man', '2026-12-06')];
  assert.deepEqual(decideRevivalByTitleGap(shows[1], shows, { now: NOW }), { revival: false, reason: 'short-gap' });
});

test('an earlier run that was itself a revival makes a short-gap show one too (Stick Man, Aida, Hamlet, The Truth 2027)', () => {
  const shows = [
    show('stick-2025', 'Stick Man', '2025-12-04', { status: 'closed', isRevival: true }),
    show('stick-2026', 'Stick Man', '2026-12-06'),
    show('truth-2026', 'The Truth', '2026-06-24', { status: 'closed', isRevival: true }),
    show('truth-2027', 'The Truth', null, { status: 'announced' }),
  ];
  assert.equal(decideRevivalByTitleGap(shows[1], shows, { now: NOW }).rule, 'earlier-revival');
  assert.equal(decideRevivalByTitleGap(shows[3], shows, { now: NOW }).rule, 'earlier-revival');
  // A LATER revival never makes the original one.
  const orig = show('o-2024', 'O', '2024-01-01');
  const later = show('o-2026', 'O', '2026-01-01', { isRevival: true });
  assert.equal(decideRevivalByTitleGap(orig, [orig, later], { now: NOW }).revival, false);
});

test('a sibling by different writers is a different work', () => {
  const prior = show('p-1990', 'The Visit', '1990-01-01', { status: 'closed', isRevival: true, creativeTeam: [{ name: 'Friedrich Durrenmatt', role: 'Playwright' }] });
  const target = show('p-2026', 'The Visit', '2026-01-01', { creativeTeam: [{ name: 'Someone Else', role: 'Playwright' }] });
  assert.equal(decideRevivalByTitleGap(target, [prior, target], { now: NOW }).revival, false);
});

test('the most recent earlier run sets the gap, not the oldest', () => {
  const shows = [
    show('h-2010', 'Hamlet', '2010-09-30', { status: 'closed' }),
    show('h-2025', 'Hamlet', '2025-10-02', { status: 'closed' }),
    show('h-2026', 'Hamlet', '2026-11-01'),
  ];
  assert.equal(decideRevivalByTitleGap(shows[2], shows, { now: NOW }).reason, 'short-gap');
});

test('a person\'s "not a revival" is never overridden', () => {
  const prior = show('hadestown-2018', 'Hadestown', '2018-11-01', { status: 'closed' });
  for (const extra of [
    { revivalVerifiedNot: true },
    { isRevival: false, revivalSource: 'playbill-tag' },
    { isRevival: false, isRevivalNote: 'transfer of the 2018 run' },
    { revivalManualClear: true },
  ]) {
    const target = show('hadestown-2024', 'Hadestown', '2024-03-27', extra);
    assert.equal(decideRevivalByTitleGap(target, [prior, target], { now: NOW }).revival, false, JSON.stringify(extra));
  }
});

test('closed shows, tours, other markets, other regional venues and undated siblings are left alone', () => {
  const old = show('x-2001', 'X', '2001-01-01', { status: 'closed' });
  const cases = [
    [show('x-closed', 'X', '2020-01-01', { status: 'closed' }), 'closed'],
    [show('x-tour', 'X', '2020-01-01', { tourOf: 'x-2001' }), 'tour'],
    [show('x-ob', 'X', '2020-01-01', { category: 'off-west-end' }), 'no-title-match'],
  ];
  for (const [target, reason] of cases) assert.equal(decideRevivalByTitleGap(target, [old, target], { now: NOW }).reason, reason, target.id);

  const rOld = show('r-2001', 'R', '2001-01-01', { status: 'closed', category: 'regional', market: 'regional', venue: 'Royal Exchange' });
  const rNew = show('r-2020', 'R', '2020-01-01', { category: 'regional', market: 'regional', venue: 'Crucible' });
  assert.equal(decideRevivalByTitleGap(rNew, [rOld, rNew], { now: NOW }).reason, 'no-title-match');

  const undated = show('x-undated', 'X', null, { status: 'closed' });
  const target = show('x-2020', 'X', '2020-01-01');
  assert.equal(decideRevivalByTitleGap(target, [old, undated, target], { now: NOW }).reason, 'undated-sibling');
});

test('resolveTitleGapRevivals sets the flag, provenance and revival tag, and drops a stale "new" tag', () => {
  const shows = [
    show('nine-night-2018', 'Nine Night', '2018-04-30', { status: 'closed' }),
    show('nine-night-2026', 'Nine Night', '2026-11-20', { isRevival: false, revivalStatusUnconfirmed: true, tags: ['new'] }),
    show('solo', 'Solo', '2026-01-01'),
  ];
  const changed = resolveTitleGapRevivals(shows, { now: NOW });
  assert.deepEqual(changed.map((c) => c.id), ['nine-night-2026']);
  const n = shows[1];
  assert.equal(n.isRevival, true);
  assert.equal(n.revivalSource, 'same-title-prior');
  assert.equal(n.revivalStatusUnconfirmed, undefined);
  assert.deepEqual(n.tags, ['revival']);
  assert.equal(shows[2].isRevival, undefined);
});

// The class guard: a historical backfill adding an old production must not
// leave the current show for the sweep. Fails if the guard hook is removed.
let dir;
let file;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'revival-title-gap-'));
  file = path.join(dir, 'shows.json');
  delete process.env.REVIVAL_TITLE_GAP_DISABLED;
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  delete process.env.REVIVAL_TITLE_GAP_DISABLED;
});

const FILLER = Array.from({ length: 40 }, (_, i) => show(`filler-${i}`, `Filler ${i}`, '2020-01-01', { status: 'closed' }));
const onDisk = () => JSON.parse(fs.readFileSync(file, 'utf8')).shows;

test('any guarded save (a historical backfill here) settles the flag and the sweep check passes', () => {
  fs.writeFileSync(file, JSON.stringify({ _meta: {}, shows: [show('cloud-9-2026', 'Cloud 9', '2026-11-10'), ...FILLER] }, null, 2) + '\n');
  const g = createShowsWriteGuard(file);
  const data = g.loadShows();
  data.shows.push(show('cloud-9-1980', 'Cloud 9', '1980-03-01', { status: 'closed', discoverySource: 'we-historical:theatricalia' }));
  g.saveShows(data);
  const shows = onDisk();
  const current = shows.find((s) => s.id === 'cloud-9-2026');
  assert.equal(current.isRevival, true, 'the save set isRevival on the current show');
  const result = revivalUnverified.run(current, { shows, reviewTextsRoot: dir });
  assert.equal(result.ok, true, `sweep check still fires: ${result.message}`);
});

test('kill switch leaves the row for the sweep', () => {
  process.env.REVIVAL_TITLE_GAP_DISABLED = 'true';
  fs.writeFileSync(file, JSON.stringify({ _meta: {}, shows: [show('c-2026', 'Cloud 9', '2026-11-10'), show('c-1980', 'Cloud 9', '1980-03-01', { status: 'closed' }), ...FILLER] }, null, 2) + '\n');
  const g = createShowsWriteGuard(file);
  g.saveShows(g.loadShows());
  assert.equal(onDisk().find((s) => s.id === 'c-2026').isRevival, undefined);
});

// Ship-check fixes (BRO-7354 review).
test('a show billed as a new work is never flagged, even after an old same-title run', () => {
  const old = show('w-1990', 'Echo', '1990-01-01', { status: 'closed', isRevival: true });
  const target = show('w-2026', 'Echo', '2026-01-01', { synopsis: 'The world premiere of a new play by a young writer.' });
  assert.equal(decideRevivalByTitleGap(target, [old, target], { now: NOW }).reason, 'new-work');
});

test('a tour row is never the earlier revival', () => {
  const tour = show('t-tour', 'T', '2024-01-01', { isRevival: true, tourOf: 'x', category: 'west-end' });
  const target = show('t-2026', 'T', '2026-01-01');
  assert.equal(decideRevivalByTitleGap(target, [tour, target], { now: NOW }).revival, false);
});

test('a junk openingDate falls back to the previews date', () => {
  const old = show('j-2025', 'J', '2025-06-01', { status: 'closed' });
  const target = show('j-2026', 'J', 'TBA', { previewsStartDate: '2026-01-01' });
  // Read as undated, "now" (2031) would stand in: a 5.6y long-gap revival.
  // The real previews date gives 0.6y: short-gap.
  const d = decideRevivalByTitleGap(target, [old, target], { now: new Date('2031-01-01') });
  assert.equal(d.reason, 'short-gap');
});

test('an approved plan setting isRevival false is not undone by the next save', () => {
  const { applyDataEdit } = require('./data-edit-action.js');
  const data = { shows: [
    show('h-2018', 'Hadestown', '2018-11-01', { status: 'closed' }),
    show('h-2024', 'Hadestown', '2024-03-27', { isRevival: true }),
  ] };
  const r = applyDataEdit(data, { file: 'shows.json', showId: 'h-2024', field: 'isRevival', oldValue: true, newValue: false });
  assert.equal(r.ok, true, r.reason);
  assert.equal(data.shows[1].revivalVerifiedNot, true);
  assert.deepEqual(resolveTitleGapRevivals(data.shows, { now: NOW }), []);
  assert.equal(data.shows[1].isRevival, false);
});

test('a same-house return takes its own run\'s flag, never an older revival\'s (Codex review)', () => {
  const venue = 'Bloomsbury Theatre';
  const r1990 = show('r-1990', 'R', '1990-01-01', { status: 'closed', isRevival: true, venue });
  const jun = show('r-2026a', 'R', '2026-06-01', { status: 'closed', isRevival: false, venue });
  const dec = show('r-2026b', 'R', '2026-12-01', { venue });
  assert.equal(decideRevivalByTitleGap(dec, [r1990, jun, dec], { now: NOW }).reason, 'return-of-original');
  jun.isRevival = true;
  assert.equal(decideRevivalByTitleGap(dec, [r1990, jun, dec], { now: NOW }).rule, 'return-of-revival');
});

test('the decision is recorded on the row so it can be found and undone', () => {
  const shows = [show('a-1990', 'A', '1990-01-01', { status: 'closed' }), show('a-2026', 'A', '2026-01-01')];
  resolveTitleGapRevivals(shows, { now: NOW });
  assert.equal(shows[1].revivalSourceDetail, 'long-gap: after a-1990');
});
