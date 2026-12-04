// LIVE-DATA-LANE: reads data/outlet-registry.json (read by the test). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
// BRO-4419: content-farm look-alike hosts must never be accepted as the outlet they imitate.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const registry = require('../../data/outlet-registry.json');
const { findLookalikeHost, collapsedOutletProvenance, isLookalikeContentFarmUrl, hostLabel, editDistance, LOOKALIKE_CONTENT_FARM_DOMAINS } = require('./outlet-lookalike-guard.js');
const { isBlockedReviewUrl, isBlockedDomain, CENSUS_JUNK_DOMAINS } = require('./domain-filters.js');
const { normalizeOutlet } = require('./review-normalization.js');
const { classifyReviewUrl } = require('./non-review-url-patterns.js');

const NYSE = 'https://nysepost.com/broadways-king-charles-iii-ingenuous-intriguing-33177';

test('nysepost.com is refused as nypost (detector, blocklist, alias)', () => {
  const d = findLookalikeHost('nypost', NYSE, registry);
  assert.equal(d.lookalike, true);
  assert.equal(d.imitates, 'nypost.com');
  assert.equal(isLookalikeContentFarmUrl(NYSE), true);
  assert.equal(isBlockedReviewUrl(NYSE), true);
  assert.notEqual(normalizeOutlet('nysepost'), 'nypost', 'nysepost must not be an alias of nypost');
});

test('guardianlv.com is refused as guardian', () => {
  const u = 'http://guardianlv.com/2016/07/stars-make-grey-gardens-heart-wrenching-musical-worth-seeing-review/';
  assert.equal(findLookalikeHost('guardian', u, registry).lookalike, true);
  assert.equal(isBlockedReviewUrl(u), true);
});

test('detector: brand-new imitator is caught without being listed', () => {
  assert.equal(findLookalikeHost('nypost', 'https://nypostt.com/x', registry).lookalike, true);
  assert.equal(findLookalikeHost('nytimes', 'https://nytimez.com/x', registry).lookalike, true);
});

test('detector: real domains, subdomains and unrelated real outlets pass', () => {
  assert.equal(findLookalikeHost('nypost', 'https://nypost.com/2015/x', registry).lookalike, false);
  assert.equal(findLookalikeHost('nypost', 'https://www.nypost.com/x', registry).lookalike, false);
  assert.equal(findLookalikeHost('nytimes', 'https://www.nytimes.com/x', registry).lookalike, false);
  // different real outlet, near-identical label: scoped to the row's own outlet, but not owned -> only the
  // same-outlet imitation counts. gaytimes vs nytimes differ by 2 edits; it is only flagged if filed AS nytimes.
  assert.equal(findLookalikeHost('gay-times', 'https://gaytimes.com/x', registry).lookalike, false);
  assert.equal(findLookalikeHost('unknown-outlet', 'https://nysepost.com/x', registry).lookalike, false);
  assert.equal(findLookalikeHost('nypost', 'not a url', registry).lookalike, false);
});

test('helpers', () => {
  assert.equal(hostLabel('www.guardian.co.uk'), 'guardian');
  assert.equal(hostLabel('nypost.com'), 'nypost');
  assert.equal(editDistance('nypost', 'nysepost'), 2);
});

test('census junk hosts: blocked on write path AND discovery path, and no real outlet is caught', () => {
  assert.ok(CENSUS_JUNK_DOMAINS.size > 40);
  for (const d of [...CENSUS_JUNK_DOMAINS, ...LOOKALIKE_CONTENT_FARM_DOMAINS]) {
    const u = `https://${d}/some/page`;
    assert.equal(isBlockedReviewUrl(u), true, `${d} write path`);
    assert.equal(isBlockedDomain(d), true, `${d} isBlockedDomain`);
    assert.equal(classifyReviewUrl(u).ok, false, `${d} discovery path`);
  }
  // a registered outlet's domain is never on either list
  for (const [id, o] of Object.entries(registry.outlets)) {
    if (!o.domain) continue;
    assert.ok(!CENSUS_JUNK_DOMAINS.has(o.domain) && !LOOKALIKE_CONTENT_FARM_DOMAINS.has(o.domain), `registered outlet ${id} (${o.domain}) is on a junk list`);
  }
});

