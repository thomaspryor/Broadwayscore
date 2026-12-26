import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { applyOutletRegistryAdd } = require('./outlet-registry-add-action.js');

const reg = () => ({
  _meta: {},
  outlets: { nytimes: { displayName: 'The New York Times', tier: 1, aliases: ['nyt', 'the new york times'], domain: 'nytimes.com' } },
  _aliasIndex: { nyt: 'nytimes', 'the new york times': 'nytimes' },
});
const act = (o = {}) => ({
  type: 'outlet-registry-add', outletId: 'the-mo-must-go-on', displayName: 'The Mo Must Go On', tier: 4,
  aliases: ['mo must go on', 'the.mo.must.go.on'], reason: 'owner-approved one-off, Instagram-only review', ...o,
});

test('registers a domainless tier-4 outlet and indexes every alias', () => {
  const r = reg();
  const res = applyOutletRegistryAdd(r, act());
  assert.equal(res.ok && res.changed, true);
  const e = r.outlets['the-mo-must-go-on'];
  assert.equal(e.tier, 4);
  assert.equal(e.domain, undefined);
  assert.equal(e.starScale, 5);
  assert.equal(r._aliasIndex['the mo must go on'], 'the-mo-must-go-on');
  assert.equal(r._aliasIndex['the.mo.must.go.on'], 'the-mo-must-go-on');
  assert.match(r._meta.lastChange, /BRO-9223/);
});

test('refuses a domain, a heavy tier, a thin reason and a bad id', () => {
  for (const bad of [{ domain: 'instagram.com' }, { tier: 1 }, { tier: 2 }, { reason: 'short' }, { outletId: 'Bad Id' }, { starScale: 7 }, { displayName: '' }]) {
    const r = reg();
    const res = applyOutletRegistryAdd(r, act(bad));
    assert.equal(res.ok, false, JSON.stringify(bad));
    assert.equal(r.outlets['the-mo-must-go-on'], undefined);
  }
});

test('refuses an alias another outlet owns, and leaves the registry untouched', () => {
  const r = reg();
  const before = JSON.stringify(r);
  const res = applyOutletRegistryAdd(r, act({ aliases: ['NYT'] }));
  assert.equal(res.ok, false);
  assert.match(res.reason, /already belongs to nytimes/);
  assert.equal(JSON.stringify(r), before);
});

test('already registered with the same name is an ok no-op; a different name is refused', () => {
  const r = reg();
  assert.equal(applyOutletRegistryAdd(r, act()).changed, true);
  const again = applyOutletRegistryAdd(r, act());
  assert.equal(again.ok && again.changed, false);
  assert.equal(applyOutletRegistryAdd(r, act({ displayName: 'Something Else' })).ok, false);
});

test('BRO-9223: a re-run with the same entry is a noop; a different tier or a near-duplicate name is refused', () => {
  const reg = () => ({ outlets: { 'the-mo-must-go-on': { displayName: 'The Mo Must Go On', tier: 4, aliases: ['mo must go on'], starScale: 5 }, latimes: { displayName: 'Los Angeles Times', tier: 1, aliases: ['la times'], starScale: 4 } }, _aliasIndex: { 'mo must go on': 'the-mo-must-go-on', 'la times': 'latimes' }, _meta: {} });
  const base = { type: 'outlet-registry-add', outletId: 'the-mo-must-go-on', displayName: 'The Mo Must Go On', tier: 4, reason: 'one-off Instagram review' };
  const same = applyOutletRegistryAdd(reg(), base, { nowMs: 0 });
  assert.equal(same.ok, true); assert.equal(same.noop, true);
  assert.equal(applyOutletRegistryAdd(reg(), { ...base, tier: 3 }, { nowMs: 0 }).ok, false);
  const dup = applyOutletRegistryAdd(reg(), { ...base, outletId: 'the-la-times', displayName: 'The La Times' }, { nowMs: 0 });
  assert.equal(dup.ok, false);
});
