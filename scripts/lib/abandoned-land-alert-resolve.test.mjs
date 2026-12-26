// BRO-9066 / BRO-9201: land:<ref> alerts for refs that will never land must resolve.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { refOfKey, cardOfRef, refVersion, supersedingLanding, openLandAlerts, decideLandAlert } = require('./abandoned-land-alert-resolve.js');

const NOW = Date.parse('2026-12-18T16:00:00Z');
const hoursAgo = h => new Date(NOW - h * 3600e3).toISOString();

test('refOfKey takes land:<ref> keys only', () => {
  assert.equal(refOfKey('land:land/bro-9516-dm-heading-discovery'), 'land/bro-9516-dm-heading-discovery');
  assert.equal(refOfKey('land-preexisting:tests/unit/x.test.mjs::y'), null);
  assert.equal(refOfKey('land:land/../main'), null);
  assert.equal(refOfKey('land:main'), null);
});

test('cardOfRef reads the card number in every ref spelling', () => {
  assert.equal(cardOfRef('land/bro-9516-dm-heading-discovery'), 'BRO-9516');
  assert.equal(cardOfRef('land/job/linear-BRO-9490-mxr32eoy'), 'BRO-9490');
  assert.equal(cardOfRef('land/codex-bro-8322'), 'BRO-8322');
  assert.equal(cardOfRef('land/bro8932-scrape-eff'), 'BRO-8932');
  assert.equal(cardOfRef('land/review-queue-after-answer'), null);
  assert.equal(cardOfRef('land/wrapup-cost-7331b'), null);
  assert.equal(cardOfRef('land/worktree-bro-8949-wayback-queue'), 'BRO-8949');
  // Mentioning a card later in the name does not make the ref that card's work.
  assert.equal(cardOfRef('land/followup-to-bro-8000-x'), null);
});

test('openLandAlerts lists open land alerts only', () => {
  const out = openLandAlerts({
    'land:land/a-1': { status: 'open', lastSeen: hoursAgo(5) },
    'land:land/b-2': { status: 'resolved', lastSeen: hoursAgo(5) },
    'land-preexisting:x.test.mjs::t': { status: 'open' },
  });
  assert.deepEqual(out.map(a => a.ref), ['land/a-1']);
});

test('a deleted ref resolves once its last failure is 2h old', () => {
  const refs = new Set(['land/other']);
  assert.equal(decideLandAlert({ ref: 'land/job/linear-BRO-9490-mxr32eoy', lastSeen: hoursAgo(34) }, { remoteRefs: refs, now: NOW }).resolve, true);
  assert.equal(decideLandAlert({ ref: 'land/x', lastSeen: hoursAgo(1) }, { remoteRefs: refs, now: NOW }).resolve, false);
});

test('a live ref resolves only when its card finished a day ago or more', () => {
  const ref = 'land/bro-9516-dm-heading-discovery';
  const refs = new Set([ref]);
  assert.equal(decideLandAlert({ ref, lastSeen: hoursAgo(25) }, { remoteRefs: refs, cardStateType: 'completed', now: NOW }).resolve, true);
  assert.equal(decideLandAlert({ ref, lastSeen: hoursAgo(25) }, { remoteRefs: refs, cardStateType: 'canceled', now: NOW }).resolve, true);
  assert.equal(decideLandAlert({ ref, lastSeen: hoursAgo(5) }, { remoteRefs: refs, cardStateType: 'completed', now: NOW }).resolve, false);
  assert.equal(decideLandAlert({ ref, lastSeen: hoursAgo(90) }, { remoteRefs: refs, cardStateType: 'started', now: NOW }).resolve, false);
  assert.equal(decideLandAlert({ ref, lastSeen: hoursAgo(90) }, { remoteRefs: refs, cardStateType: null, now: NOW }).resolve, false);
});

test('nothing resolves when the origin ref list could not be read', () => {
  assert.equal(decideLandAlert({ ref: 'land/x', lastSeen: hoursAgo(100) }, { remoteRefs: null, cardStateType: 'completed', now: NOW }).resolve, false);
});