test('the 5 provisional outlets are decided (registered, alias-resolvable)', () => {
  const expect = { burnhamdramaturgy: 'burnham-dramaturgy', stageraw: 'stage-raw', larchmontbuzz: 'larchmont-buzz', theatrevillage: 'theatre-village', classicalsource: 'classical-source' };
  for (const [prov, canon] of Object.entries(expect)) {
    assert.equal(normalizeOutlet(prov), canon, prov);
    assert.ok(registry.outlets[canon].domain, `${canon} has a domain`);
  }
});

// BRO-7702: normalizeOutlet's outlet+critic prefix rule collapsed other publications into a
// registered outlet (standardtopic -> standard, deadlinedetroit -> deadline) and ap carried the
// alias "app" (Asbury Park Press, app.com).
const FIX = { outlets: {
  standard: { domain: 'standard.co.uk' },
  deadline: { domain: 'deadline.com' },
  telegraph: { domain: 'telegraph.co.uk' },
} };

test('detector: a host that extends the outlet label is a different site', () => {
  assert.equal(findLookalikeHost('standard', 'https://www.standardtopic.com/story/7768/x', FIX).lookalike, true);
  assert.equal(findLookalikeHost('deadline', 'https://www.deadlinedetroit.com/articles/4500/motown', FIX).lookalike, true);
  // own host and subdomains still pass; a 1-2 char suffix is the edit-distance rule's business
  assert.equal(findLookalikeHost('standard', 'https://www.standard.co.uk/culture/x', FIX).lookalike, false);
  assert.equal(findLookalikeHost('deadline', 'https://deadline.com/2026/x', FIX).lookalike, false);
  assert.equal(findLookalikeHost('telegraph', 'https://www.telegraph.co.uk/x', FIX).lookalike, false);
});

test('collapsedOutletProvenance: written under another id, now an outlet that does not own the host', () => {
  const row = { outletId: 'standard', url: 'https://www.standardtopic.com/story/7768/x',
    domainUnvalidatedReason: 'no registered domain for outlet "standardtopic" — URL host not checked' };
  const v = collapsedOutletProvenance(row, FIX);
  assert.equal(v.collapsed, true);
  assert.equal(v.from, 'standardtopic');
  // same id as written: nothing collapsed
  assert.equal(collapsedOutletProvenance({ ...row, outletId: 'standardtopic' }, FIX).collapsed, false);
  // current outlet owns the host (a legit canonicalization, e.g. thepitchkc -> the-pitch with its own domain)
  assert.equal(collapsedOutletProvenance({ ...row, url: 'https://www.standard.co.uk/x' }, FIX).collapsed, false);
  // no provenance, no url, unknown outlet
  assert.equal(collapsedOutletProvenance({ outletId: 'standard', url: row.url }, FIX).collapsed, false);
  assert.equal(collapsedOutletProvenance({ ...row, url: null }, FIX).collapsed, false);
  assert.equal(collapsedOutletProvenance({ ...row, outletId: 'nope' }, FIX).collapsed, false);
});

test('the collapsed publications are registered under their own ids (real registry)', () => {
  const expect = {
    standardtopic: 'standardtopic', 'Standard Topic': 'standardtopic',
    deadlinedetroit: 'deadline-detroit', 'Deadline Detroit': 'deadline-detroit',
    'Asbury Park Press': 'asbury-park-press', whatsonlive: 'whatsonlive',
  };
  for (const [name, id] of Object.entries(expect)) assert.equal(normalizeOutlet(name), id, name);
  assert.equal(normalizeOutlet('app'), 'asbury-park-press', '"app" is Asbury Park Press, not the Associated Press');
  assert.ok(!registry.outlets.ap.aliases.includes('app'));
  for (const [host, id] of [['standardtopic.com', 'standardtopic'], ['deadlinedetroit.com', 'deadline-detroit'], ['app.com', 'asbury-park-press'], ['whatsonlive.co.uk', 'whatsonlive']]) {
    assert.equal(registry.outlets[id].domain, host, id);
  }
});
