// LIVE-DATA-LANE: asserts the live outlet-registry decision for BRO-5823, so it must run against current data in check-corpus-drift.yml
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const registry = require('../../data/outlet-registry.json');
const { normalizeOutlet, getOutletDisplayName } = require('../../scripts/lib/review-normalization.js');

for (const [alias, canonical] of [
  ['metrolondon', 'metro-uk'],
  ['jewishchronicle', 'the-jewish-chronicle'],
  ['sunday-time', 'sunday-times'],
]) {
  test(`historic outlet label ${alias} resolves to ${canonical}`, () => {
    assert.equal(normalizeOutlet(alias), canonical);
  });
}

for (const [id, name, domain] of [
  ['guide4moms', 'Guide For Geek Moms', 'guide4moms.com'],
  ['themommyavenger', 'The Mommy Avenger', 'themommyavenger.com'],
]) {
  test(`${name} has a reviewed identity for existing reviews`, () => {
    const outlet = registry.outlets[id];
    assert.ok(outlet, `${id} must remain registered`);
    assert.equal(outlet.displayName, name);
    assert.equal(outlet.displayNameReviewed, true);
    assert.ok(outlet.displayNameEvidence);
    assert.equal(outlet.domain, domain);
    assert.equal(outlet.tier, 4);
    assert.equal(normalizeOutlet(id), id);
    assert.equal(normalizeOutlet(name), id);
    assert.equal(getOutletDisplayName(id), name);
  });
}

// BRO-5823 (2026-12-09): publications whose host extends a registered outlet's host
// (deadlinedetroit.com vs deadline.com, marqueebymarquis.com vs marquee.tv) must have
// their own registry entry, or normalizeOutlet collapses them into the bigger outlet.
const { findLookalikeHost } = require('../../scripts/lib/outlet-lookalike-guard.js');
for (const [id, label, url, notId] of [
  ['deadline-detroit', 'Deadline Detroit', 'https://www.deadlinedetroit.com/articles/4500/motown', 'deadline'],
  ['marqueebymarquis', 'MarqueeByMarquee', 'https://marqueebymarquis.com/2026/05/spamalot-musical-at-fox-theater-review/', 'marquee'],
  ['thebuffalohive', 'Buffalo Hive', 'https://thebuffalohive.com/review-kimberly-akimbo-is-a-feel-good-delight-about-adolescence-whether-or-not-one-looks-the-part/', null],
]) {
  test(`${label} is its own outlet, not a look-alike of ${notId || 'another outlet'}`, () => {
    const outlet = registry.outlets[id];
    assert.ok(outlet, `${id} must be registered`);
    assert.equal(outlet.displayNameReviewed, true);
    assert.equal(normalizeOutlet(label), id);
    assert.equal(findLookalikeHost(id, url, registry).lookalike, false);
    if (notId) assert.equal(findLookalikeHost(notId, url, registry).lookalike, true, `${url} under ${notId} must stay flagged`);
  });
}
