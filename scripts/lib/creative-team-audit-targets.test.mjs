// BRO-8655: closed runs can be audited too.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { isCreativeAuditTarget, isIbdbCreativeAuditTarget, creativeAuditRoute } = require('./creative-team-audit-targets.js');

const now = new Date('2026-12-02T00:00:00Z');
const interAlia = { id: 'inter-alia-west-end-2026', category: 'west-end', status: 'closed', closingDate: '2026-06-20',
  creativeTeam: [{ name: 'Sherlock Yip', role: 'Director' }] };

test('active unverified non-IBDB show is a target', () => {
  assert.equal(isCreativeAuditTarget({ ...interAlia, status: 'open' }, { now }), true);
});
test('a closed show is skipped by default (old behaviour) ...', () => {
  assert.equal(isCreativeAuditTarget(interAlia, { now }), false);
});
test('... and audited when it closed within --closed-within-days', () => {
  assert.equal(isCreativeAuditTarget(interAlia, { now, closedWithinDays: 365 }), true);
  assert.equal(isCreativeAuditTarget(interAlia, { now, closedWithinDays: 100 }), false);
});
test('--show audits that show whatever its status', () => {
  assert.equal(isCreativeAuditTarget(interAlia, { now, showId: 'inter-alia-west-end-2026' }), true);
  assert.equal(isCreativeAuditTarget({ ...interAlia, id: 'other' }, { now, showId: 'inter-alia-west-end-2026' }), false);
});
test('fully verified, Broadway-with-IBDB, or empty teams are not SERP targets', () => {
  assert.equal(isCreativeAuditTarget({ ...interAlia, creativeTeam: [{ name: 'Justin Martin', role: 'Director', _source: 'x' }] }, { now, closedWithinDays: 365 }), false);
  assert.equal(isCreativeAuditTarget({ ...interAlia, category: 'broadway', ibdbUrl: 'u' }, { now, closedWithinDays: 365 }), false);
  assert.equal(isCreativeAuditTarget({ ...interAlia, creativeTeam: [] }, { now, closedWithinDays: 365 }), false);
});

// BRO-9119: Just in Time (Broadway, ibdbUrl set) carried Violet's writers from
// the pre-2026-05-26 LLM fallback. The old scope skipped every Broadway show
// and every show with an ibdbUrl, so no audit ever looked at it.
const jit = { id: 'just-in-time-2025', category: 'broadway', status: 'open', ibdbUrl: 'https://www.ibdb.com/broadway-production/just-in-time-540063',
  creativeTeam: [{ name: 'Jeanine Tesori', role: 'Composer' }, { name: 'Brian Crawley', role: 'Book Writer' }] };

test('BRO-9119: an unsourced Broadway show with an ibdbUrl is an IBDB audit target', () => {
  assert.equal(creativeAuditRoute(jit, { now }), 'ibdb');
  assert.equal(isIbdbCreativeAuditTarget(jit, { now }), true);
  assert.equal(isCreativeAuditTarget(jit, { now }), false); // IBDB, not SERP: cheaper and authoritative
});
test('BRO-9119: an unsourced Broadway show with no ibdbUrl is a SERP target', () => {
  const { ibdbUrl, ...noIbdb } = jit;
  assert.equal(isCreativeAuditTarget(noIbdb, { now }), true);
  assert.equal(isIbdbCreativeAuditTarget(noIbdb, { now }), false);
});
test('BRO-9119: an Off-Broadway/West End show with an ibdbUrl still gets the SERP audit', () => {
  // IBDB has no page for the non-Broadway production; its ibdbUrl names another one.
  assert.equal(isCreativeAuditTarget({ ...interAlia, status: 'open', ibdbUrl: 'u' }, { now }), true);
});
test('BRO-9119: every unsourced active Broadway/OB/WE show has exactly one audit route', () => {
  for (const category of ['broadway', 'off-broadway', 'west-end', 'off-west-end']) {
    for (const ibdbUrl of [undefined, 'u']) {
      const show = { id: 'x', category, status: 'open', ibdbUrl, creativeTeam: [{ name: 'A', role: 'Director' }] };
      assert.equal(isCreativeAuditTarget(show, { now }) !== isIbdbCreativeAuditTarget(show, { now }), true, `${category} ibdbUrl=${ibdbUrl}`);
    }
  }
});
test('a fully sourced Broadway show is no target for either audit', () => {
  const sourced = { ...jit, creativeTeam: [{ name: 'Warren Leight', role: 'Book', _source: 'playbill' }] };
  assert.equal(creativeAuditRoute(sourced, { now }), null);
});

test('a closed show with a future closingDate is not "closed within" the window', () => {
  const show = { id: 'x', category: 'west-end', status: 'closed', closingDate: '2027-03-01', creativeTeam: [{ name: 'A', role: 'Director' }] };
  assert.equal(isCreativeAuditTarget(show, { now: new Date('2026-12-02T00:00:00Z'), closedWithinDays: 365 }), false);
});
