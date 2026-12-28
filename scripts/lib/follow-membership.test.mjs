import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const {
  buildFollowMembership: build, buildHonorFacts, membershipPairs, planFollowEvents, isFollowKey,
  MAX_ALERTS_BY_KEY, MAX_CAST_PER_FRESH_SHOW, MAX_ALERTS_PER_RUN, FRESH_DAYS, GOLD_MIN_REVIEWS, BASELINE_SHOW,
  validateMembership, buildFollowPeople,
} = require('./follow-membership.js');

/** Every honor earned just now, unless a test sets its own facts. */
const buildFollowMembership = input => {
  const m = build(input);
  m.honors = Object.fromEntries(m.members.site.map(id => [id, { nyt: '2026-12-19', own: GOLD_MIN_REVIEWS }]));
  return m;
};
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
const MARKERS = ['', ':tag:critical-gold', ':tag:new-broadway'].map(s => `site|${BASELINE_SHOW}${s}`);
/** follow_events after a completed run over m (markers included). */
const pairsOf = m => new Set([...membershipPairs(m).map(p => `${p.key}|${p.showId}`), ...MARKERS]);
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
  assert.deepEqual(plan.rows.slice(-3).map(r => `${r.key}|${r.show_id}`), MARKERS);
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
    'tag:new-broadway|new-musical-2027',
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

test('planFollowEvents: data catching up on a long-running show is never news, whatever the kind of follow', () => {
  const input = base();
  input.feedShows.push(feedShow('buena-vista-social-club-2025', { od: '2025-03-19', ps: '2025-02-21' }));
  input.feedShows.push(feedShow('undated-open'));
  const before = buildFollowMembership(input);
  // The real Dec 23 row: joined Oct 6, first in our data 11 weeks later as a "current" credit.
  input.people['eric-parra'] = { n: 'Eric Parra', c: [{ i: 'buena-vista-social-club-2025', k: 'c' }, { i: 'undated-open', k: 'r' }, { i: 'closed-1999', k: 'c' }] };
  input.feedShows.at(-2).tg = ['nyt-pick'];                                        // pick tagged late
  input.feedShows.push(feedShow('listed-late-2019', { od: '2019-05-01', tg: ['nyt-pick'] })); // old show new to the site
  input.theaters[0].rows.push(['listed-late-2019'], ['undated-open']);
  const plan = planFollowEvents({ existingPairs: pairsOf(before), membership: buildFollowMembership(input), now: NOW });
  assert.deepEqual(news(plan), []);
  assert.ok(plan.rows.some(r => r.key === 'person:eric-parra' && r.seeded), 'recorded, so it can never alert later');
});

test('planFollowEvents: per-key, per-show and per-run brakes record as seeded with a warning', () => {
  const before = buildFollowMembership(base());
  const input = base();
  const many = Array.from({ length: MAX_ALERTS_BY_KEY['tag:new-broadway'] + 1 }, (_, i) => `brand-new-${i}`);
  for (const id of many) input.feedShows.push(feedShow(id, { st: 'announced' }));
  input.people['busy-actor'] = { n: 'Busy Actor', c: many.map(i => ({ i, k: 'o' })) };
  input.feedShows.push(feedShow('big-cast', { st: 'previews' }));
  for (let i = 0; i <= MAX_CAST_PER_FRESH_SHOW; i++) input.people[`joiner-${i}`] = { n: `J${i}`, c: [{ i: 'big-cast', k: 'c' }] };
  const plan = planFollowEvents({ existingPairs: pairsOf(before), membership: buildFollowMembership(input) });
  assert.deepEqual(news(plan), []);
  assert.equal(plan.warnings.length, 3); // the actor, the new-Broadway tag and the cast list

  const flood = base();
  for (let i = 0; i <= MAX_ALERTS_PER_RUN; i++) {
    flood.feedShows.push(feedShow(`flood-${i}`, { st: 'upcoming' }));
    flood.theaters.push({ slug: `ob-flood-${i}`, title: `Flood ${i}`, market: 'nyc', rows: [[`flood-${i}`]] });
  }
  const p2 = planFollowEvents({ existingPairs: pairsOf(before), membership: buildFollowMembership(flood) });
  assert.equal(p2.alerting, 0);
  assert.match(p2.warnings.join(' '), /more than normal/);
});

test('planFollowEvents: a first run that died midway (even inside its site rows) seeds again on the retry', () => {
  const m = buildFollowMembership(base());
  const all = [...pairsOf(m)].filter(p => !MARKERS.includes(p));
  const partial = new Set([...all.filter(p => !p.startsWith('site|')), ...all.filter(p => p.startsWith('site|')).slice(0, 2)]);
  const input = base();
  input.people['jane-star'].c.push({ i: 'running-2025', k: 'c' });
  const plan = planFollowEvents({ existingPairs: partial, membership: buildFollowMembership(input) });
  assert.equal(plan.firstRun, true);
  assert.equal(plan.alerting, 0);
  assert.ok(plan.rows.some(r => r.show_id === BASELINE_SHOW));
});

