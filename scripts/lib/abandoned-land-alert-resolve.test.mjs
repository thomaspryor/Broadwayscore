// BRO-9066 / BRO-9201: land:<ref> alerts for refs that will never land must resolve.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { refOfKey, cardOfRef, openLandAlerts, decideLandAlert } = require('./abandoned-land-alert-resolve.js');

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
