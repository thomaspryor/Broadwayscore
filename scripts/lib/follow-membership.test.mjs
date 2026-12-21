import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const {
  buildFollowMembership, membershipPairs, planFollowEvents, isFollowKey,
  MAX_ALERTS_PER_KEY, MAX_JOINS_PER_SHOW, MAX_ALERTS_PER_RUN, FRESH_DAYS, BASELINE_SHOW,
  validateMembership,
} = require('./follow-membership.js');

const feedShow = (id, o = {}) => ({ id, t: id.toUpperCase(), st: 'open', ...o });
const base = () => ({
  feedShows: [
    feedShow('old-hit-2015', { tg: ['nyt-pick'] }),
    feedShow('running-2025'),
    feedShow('closed-1999', { st: 'closed' }),
    feedShow('london-2026', { cat: 'west-end', tg: ['nyt-pick'] }),
    feedShow('offb-2026', { cat: 'off-broadway' }),
  ],
  theaters: [
    { slug: 'b-palace', title: 'Palace Theatre', market: 'nyc', rows: [['old-hit-2015'], ['closed-1999']] },
    { slug: 'ob-public', title: 'The Public Theater', market: 'nyc', rows: [['offb-2026']] },
    { slug: 'we-sohoplace', title: '@sohoplace', market: 'london', rows: [['london-2026']] },
  ],
  people: {
    'jane-star': { n: 'Jane Star', c: [{ i: 'old-hit-2015', k: 'o' }, { i: 'old-hit-2015', k: 'r' }, { i: 'closed-1999', k: 'o' }] },
    'west-only': { n: 'West Only', c: [{ i: 'london-2026', k: 'o' }] },
    'odd-row': { n: 'Odd Row', c: [{ i: 'running-2025' }, { i: 'running-2025', k: 'c' }] },
  },
  generatedAt: '2026-12-20T00:00:00Z',
});
/** follow_events after a completed run over m (baseline marker included). */
const pairsOf = m => new Set([...membershipPairs(m).map(p => `${p.key}|${p.showId}`), `site|${BASELINE_SHOW}`]);
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-20T12:00:00Z');
const news = plan => plan.rows.filter(r => !r.seeded).map(r => `${r.key}|${r.show_id}`).sort();

test('isFollowKey: the three followable kinds only', () => {
  assert.equal(isFollowKey('tag:nyt-pick'), true);
  assert.equal(isFollowKey('theater:b-palace-theatre'), true);
  assert.equal(isFollowKey('person:sutton-foster'), true);
  assert.equal(isFollowKey('site'), false);
  assert.equal(isFollowKey('person:Bad Slug'), false);
  assert.equal(isFollowKey('show:hamilton'), false);
});

test('buildFollowMembership: New York only, labels, opening credit wins, site key lists every NYC show', () => {
  const m = buildFollowMembership(base());
  assert.deepEqual(m.members['tag:nyt-pick'], ['old-hit-2015']);
  assert.deepEqual(m.members['theater:b-palace'], ['closed-1999', 'old-hit-2015']);
  assert.equal(m.members['theater:we-sohoplace'], undefined);
  assert.deepEqual(m.members['person:jane-star'], [['closed-1999', 'o'], ['old-hit-2015', 'o']]);
  assert.equal(m.members['person:west-only'], undefined);
  assert.deepEqual(m.members['person:odd-row'], [['running-2025', 'c']]);
  assert.deepEqual(m.members.site, ['closed-1999', 'offb-2026', 'old-hit-2015', 'running-2025']);
  assert.equal(m.labels['theater:ob-public'], 'The Public Theater');
  assert.equal(m._ts, '2026-12-20T00:00:00Z');
});

test('planFollowEvents: first run seeds everything', () => {
  const plan = planFollowEvents({ existingPairs: [], membership: buildFollowMembership(base()) });
  assert.equal(plan.firstRun, true);
  assert.equal(plan.alerting, 0);
  assert.ok(plan.rows.length > 5 && plan.rows.every(r => r.seeded));
  assert.deepEqual(plan.rows.at(-1), { key: 'site', show_id: BASELINE_SHOW, label: null, show_title: null, credit: null, seeded: true });
});

test('planFollowEvents: a brand-new show alerts its theater, its cast and the NYT tag; nothing old re-alerts', () => {
  const before = buildFollowMembership(base());
  const input = base();
  input.feedShows.push(feedShow('new-musical-2027', { st: 'upcoming', tg: ['nyt-pick'] }));
  input.theaters[0].rows.push(['new-musical-2027']);
  input.people['jane-star'].c.push({ i: 'new-musical-2027', k: 'o' });
  const plan = planFollowEvents({ existingPairs: pairsOf(before), membership: buildFollowMembership(input) });
  assert.deepEqual(news(plan), [
    'person:jane-star|new-musical-2027',
    'tag:nyt-pick|new-musical-2027',
    'theater:b-palace|new-musical-2027',
  ]);
  const site = plan.rows.find(r => r.key === 'site');
  assert.equal(site.seeded, true);
  const t = plan.rows.find(r => r.key === 'theater:b-palace');
  assert.equal(t.label, 'Palace Theatre');
  assert.equal(t.show_title, 'NEW-MUSICAL-2027');
});