// BRO-9555: land/codex-bro-7560 failed Dec 16 22:03, its work landed as -v2 on Dec 17 06:04,
// card BRO-7560 stayed Paused for other work, so the alert held BRO-9555 open for 7 days.
test('a ref whose later -vN retry landed after its failure resolves while its card is open', () => {
  const ref = 'land/codex-bro-7560';
  const refs = new Set([ref]);
  const lastSeen = '2026-12-16T22:03:52.711Z';
  const now = Date.parse('2026-12-20T08:00:00Z');
  const landed = new Map([['land/codex-bro-7560-v2', '2026-12-17T06:04:51.470Z']]);
  const d = decideLandAlert({ ref, lastSeen }, { remoteRefs: refs, cardStateType: 'started', now, landedBranches: landed });
  assert.equal(d.resolve, true);
  assert.match(d.reason, /superseded: land\/codex-bro-7560-v2/);
  // Without the landing ledger it stays open (the old behaviour).
  assert.equal(decideLandAlert({ ref, lastSeen }, { remoteRefs: refs, cardStateType: 'started', now }).resolve, false);
});

test('a retry that landed BEFORE the failure, a lower version, or another ref does not supersede', () => {
  const lastSeen = '2026-12-16T22:03:52.711Z';
  assert.equal(supersedingLanding('land/codex-bro-7560', lastSeen, new Map([['land/codex-bro-7560-v2', '2026-12-16T10:00:00Z']])), null);
  assert.equal(supersedingLanding('land/codex-bro-7560-v3', lastSeen, new Map([['land/codex-bro-7560-v2', '2026-12-17T10:00:00Z']])), null);
  assert.equal(supersedingLanding('land/codex-bro-7560', lastSeen, new Map([['land/codex-bro-75600-v2', '2026-12-17T10:00:00Z']])), null);
  assert.equal(supersedingLanding('land/codex-bro-7560-v2', lastSeen, new Map([['land/codex-bro-7560-v3', '2026-12-17T10:00:00Z']])), 'land/codex-bro-7560-v3');
  assert.deepEqual(refVersion('land/bro-9-x-v12'), { base: 'land/bro-9-x', n: 12 });
  assert.deepEqual(refVersion('land/bro-9-x'), { base: 'land/bro-9-x', n: 1 });
});

test('BRO-9201: a bare -N retry supersedes too, but a card number is never read as a version', () => {
  const lastSeen = '2026-12-20T13:08:34.884Z';
  assert.equal(supersedingLanding('land/bro-9578-app-promo', lastSeen, new Map([['land/bro-9578-app-promo-3', '2026-12-20T19:47:30.592Z']])), 'land/bro-9578-app-promo-3');
  assert.equal(supersedingLanding('land/bro-9578-app-promo-2', lastSeen, new Map([['land/bro-9578-app-promo-3', '2026-12-20T19:47:30.592Z']])), 'land/bro-9578-app-promo-3');
  assert.deepEqual(refVersion('land/bro-9578-app-promo-3'), { base: 'land/bro-9578-app-promo', n: 3 });
  assert.deepEqual(refVersion('land/bro-9578-2'), { base: 'land/bro-9578', n: 2 });
  assert.deepEqual(refVersion('land/bro-134'), { base: 'land/bro-134', n: 1 });
  assert.deepEqual(refVersion('land/bro-12'), { base: 'land/bro-12', n: 1 });
  // land/bro-134 must not be superseded by an unrelated land/bro-135 landing
  assert.equal(supersedingLanding('land/bro-134', lastSeen, new Map([['land/bro-135', '2026-12-21T10:00:00Z']])), null);
  const d = decideLandAlert({ key: 'land:land/bro-9578-app-promo', ref: 'land/bro-9578-app-promo', card: 'BRO-9578', lastSeen },
    { remoteRefs: new Set(['land/bro-9578-app-promo']), cardStateType: 'started', now: Date.parse('2026-12-21T02:15:00Z'), landedBranches: new Map([['land/bro-9578-app-promo-3', '2026-12-20T19:47:30.592Z']]) });
  assert.equal(d.resolve, true);
  assert.match(d.reason, /superseded: land\/bro-9578-app-promo-3/);
});

test('a superseded ref still waits out the 2h settle window', () => {
  const ref = 'land/bro-1-x';
  const d = decideLandAlert({ ref, lastSeen: hoursAgo(1) }, { remoteRefs: new Set([ref]), cardStateType: 'started', now: NOW, landedBranches: new Map([['land/bro-1-x-v2', hoursAgo(0.5)]]) });
  assert.equal(d.resolve, false);
});
