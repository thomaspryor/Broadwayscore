import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isOperaShow,
  getEffectiveMarket,
  getEffectiveMarketLabel,
  getOperaDurationSuffix,
  OPERA_DURATION_SUFFIX,
  OPERA_MARKET_LABEL,
} from '../../src/lib/show-market';

test('isOperaShow recognizes type: opera', () => {
  assert.equal(isOperaShow({ type: 'opera' }), true);
  assert.equal(isOperaShow({ type: 'opera', category: 'off-broadway' }), true);
});

test('isOperaShow rejects non-opera types', () => {
  assert.equal(isOperaShow({ type: 'musical' }), false);
  assert.equal(isOperaShow({ type: 'play' }), false);
  assert.equal(isOperaShow({ type: 'special' }), false);
  assert.equal(isOperaShow({}), false);
  assert.equal(isOperaShow(null), false);
  assert.equal(isOperaShow(undefined), false);
});

test('getEffectiveMarket collapses opera to first-class market', () => {
  assert.equal(getEffectiveMarket({ type: 'opera', category: 'off-broadway' }), 'opera');
});

test('getEffectiveMarket returns category for non-opera shows', () => {
  assert.equal(getEffectiveMarket({ type: 'musical', category: 'broadway' }), 'broadway');
  assert.equal(getEffectiveMarket({ type: 'play', category: 'off-broadway' }), 'off-broadway');
  assert.equal(getEffectiveMarket({ type: 'musical', category: 'west-end' }), 'west-end');
  assert.equal(getEffectiveMarket({ type: 'play', category: 'off-west-end' }), 'off-west-end');
});

test('getEffectiveMarket defaults to broadway when category missing', () => {
  assert.equal(getEffectiveMarket({ type: 'musical' }), 'broadway');
  assert.equal(getEffectiveMarket({}), 'broadway');
  assert.equal(getEffectiveMarket(null), 'broadway');
});

test('getEffectiveMarketLabel renders human-readable labels', () => {
  assert.equal(getEffectiveMarketLabel({ type: 'opera' }), 'Met Opera');
  assert.equal(getEffectiveMarketLabel({ type: 'musical', category: 'broadway' }), 'Broadway');
  assert.equal(getEffectiveMarketLabel({ type: 'play', category: 'off-broadway' }), 'Off-Broadway');
  assert.equal(getEffectiveMarketLabel({ type: 'musical', category: 'west-end' }), 'West End');
  assert.equal(getEffectiveMarketLabel({ type: 'play', category: 'off-west-end' }), 'Off-West End');
});

test('getOperaDurationSuffix returns "at the Met" only for opera', () => {
  assert.equal(getOperaDurationSuffix({ type: 'opera' }), OPERA_DURATION_SUFFIX);
  assert.equal(getOperaDurationSuffix({ type: 'opera' }), 'at the Met');
  assert.equal(getOperaDurationSuffix({ type: 'musical' }), null);
  assert.equal(getOperaDurationSuffix({ type: 'play', category: 'off-broadway' }), null);
  assert.equal(getOperaDurationSuffix(null), null);
});

test('constants are exported correctly', () => {
  assert.equal(OPERA_DURATION_SUFFIX, 'at the Met');
  assert.equal(OPERA_MARKET_LABEL, 'Met Opera');
});

test('Royal Opera House shows get house-aware labels (BRO-6766)', async () => {
  const m = await import('../../src/lib/show-market');
  const roh = { type: 'opera', venue: 'Royal Opera House', category: 'off-west-end' };
  const met = { type: 'opera', venue: 'Metropolitan Opera House', category: 'off-broadway' };
  assert.equal(m.getOperaMarketLabel(roh), 'Royal Opera House');
  assert.equal(m.getOperaMarketLabel(met), 'Met Opera');
  assert.equal(m.getOperaDurationSuffix(roh), 'at the Royal Opera House');
  assert.equal(m.getOperaDurationSuffix(met), 'at the Met');
  assert.equal(m.getOperaDurationSuffix({ type: 'musical', venue: 'Royal Opera House' }), null);
  assert.equal(m.getEffectiveMarketLabel(roh), 'Royal Opera House');
  assert.equal(m.isRoyalOperaVenue('Royal Ballet and Opera'), true);
  assert.equal(m.isRoyalOperaVenue('Metropolitan Opera House'), false);
});

test('SFO and ENO shows get house-aware labels (BRO-6782)', async () => {
  const m = await import('../../src/lib/show-market');
  const sfo = { type: 'opera', venue: 'War Memorial Opera House', category: 'off-broadway' };
  const eno = { type: 'opera', venue: 'London Coliseum', category: 'west-end' };
  assert.equal(m.getOperaMarketLabel(sfo), 'San Francisco Opera');
  assert.equal(m.getOperaMarketLabel(eno), 'English National Opera');
  assert.equal(m.getOperaDurationSuffix(sfo), 'at San Francisco Opera');
  assert.equal(m.getOperaDurationSuffix(eno), 'at English National Opera');
  assert.equal(m.getOperaDurationSuffix({ type: 'musical', venue: 'London Coliseum' }), null);
});

// BRO-9256: an opera at a non-Met NYC house (Prototype at BAM / John Jay, Under the Radar at Skirball)
// was titled "Reviews at the Met". Only the Met (or an unknown venue) gets the Met wording.
test('non-Met opera houses are named as themselves, never "at the Met"', async () => {
  const m = await import('../../src/lib/show-market');
  const cases: Array<[string, string, string]> = [
    ['BAM Harvey Theater', 'at BAM Harvey Theater', 'BAM Harvey Theater'],
    ['Gerald W. Lynch Theater', 'at Gerald W. Lynch Theater', 'Gerald W. Lynch Theater'],
    ['LA Opera, Los Angeles, CA', 'at LA Opera', 'LA Opera'],
    ['HERE Arts Center', 'at HERE Arts Center', 'HERE Arts Center'],
  ];
  for (const [venue, suffix, label] of cases) {
    const show = { type: 'opera', category: 'off-broadway', venue };
    assert.equal(m.getOperaDurationSuffix(show), suffix, venue);
    assert.equal(m.getOperaHouseSuffix(show), suffix, venue);
    assert.equal(m.getOperaMarketLabel(show), label, venue);
  }
  const met = { type: 'opera', category: 'off-broadway', venue: 'Metropolitan Opera House' };
  assert.equal(m.getOperaHouseSuffix(met), 'at the Met');
  assert.equal(m.getOperaMarketLabel(met), 'Met Opera');
  assert.equal(m.getOperaHouseSuffix({}), 'at the Met');
});