test('planFollowEvents: a venue fix on an existing show, a late opening credit and a renamed slug stay quiet', () => {
  const before = buildFollowMembership(base());
  const input = base();
  input.theaters[1].rows.push(['running-2025']);           // venue correction
  input.people['late-add'] = { n: 'Late Add', c: [{ i: 'running-2025', k: 'o' }] }; // backfilled opening credit
  input.people['jane-starr'] = input.people['jane-star'];   // slug rename
  delete input.people['jane-star'];
  const plan = planFollowEvents({ existingPairs: pairsOf(before), membership: buildFollowMembership(input) });
  assert.deepEqual(news(plan), []);
});

test('planFollowEvents: a replacement joining a running show alerts; a closed show never does', () => {
  const before = buildFollowMembership(base());
  const input = base();
  input.people['new-lead'] = { n: 'New Lead', c: [{ i: 'running-2025', k: 'r' }, { i: 'closed-1999', k: 'c' }] };
  input.feedShows[1].tg = ['nyt-pick'];
  const plan = planFollowEvents({ existingPairs: pairsOf(before), membership: buildFollowMembership(input) });
  assert.deepEqual(news(plan), ['person:new-lead|running-2025', 'tag:nyt-pick|running-2025']);
});

test('planFollowEvents: per-key, per-show and per-run brakes record as seeded with a warning', () => {
  const before = buildFollowMembership(base());
  const input = base();
  const many = Array.from({ length: MAX_ALERTS_PER_KEY + 1 }, (_, i) => `brand-new-${i}`);
  for (const id of many) input.feedShows.push(feedShow(id, { st: 'announced' }));
  input.people['busy-actor'] = { n: 'Busy Actor', c: many.map(i => ({ i, k: 'o' })) };
  for (let i = 0; i <= MAX_JOINS_PER_SHOW; i++) input.people[`joiner-${i}`] = { n: `J${i}`, c: [{ i: 'running-2025', k: 'c' }] };
  const plan = planFollowEvents({ existingPairs: pairsOf(before), membership: buildFollowMembership(input) });
  assert.deepEqual(news(plan), []);
  assert.equal(plan.warnings.length, 2);

  const flood = base();
  for (let i = 0; i <= MAX_ALERTS_PER_RUN; i++) {
    flood.feedShows.push(feedShow(`flood-${i}`));
    flood.theaters.push({ slug: `ob-flood-${i}`, title: `Flood ${i}`, market: 'nyc', rows: [[`flood-${i}`]] });
  }
  const p2 = planFollowEvents({ existingPairs: pairsOf(before), membership: buildFollowMembership(flood) });
  assert.equal(p2.alerting, 0);
  assert.match(p2.warnings.join(' '), /more than normal/);
});

test('planFollowEvents: a first run that died midway (even inside its site rows) seeds again on the retry', () => {
  const m = buildFollowMembership(base());
  const all = [...pairsOf(m)].filter(p => p !== `site|${BASELINE_SHOW}`);
  const partial = new Set([...all.filter(p => !p.startsWith('site|')), ...all.filter(p => p.startsWith('site|')).slice(0, 2)]);
  const input = base();
  input.people['jane-star'].c.push({ i: 'running-2025', k: 'c' });
  const plan = planFollowEvents({ existingPairs: partial, membership: buildFollowMembership(input) });
  assert.equal(plan.firstRun, true);
  assert.equal(plan.alerting, 0);
  assert.ok(plan.rows.some(r => r.show_id === BASELINE_SHOW));
});

test('planFollowEvents: cast and venue announced after the title arrive as news while the show is fresh', () => {
  const input = base();
  input.feedShows.push(feedShow('listed-2027', { st: 'upcoming' }));
  input.feedShows.push(feedShow('opened-recently', { st: 'open' }));
  const before = buildFollowMembership(input);
  const seenAt = new Map([['opened-recently', NOW - 10 * DAY], ['running-2025', NOW - (FRESH_DAYS + 5) * DAY]]);
  input.theaters[0].rows.push(['listed-2027']);                                   // venue named later
  input.people['jane-star'].c.push({ i: 'listed-2027', k: 'o' });                 // cast named later
  input.people['new-face'] = { n: 'New Face', c: [{ i: 'opened-recently', k: 'o' }, { i: 'running-2025', k: 'o' }] };
  const plan = planFollowEvents({ existingPairs: pairsOf(before), membership: buildFollowMembership(input), siteSeenAt: seenAt, now: NOW });
  assert.deepEqual(news(plan), [
    'person:jane-star|listed-2027',
    'person:new-face|opened-recently',
    'theater:b-palace|listed-2027',
  ]);
});

test('validateMembership: rejects thin or shrunken files', () => {
  const big = { members: { site: Array.from({ length: 200 }, (_, i) => `s${i}`) } };
  for (let i = 0; i < 60; i++) big.members[`theater:b-${i}`] = ['s1'];
  for (let i = 0; i < 1000; i++) big.members[`person:p-${i}`] = ['s1'];
  assert.equal(validateMembership(big), null);
  assert.equal(validateMembership(big, { existingSiteShows: 300 }), null);
  assert.match(validateMembership(big, { existingSiteShows: 401 }), /under half/);
  assert.match(validateMembership(buildFollowMembership(base())), /only 4 shows/);
  const noPeople = { members: { ...big.members } };
  for (const k of Object.keys(noPeople.members)) if (k.startsWith('person:')) delete noPeople.members[k];
  assert.match(validateMembership(noPeople), /performers/);
});