test('planFollowEvents: news on a show stays news until FRESH_DAYS after it opened', () => {
  const on = days => new Date(NOW - days * DAY).toISOString().slice(0, 10);
  const input = base();
  input.feedShows.push(
    feedShow('listed-2027', { st: 'upcoming', od: '2027-04-01' }),
    feedShow('long-previews', { st: 'previews', ps: on(FRESH_DAYS + 20) }),
    feedShow('opened-recently', { od: on(FRESH_DAYS - 2) }),
    feedShow('opened-a-while-ago', { od: on(FRESH_DAYS + 2) }),
    feedShow('no-opening-night', { ps: on(5) }),
  );
  const before = buildFollowMembership(input);
  const ids = input.feedShows.slice(5).map(s => s.id);
  for (const id of ids) input.theaters[0].rows.push([id]);
  input.people['new-face'] = { n: 'New Face', c: ids.map(i => ({ i, k: 'o' })) };
  for (const s of input.feedShows.slice(5)) s.tg = ['nyt-pick'];
  const plan = planFollowEvents({ existingPairs: pairsOf(before), membership: buildFollowMembership(input), now: NOW });
  const want = ids.filter(id => id !== 'opened-a-while-ago');
  assert.deepEqual(news(plan), [
    ...['person:new-face', 'tag:nyt-pick'].flatMap(k => want.map(id => `${k}|${id}`)),
    'theater:b-palace|listed-2027', 'theater:b-palace|long-previews', // "Just announced at" is only true before opening
  ].sort());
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

const gold = (rc = GOLD_MIN_REVIEWS, l = 'Critical Gold') => ({ cr: { l, rc } });

test('tag:critical-gold: the top rating counts only with enough reviews, New York only', () => {
  const input = base();
  input.feedShows.push(
    feedShow('gold-2026', gold()), feedShow('gold-offb-2026', { cat: 'off-broadway', ...gold(30) }),
    feedShow('thin-2026', gold(GOLD_MIN_REVIEWS - 1)), feedShow('good-2026', gold(40, 'Recommended')), feedShow('london-gold-2026', { cat: 'west-end', ...gold(40) }),
  );
  assert.deepEqual(buildFollowMembership(input).members['tag:critical-gold'], ['gold-2026', 'gold-offb-2026']);
});

test('tag:critical-gold: a show that just opened alerts when it reaches the bar; an old one does not', () => {
  const day = n => new Date(NOW - n * DAY).toISOString().slice(0, 10);
  const input = base();
  input.feedShows.push(feedShow('earlier-2026', { od: day(200), ...gold() }), feedShow('tonight-2026', { od: day(1), ...gold(6) }), feedShow('spring-2026', { od: day(200), ...gold(6) }));
  const before = pairsOf(buildFollowMembership(input));
  for (const s of input.feedShows) if (s.cr) s.cr.rc = 30;
  assert.deepEqual(news(planFollowEvents({ existingPairs: before, membership: buildFollowMembership(input), now: NOW })), ['tag:critical-gold|tonight-2026']);
});

test('tag:new-broadway: a newly announced Broadway show alerts once; Off-Broadway, opened, recategorized and renamed ones do not', () => {
  const input = base();
  input.feedShows.push(feedShow('moved-2027', { st: 'upcoming', cat: 'off-broadway' }), feedShow('old-name-2027', { st: 'upcoming' }));
  const before = pairsOf(buildFollowMembership(input));
  input.feedShows = input.feedShows.filter(s => s.id !== 'old-name-2027');
  delete input.feedShows.find(s => s.id === 'moved-2027').cat;
  input.feedShows.push(
    feedShow('brand-new-2027', { st: 'announced' }), feedShow('new-offb-2027', { st: 'announced', cat: 'off-broadway' }),
    feedShow('just-opened-2026', { od: '2026-12-19' }), feedShow('old-name-2028', { st: 'upcoming' }),
  );
  const m = buildFollowMembership(input);
  const plan = planFollowEvents({ existingPairs: before, membership: m, now: NOW });
  assert.deepEqual(news(plan), ['tag:new-broadway|brand-new-2027']);
  for (const r of plan.rows) before.add(`${r.key}|${r.show_id}`);
  assert.equal(planFollowEvents({ existingPairs: before, membership: m, now: NOW }).rows.length, 0);
});

test('a tag added to the app later is seeded until its marker is written, even after a run that died midway or found it empty', () => {
  const input = base();
  const m0 = buildFollowMembership(input);
  assert.deepEqual(m0.members['tag:critical-gold'], []);
  const launched = new Set([...pairsOf(m0)].filter(p => !/tag:(critical-gold|new-broadway)/.test(p)));
  const first = planFollowEvents({ existingPairs: launched, membership: m0, now: NOW });
  assert.equal(first.firstRun, false);
  assert.equal(first.alerting, 0);
  assert.ok(first.rows.some(r => r.show_id === `${BASELINE_SHOW}:tag:critical-gold`), 'an empty tag still gets its marker');

  input.feedShows.push(feedShow('soon-2027', { st: 'upcoming', ...gold() }), feedShow('soon-2-2027', { st: 'upcoming', ...gold() }));
  const m = buildFollowMembership(input);
  // Died after one of the tag's rows: no marker, so the rest is still seeded.
  const half = planFollowEvents({ existingPairs: new Set([...launched, 'tag:critical-gold|soon-2027']), membership: m, now: NOW });
  assert.equal(half.alerting, 0);
  // Marker on file: the same show is news.
  const done = planFollowEvents({ existingPairs: new Set([...launched, ...MARKERS]), membership: m, now: NOW });
  assert.ok(news(done).includes('tag:critical-gold|soon-2027'));
});

test('tag:new-broadway: a revival years after a show that left the site is still new', () => {
  const input = base();
  input.feedShows.push(feedShow('chicago-2027', { st: 'announced' }));
  const plan = planFollowEvents({ existingPairs: new Set([...pairsOf(buildFollowMembership(base())), 'site|chicago-1996']), membership: buildFollowMembership(input), now: NOW });
  assert.deepEqual(news(plan), ['tag:new-broadway|chicago-2027']);
});

test('follow people: every performer is listed; only an opening credit on a new show is a suggestion', () => {
  const now = Date.parse('2026-12-23T12:00:00Z');
  const membership = {
    labels: { 'person:star': 'Star', 'person:old-hand': 'Old Hand', 'person:replacement': 'Replacement', 'person:one-credit': 'One Credit', 'person:retired': 'Retired', 'theater:b-x': 'X' },
    shows: {
      'soon-2027': { t: 'Soon', st: 'announced' },
      'fresh-2026': { t: 'Fresh', st: 'open', d: '2026-11-20' },
      'long-runner-2003': { t: 'Long Runner', st: 'open', d: '2003-10-30' },
      'gone-2026': { t: 'Gone', st: 'closed', d: '2026-11-20' },
      ...Object.fromEntries(['2025', '2024', '2023'].map(y => [`gone-${y}`, { t: 'Gone', st: 'closed', d: `${y}-01-01` }])),
    },
    members: {
      site: ['soon-2027'],
      'theater:b-x': ['soon-2027'],
      'person:star': [['gone-2026', 'o'], ['soon-2027', 'o']],
      'person:old-hand': [['long-runner-2003', 'o'], ['gone-2026', 'o'], 'fresh-2026'],
      'person:replacement': [['fresh-2026', 'r']],
      'person:one-credit': [['fresh-2026', 'o']],
      'person:retired': [['gone-2026', 'o'], ['gone-2025', 'o'], ['gone-2024', 'o'], ['gone-2023', 'o']],
    },
  };
  const { all, suggested } = buildFollowPeople(membership, now);
  assert.deepEqual(all, [['old-hand', 'Old Hand', 3], ['star', 'Star', 2], ['one-credit', 'One Credit', 1], ['replacement', 'Replacement', 1], ['retired', 'Retired', 4]]);
  assert.deepEqual(suggested, [['star', 'Star', 'Soon'], ['one-credit', 'One Credit', 'Fresh']]);
});

test('honors: a returning run wearing its first run\'s pick or gold is quiet; one earned now alerts; no facts waits', () => {
  const run = facts => {
    const input = base();
    const before = pairsOf(buildFollowMembership(input));
    input.feedShows.push(feedShow('back-again-2026', { cat: 'off-broadway', od: '2026-12-15', tg: ['nyt-pick'], cr: { l: 'Critical Gold', rc: 26 } }));
    const m = buildFollowMembership(input);
    if (facts) m.honors = buildHonorFacts(m, facts); else delete m.honors;
    return planFollowEvents({ existingPairs: before, membership: m, now: NOW });
  };
  const own = (n, publishDate = '2026-12-16') => Array.from({ length: n }, () => ({ showId: 'back-again-2026', outletId: 'x', publishDate }));
  const nyt = o => ({ showId: 'back-again-2026', outletId: 'nytimes', designation: 'Critics_Pick', publishDate: '2026-12-16', ...o });
  const carried = { inheritedFromShowId: 'back-again-off-broadway-2025' };
  const honorRows = plan => plan.rows.filter(r => /^tag:(nyt|critical)/.test(r.key)).length;
  // Quiet, and left unrecorded so it can still alert once this run earns it.
  for (const facts of [
    [nyt({ publishDate: '2026-09-30', ...carried }), ...own(2)],
    [nyt(carried), ...own(GOLD_MIN_REVIEWS - 1)],
    [nyt({ publishDate: '2026-09-30' }), nyt({ designation: null }), ...own(5), ...own(GOLD_MIN_REVIEWS, '2026-09-30')],
    [nyt({ publishDate: null })],
    [],
    null,
  ]) {
    assert.deepEqual(news(run(facts)), []);
    assert.equal(honorRows(run(facts)), 0);
  }
  assert.deepEqual(news(run([nyt(), ...own(GOLD_MIN_REVIEWS)])), ['tag:critical-gold|back-again-2026', 'tag:nyt-pick|back-again-2026']);
  assert.deepEqual(news(run([nyt({ publishDate: 'December 16th, 2026' })])), ['tag:nyt-pick|back-again-2026']);
  assert.match(run(null).warnings.join(), /honor facts/);
});
