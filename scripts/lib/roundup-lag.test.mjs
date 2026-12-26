// BRO-9338: Spring Awakening shape. Roundups list 11 / 10 links, live holds 9; Vulture was never ingested.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { planRoundupLag, inLagWindow } = require('./roundup-lag');

const NOW = Date.parse('2026-12-14T12:00:00Z');
const show = { id: 'spring-awakening-off-broadway-2026', title: 'Spring Awakening', openingDate: '2026-12-12' };
const outlets = ['nytimes.com', 'variety.com', 'theatermania.com', 'timeout.com', 'nypost.com', 'hollywoodreporter.com', 'newsday.com', 'amny.com', 'vulture.com', 'deadline.com', 'ew.com'];
const link = (host) => ({ url: `https://${host}/2026/12/13/spring-awakening-review/`, label: `${host}:`, site: host });
const bww = outlets.map(link);
const verdict = outlets.slice(0, 10).map(link);
const rowsFor = (hosts) => hosts.map((h) => ({ url: link(h).url }));

test('lagging: live 9 below roundup 11, names the missing outlets', () => {
  const live = outlets.filter((h) => h !== 'vulture.com' && h !== 'ew.com');
  const r = planRoundupLag({ show, linksByKind: { 'bww-roundups': bww, 'playbill-verdict': verdict }, reviewRows: rowsFor(live), textFiles: [], now: NOW });
  assert.equal(r.lagging, true);
  assert.equal(r.expected, 11);
  assert.equal(r.expectedFrom, 'bww-roundups');
  assert.equal(r.live, 9);
  assert.deepEqual(r.missing.map((m) => m.site).sort(), ['ew.com', 'vulture.com']);
});

test('not lagging once every listed review is live', () => {
  const r = planRoundupLag({ show, linksByKind: { 'bww-roundups': bww }, reviewRows: rowsFor(outlets), textFiles: [], now: NOW });
  assert.equal(r.lagging, false);
  assert.equal(r.missing.length, 0);
});

test('an excluded text file is reported with its reason, not as missing', () => {
  const files = [{ url: link('vulture.com').url, contentTier: 'stub', rejectionReason: 'paywalled', __file: 'vulture.json' }];
  const live = outlets.filter((h) => h !== 'vulture.com');
  const r = planRoundupLag({ show, linksByKind: { 'bww-roundups': bww }, reviewRows: rowsFor(live), textFiles: files, now: NOW });
  assert.equal(r.lagging, true);
  assert.equal(r.missing[0].status, 'excluded');
  assert.match(r.missing[0].reason, /paywalled/);
});

test('outside the opening window nothing alerts', () => {
  assert.equal(inLagWindow(show, Date.parse('2027-02-01T00:00:00Z')), false);
  assert.equal(inLagWindow({ openingDate: '2026-12-20' }, NOW), false);
  const r = planRoundupLag({ show, linksByKind: { 'bww-roundups': bww }, reviewRows: [], textFiles: [], now: Date.parse('2027-02-01T00:00:00Z') });
  assert.equal(r.lagging, false);
});

test('window boundary: opened exactly 7 days ago is inside, 8 days is outside; no archive means no lag', () => {
  const now = Date.parse('2026-06-20T00:00:00Z');
  const { inLagWindow, planRoundupLag } = require('./roundup-lag');
  assert.equal(inLagWindow({ openingDate: '2026-06-13' }, now), true);
  assert.equal(inLagWindow({ openingDate: '2026-06-12' }, now), false);
  const r = planRoundupLag({ show: { id: 'x', openingDate: '2026-06-18' }, linksByKind: {}, reviewRows: [], textFiles: [], now });
  assert.equal(r.lagging, false);
});
