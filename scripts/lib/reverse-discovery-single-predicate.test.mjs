// BRO-9707 class guard: "reviewed shows missing from shows.json" recurred because the audit and
// the health-check row each had their own copy of the catalogued-or-not chain. One predicate now.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const rd = require('./reverse-discovery');
const ukGuardian = require('./uk-regional-guardian');

const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

test('audit and health row both call isCandidateStillMissing, neither inlines matcher chain', () => {
  const audit = stripComments(read('../audit-reverse-discovery.js'));
  const health = read('../health-check.js');
  assert.ok(health.includes('function reverseDiscoveryBacklogResults') && health.includes('function buildStillMissingPredicate'), 'anchor functions renamed; update this test');
  const fn = stripComments(health.slice(health.indexOf('function buildStillMissingPredicate'), health.indexOf('function reverseDiscoveryBacklogResults')));
  // The audit legitimately calls resolveMatchedShowId / resolveBwwRoundupUrlShowId for evidence recording.
  const BAN = { audit: /findUnmatchedCandidates|bwwRoundupCataloguedElsewhere|venueTailShowId|titleMatchesIndex/, health: /findUnmatchedCandidates|bwwRoundupCataloguedElsewhere|venueTailShowId|titleMatchesIndex|resolveMatchedShowId|resolveBwwRoundupUrlShowId/ };
  for (const [name, src] of [['audit', audit], ['health', fn]]) {
    assert.match(src, /isCandidateStillMissing/, `${name} must use the shared predicate`);
    assert.doesNotMatch(src, BAN[name], `${name} inlines the matcher chain`);
  }
});

const shows = [
  { id: 'penelope', title: 'Penelope', category: 'off-broadway', status: 'open', venue: 'Classic Stage Company', bwwRoundupUrl: 'https://x.test/r' },
  { id: 'old-show', title: 'Old Show', category: 'broadway', status: 'closed' },
];
const ctx = {
  shows,
  nycIndex: rd.buildShowTitleIndex(shows, 'nyc'),
  weIndex: rd.buildShowTitleIndex(shows, 'we'),
  ukShows: [],
  isSameProduction: ukGuardian.isSameProduction,
};
const mk = (o) => ({ source: 'bww-roundup', market: 'nyc', date: '2026-12-01', url: 'https://x.test/u', title: 'Nothing', ...o });

test('catalogued by title, by roundup URL, and truly missing', () => {
  assert.equal(rd.isCandidateStillMissing(mk({ title: 'Penelope' }), ctx), false);
  assert.equal(rd.isCandidateStillMissing(mk({ title: 'Grace Stars in Whatever Editorial', url: 'https://x.test/r' }), ctx), false);
  assert.equal(rd.isCandidateStillMissing(mk({ title: 'Cirque Alice' }), ctx), true);
});

test('row-only proofs never hide more in the audit than in the row (row ⊆ audit)', () => {
  const cands = [mk({ title: 'Penelope' }), mk({ title: 'Cirque Alice' }), mk({ title: 'PENELOPE at Classic Stage Company' }), mk({ title: 'Old Show', source: 'nyt-theater' })];
  for (const c of cands) {
    const audit = rd.isCandidateStillMissing(c, ctx);
    const row = rd.isCandidateStillMissing(c, ctx, { rowOnly: true });
    assert.ok(!row || audit, `row lists "${c.title}" but audit does not`);
  }
  // venue-tail is row-only
  const v = mk({ title: 'PENELOPE at Classic Stage Company' });
  assert.equal(rd.isCandidateStillMissing(v, ctx, { rowOnly: true }), false);
});

test('real candidates report: row-mode result is a subset of audit-mode', () => {
  const p = new URL('../../data/audit/reverse-discovery-candidates.json', import.meta.url);
  if (!fs.existsSync(p)) return;
  const live = JSON.parse(fs.readFileSync(new URL('../../data/shows.json', import.meta.url), 'utf8')).shows;
  const c2 = { shows: live, nycIndex: rd.buildShowTitleIndex(live, 'nyc'), weIndex: rd.buildShowTitleIndex(live, 'we'), ukShows: ukGuardian.ukFlagshipShows(live), isSameProduction: ukGuardian.isSameProduction };
  for (const c of JSON.parse(fs.readFileSync(p, 'utf8')).candidates) {
    assert.ok(!rd.isCandidateStillMissing(c, c2, { rowOnly: true }) || rd.isCandidateStillMissing(c, c2), c.title);
  }
});

test('branch coverage: closed bww revival, west-end index, uk-regional, untitled', () => {
  assert.equal(rd.isCandidateStillMissing(mk({ title: 'Old Show' }), ctx), true, 'bww roundup for an all-closed title is a missing revival');
  assert.equal(rd.isCandidateStillMissing(mk({ title: 'Old Show', source: 'nyt-theater' }), ctx), false, 'closed match is catalogued for every source');
  assert.equal(rd.isCandidateStillMissing(mk({ title: 'Penelope', market: 'west-end', source: 'wet-roundup' }), ctx), true, 'NYC show must not hide a West End candidate');
  const uk = { id: 'u', title: 'Ukshow' };
  assert.equal(rd.isCandidateStillMissing({ market: 'uk-regional', title: 'Ukshow', source: 'guardian-review' }, { ...ctx, ukShows: [uk], isSameProduction: () => true }), false);
  assert.equal(rd.isCandidateStillMissing({ market: 'uk-regional', title: 'Ukshow', source: 'guardian-review' }, ctx), true);
  assert.equal(rd.isCandidateStillMissing({ ...mk({}), title: undefined }, ctx), false);
});
