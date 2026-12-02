// BRO-8655: closed runs can be audited too.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { isCreativeAuditTarget } = require('./creative-team-audit-targets.js');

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
test('fully verified, Broadway/IBDB, or empty teams are not targets', () => {
  assert.equal(isCreativeAuditTarget({ ...interAlia, creativeTeam: [{ name: 'Justin Martin', role: 'Director', _source: 'x' }] }, { now, closedWithinDays: 365 }), false);
  assert.equal(isCreativeAuditTarget({ ...interAlia, category: 'broadway' }, { now, closedWithinDays: 365 }), false);
  assert.equal(isCreativeAuditTarget({ ...interAlia, ibdbUrl: 'u' }, { now, closedWithinDays: 365 }), false);
  assert.equal(isCreativeAuditTarget({ ...interAlia, creativeTeam: [] }, { now, closedWithinDays: 365 }), false);
});

test('a closed show with a future closingDate is not "closed within" the window', () => {
  const show = { id: 'x', category: 'west-end', status: 'closed', closingDate: '2027-03-01', creativeTeam: [{ name: 'A', role: 'Director' }] };
  assert.equal(isCreativeAuditTarget(show, { now: new Date('2026-12-02T00:00:00Z'), closedWithinDays: 365 }), false);
});
