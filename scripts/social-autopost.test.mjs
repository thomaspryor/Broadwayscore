// LIVE-DATA-LANE: reads data/shows.json (read by the test). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
// Unit tests for scripts/social-autopost/ (BRO-6242): which posts fire, when,
// that every caption fits its network, and that the card's badge CSS is the
// site's. Offline: no Buffer, no browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// These tests cover floors, backfill, routing and touring machinery with fixture shows that carry no public
// show file, so the Broadway + notable-only gate (BRO-7413) is off here; scripts/social-autopost/notability.test.mjs
// proves the gate itself.
require('./social-autopost/config.js').NOTABLE_ONLY.enabled = false;
const sel = require('./social-autopost/select.js');
// Runs fn with the live config's West End accounts filled in (dummy ids), so Off-West End
// shows have somewhere to post (BRO-6932: they never fall back to the Broadway accounts).
const withWestEnd = fn => {
  const sets = require('./social-autopost/config.js').CHANNEL_SETS;
  const prev = sets['west-end'];
  sets['west-end'] = Object.fromEntries(Object.keys(sets.broadway).map(svc => [svc, `we-${svc}`]));
  try { return fn(); } finally { sets['west-end'] = prev; }
};
const { buildCaptions, postMarkers, showUrl, LIMITS, shortBudget } = require('./social-autopost/captions.js');
const { isUsablePoster, artVerdict, originalUrl, candidatesFor, sameTitle } = require('./social-autopost/art.js');
const { buildCardHtml, SITE_CSS } = require('./social-autopost/render.js');
const { metadataFor } = require('./social-autopost/buffer.js');
const { breakdownFor, pendingRetries, abandonRetries, postsToVerify } = require('./social-autopost/run.js');

const getOutletTier = id => Number(id.split('-')[0].slice(1));
const reviews = (t1, t2, t3) => [
  ...Array.from({ length: t1 }, (_, i) => ({ outletId: `t1-${i}`, assignedScore: 85, scoreConfidence: 'high' })),
  ...Array.from({ length: t2 }, (_, i) => ({ outletId: `t2-${i}`, assignedScore: 80, scoreConfidence: 'high' })),
  ...Array.from({ length: t3 }, (_, i) => ({ outletId: `t3-${i}`, assignedScore: 75, scoreConfidence: 'high' })),
];
const show = over => ({ id: 'x-2026', slug: 'x', title: 'X', category: 'broadway', type: 'musical', status: 'open', venue: 'Palace Theatre', openingDate: '2026-11-05', ...over });
const empty = { posts: [] };
const base = (s, over = {}) => ({ shows: [s], ledger: empty, slim: { [s.id]: { cs: 81.6, rc: 14 } }, getOutletTier, reviewsByShow: { [s.id]: reviews(3, 3, 8) }, ...over });

test('zonedTime handles both sides of a DST change', () => {
  assert.equal(sel.zonedTime('2026-07-01', 10, 'America/New_York').toISOString(), '2026-07-01T14:00:00.000Z');
  assert.equal(sel.zonedTime('2026-12-01', 10, 'America/New_York').toISOString(), '2026-12-01T15:00:00.000Z');
  assert.equal(sel.zonedTime('2026-07-01', 10, 'Europe/London').toISOString(), '2026-07-01T09:00:00.000Z');
});

test('the post is due at 10:00 local the morning after opening night', () => {
  assert.equal(new Date(sel.morningAfter(show())).toISOString(), '2026-11-06T15:00:00.000Z'); // 10:00 EST
  assert.equal(new Date(sel.morningAfter(show({ category: 'west-end', openingDate: '2026-11-05' }))).toISOString(), '2026-11-06T10:00:00.000Z');
});

test('nothing is created more than ~1h before the slot; at the slot it is due', () => {
  const s = show();
  assert.equal(sel.findScoreEvents({ ...base(s), now: Date.parse('2026-11-06T13:30:00Z') }).length, 0, '90 min early');
  const ev = sel.findScoreEvents({ ...base(s), now: Date.parse('2026-11-06T14:00:00Z') });
  assert.equal(ev.length, 1, '60 min early: created now');
  assert.equal(ev[0].dueAt.toISOString(), '2026-11-06T15:00:00.000Z');
  assert.equal(sel.findScoreEvents({ ...base(s), now: Date.parse('2026-11-06T14:00:00Z'), ledger: { posts: [{ type: 'score', showId: s.id }] } }).length, 0, 'already posted');
});

test('a score that settles later posts in the daytime window, within 10 days', () => {
  const s = show();
  const late = sel.findScoreEvents({ ...base(s), now: Date.parse('2026-11-08T03:00:00Z') }); // 22:00 New York
  assert.equal(late[0].dueAt.toISOString(), '2026-11-08T14:00:00.000Z'); // next 09:00 local
  assert.equal(sel.findScoreEvents({ ...base(s), now: Date.parse('2026-11-15T15:00:00Z') }).length, 1, 'day 9');
  assert.equal(sel.findScoreEvents({ ...base(s), now: Date.parse('2026-11-16T16:00:00Z') }).length, 0, 'too old');
});

test('every score is posted, but only once the gate passes and the site shows a score', () => {
  const s = show();
  const now = Date.parse('2026-11-06T15:00:00Z');
  const low = sel.findScoreEvents({ ...base(s, { reviewsByShow: { [s.id]: reviews(3, 3, 8).map(r => ({ ...r, assignedScore: 30 })) }, slim: { [s.id]: { cs: 31, rc: 14 } } }), now });
  assert.equal(low.length, 1, 'low scores post too');
  assert.equal(sel.findScoreEvents({ ...base(s, { reviewsByShow: { [s.id]: reviews(2, 3, 9) } }), now }).length, 0, 'T1 short');
  assert.equal(sel.findScoreEvents({ ...base(s, { slim: {} }), now }).length, 0, 'no site score yet');
});

test('Off-Broadway needs 8 reviews and no tier-1 (BRO-6920); Off-West End uses the London floors', () => {
  const now = Date.parse('2026-11-06T15:00:00Z');
  const ob = show({ category: 'off-broadway' });
  assert.equal(sel.findScoreEvents({ ...base(ob, { reviewsByShow: { [ob.id]: reviews(0, 2, 6) } }), now }).length, 1, 'no tier-1 review needed');
  assert.equal(sel.findScoreEvents({ ...base(ob, { reviewsByShow: { [ob.id]: reviews(2, 2, 3) } }), now }).length, 0, '7 reviews is short');
  assert.equal(sel.findScoreEvents({ ...base(ob, { reviewsByShow: { [ob.id]: reviews(0, 1, 7) } }), now }).length, 0, 'T2 short');
  const owe = show({ category: 'off-west-end' });
  const ow = { ...base(owe), now: Date.parse('2026-11-06T10:00:00Z') };
  withWestEnd(() => {
    assert.equal(sel.findScoreEvents({ ...ow, reviewsByShow: { [owe.id]: reviews(2, 3, 5) } }).length, 0, 'T1 short');
    assert.equal(sel.findScoreEvents({ ...ow, reviewsByShow: { [owe.id]: reviews(3, 2, 2) } }).length, 0, '7 reviews is short');
    assert.equal(sel.findScoreEvents({ ...ow, reviewsByShow: { [owe.id]: reviews(3, 2, 3) } }).length, 1);
  });
});

test('Off-Broadway under 8 reviews posts once every known review is in, a week on, with a tier-1 critic (BRO-6932)', () => {
  const ob = show({ category: 'off-broadway', openingDate: '2026-11-05' });
  const pub = cov => ({ [ob.id]: { cs: 78, rc: 6, ...(cov ? { cov: { state: cov, liveCount: 6, candidateCount: 6 } } : {}) } });
  const ctx = (cov, rv, now) => ({ reviewsByShow: { [ob.id]: rv }, slim: pub(cov), getOutletTier, shows: [ob], now: Date.parse(now) });
  const week = '2026-11-12T15:00:00Z', day3 = '2026-11-08T15:00:00Z';
  assert.equal(sel.scoreSettled(ob, ctx('complete', reviews(2, 1, 3), week)).ok, true, 'In the Heights shape: 6 reviews, 2 tier-1, census complete');
  assert.equal(sel.scoreSettled(ob, ctx('complete', reviews(2, 1, 3), week)).gate.coverageComplete, true);
  assert.equal(sel.scoreSettled(ob, ctx('incomplete', reviews(2, 1, 3), week)).ok, false, 'a known review is still missing');
  assert.equal(sel.scoreSettled(ob, ctx(null, reviews(2, 1, 3), week)).ok, false, 'no census yet');
  assert.equal(sel.scoreSettled(ob, ctx('complete', reviews(2, 1, 3), day3)).ok, false, 'too soon: late reviews still land');
  assert.equal(sel.scoreSettled(ob, ctx('complete', reviews(0, 2, 4), week)).ok, false, 'no tier-1 critic: too small');
  assert.equal(sel.scoreSettled(ob, ctx('complete', reviews(1, 1, 2), week)).ok, false, '4 reviews is too few');
  assert.equal(sel.scoreSettled(ob, ctx('complete', reviews(0, 2, 6), day3)).ok, true, '8 reviews needs no census');
  const bw = show({ category: 'broadway', openingDate: '2026-11-05' });
  assert.equal(sel.scoreSettled(bw, { ...ctx('complete', reviews(2, 1, 3), week), reviewsByShow: { [bw.id]: reviews(2, 1, 3) }, slim: { [bw.id]: { cs: 78, rc: 6, cov: { state: 'complete' } } } }).ok, false, 'Broadway keeps its floors');
});

test('London shows never post to the Broadway accounts; they wait for their own (BRO-6932, BRO-8085)', () => {
  const both = { broadway: { instagram: 'b1' }, 'west-end': { instagram: 'w1' } };
  const bwOnly = { broadway: { instagram: 'b1' }, 'west-end': {} };
  assert.deepEqual(routing.targetSets(show({ category: 'off-west-end' }), [], bwOnly), []);
  assert.deepEqual(routing.targetSets(show({ category: 'west-end' }), [], bwOnly), [], 'no fallback to the Broadway accounts (BRO-8085)');
  assert.deepEqual(routing.targetSets(show({ category: 'off-west-end' }), [], both), ['west-end']);
  assert.deepEqual(routing.targetSets(show({ category: 'west-end' }), [], both), ['west-end']);
  assert.equal(routing.postsToOwnSet(show({ category: 'west-end' }), bwOnly), false, 'no West End accounts: it posts nowhere');
  assert.equal(routing.postsToOwnSet(show({ category: 'off-broadway' }), bwOnly), true);
  // the live config has no West End accounts yet: no London show is even a candidate
  for (const category of ['off-west-end', 'west-end']) {
    const lon = show({ category });
    assert.equal(sel.isEligibleShow(lon), false, category);
    assert.equal(sel.findScoreEvents({ ...base(lon, { reviewsByShow: { [lon.id]: reviews(3, 3, 6) } }), now: Date.parse('2026-11-06T10:00:00Z') }).length, 0, category);
    assert.equal(withWestEnd(() => sel.isEligibleShow(lon)), true, category);
  }
});

test('roundup fills its rows with main-stage openings before Off shows, each best score first (BRO-6920)', () => {
  const mk = (id, category) => ({ id, category });
  const cands = [mk('ob1', 'off-broadway'), mk('ob2', 'off-broadway'), mk('b1', 'broadway'), mk('ob3', 'off-broadway'), mk('b2', 'broadway')];
  assert.deepEqual(sel.roundupFillOrder(cands, 'broadway').map(s => s.id), ['b1', 'b2', 'ob1', 'ob2', 'ob3']);
  const we = [mk('owe1', 'off-west-end'), mk('we1', 'west-end')];
  assert.deepEqual(sel.roundupFillOrder(we, 'west-end').map(s => s.id), ['we1', 'owe1']);
  assert.deepEqual(sel.roundupFillOrder([], 'broadway'), []);
});

test('opera, provisional and cancelled shows never post', () => {
  const now = Date.parse('2026-11-06T15:00:00Z');
  for (const over of [{ type: 'opera' }, { provisional: true }, { status: 'cancelled' }]) {
    const s = show(over);
    assert.equal(sel.findScoreEvents({ ...base(s), now }).length, 0, JSON.stringify(over));
  }
});

test('a transfer needs reviews of this run, not its earlier run', () => {
  const prior = show({ id: 'p-2025', openingDate: '2025-03-01', closingDate: '2025-06-01', category: 'west-end', venue: 'Apollo Theatre' });
  const s = show({ id: 't-2026', category: 'west-end', openingDate: '2026-10-20', venue: 'Gielgud Theatre', priorRuns: [{ id: 'p-2025', venue: 'Apollo Theatre', openingDate: '2025-03-01', closingDate: '2025-06-01' }] });
  const args = { shows: [prior, s], ledger: empty, now: Date.parse('2026-10-25T12:00:00Z'), slim: { [s.id]: { cs: 80, rc: 14 } }, getOutletTier };
  const old = reviews(3, 3, 8).map(r => ({ ...r, showId: s.id, publishDate: '2025-03-05' }));
  // West End accounts filled in: without them a London show posts nowhere (BRO-8085)
  assert.equal(withWestEnd(() => sel.findScoreEvents({ ...args, reviewsByShow: { [s.id]: old } })).length, 0, 'only old-run reviews');
  const fresh = reviews(3, 3, 8).map(r => ({ ...r, showId: s.id, publishDate: '2026-10-21' }));
  assert.equal(withWestEnd(() => sel.findScoreEvents({ ...args, reviewsByShow: { [s.id]: fresh } })).length, 1, 'reviews of this run');
});

test('same-morning posts are spaced 90 min apart and only the first is created now', () => {
  const now = Date.parse('2026-11-06T14:00:00Z');
  const evs = ['a', 'b', 'c'].map(id => ({ type: 'score', show: show({ id }), dueAt: new Date('2026-11-06T15:00:00Z') }));
  const ready = sel.scheduleEvents(evs, empty, now);
  assert.deepEqual(ready.map(e => e.show.id), ['a']);
  const t = evs.map(e => e.dueAt.getTime()).sort();
  assert.ok(t[1] - t[0] >= 90 * 6e4 && t[2] - t[1] >= 90 * 6e4);
});

test('a late post waits only until 90 min after the previous post, not 90 min after now', () => {
  // 2026-10-26: The Imaginary Invalid (due now+10 min) sat behind a 15:29:53 post and was
  // pushed to now+100 min on every run, outside the 70-min creation lead.
  const now = Date.parse('2026-10-26T16:21:40Z');
  const ledger = { posts: [{ type: 'score', showId: 'm', dueAt: '2026-10-26T15:29:53.000Z' }] };
  const evs = [{ type: 'score', show: show({ id: 'late' }), dueAt: new Date('2026-10-26T16:31:40Z') }];
  const ready = sel.scheduleEvents(evs, ledger, now);
  assert.deepEqual(ready.map(e => e.show.id), ['late']);
  assert.equal(ready[0].dueAt.toISOString(), '2026-10-26T16:59:53.000Z');
});

test('a post moved past a clash never lands less than 10 min from now', () => {
  const now = Date.parse('2026-10-26T16:00:00Z');
  const ledger = { posts: [{ type: 'score', showId: 'm', dueAt: new Date(now - 89 * 6e4).toISOString() }] };
  const evs = [{ type: 'score', show: show({ id: 'late' }), dueAt: new Date(now + 10 * 6e4) }];
  const ready = sel.scheduleEvents(evs, ledger, now);
  assert.ok(ready[0].dueAt.getTime() >= now + 10 * 6e4, ready[0].dueAt.toISOString());
});

test('a TodayTix poster is used only when its show name matches the title', () => {
  assert.equal(sameTitle('Derren Brown: Only Human', 'Derren Brown: Only Human'), true);
  assert.equal(sameTitle('The Great Gatsby', 'Great Gatsby'), true);
  assert.equal(sameTitle('Hadestown', 'The Imaginary Invalid'), false, 'recycled id');
  assert.equal(sameTitle('', 'X'), false);
});

test('first live run skips shows that opened more than 3 days ago', () => {
  const now = Date.parse('2026-11-10T15:00:00Z');
  const old = { type: 'score', show: show({ id: 'old', openingDate: '2026-11-01' }) };
  const fresh = { type: 'score', show: show({ id: 'fresh', openingDate: '2026-11-08' }) };
  const r = sel.splitBacklog([old, fresh], empty, now);
  assert.deepEqual(r.skip.map(e => e.show.id), ['old']);
  assert.deepEqual(r.post.map(e => e.show.id), ['fresh']);
  assert.equal(sel.splitBacklog([old], { posts: [{ showId: 'z' }] }, now).post.length, 1, 'only the very first run skips');
});

test('captions fit every network, carry the site numbers, link the right site, no em dashes', () => {
  const p = { show: show({ title: 'The Extraordinarily Long-Winded Musical Adventure of Somebody and Everybody Else', venue: 'Lunt-Fontanne Theatre' }), score: 86, tierId: 'must-see', tierLabel: 'Critical Gold', reviewCount: 38, breakdown: { rave: 25, positive: 11, mixed: 1, negative: 1 } };
  const c = buildCaptions(p);
  for (const net of Object.keys(LIMITS)) {
    assert.ok(xLength(net, c[net]) <= LIMITS[net], `${net} ${xLength(net, c[net])}`);
    assert.ok(!c[net].includes('—'), `${net} em dash`);
    for (const m of postMarkers(p.show)) assert.ok(m.test(c[net]), `${net} lacks dedupe marker ${m}`);
  }
  for (const net of ['twitter', 'bluesky']) {
    assert.ok(xLength(net, c[net]) <= shortBudget(net));
    assert.match(c[net], /has a Critic Score of 86 \(Critical Gold\) from 38 critics' reviews\./);
  }
  assert.match(c.facebook, /25 raves, 11 positive, 1 mixed, 1 negative/);
  assert.ok(!/https?:\/\//.test(c.instagram), 'Instagram captions cannot link');
  assert.match(showUrl(show({ category: 'west-end', slug: 'y' }), 'x'), /^https:\/\/westendscorecard\.com\/show\/y\?/);
  assert.match(showUrl(show({ category: 'off-broadway', slug: 'y' }), 'x'), /^https:\/\/broadwayscorecard\.com\/show\/y\?/);
});

test('score captions: X keeps the full title, verdict and split question with a long show link', () => {
  const s = show({ title: 'The 25th Annual Putnam County Spelling Bee', slug: 'the-25th-annual-putnam-county-spelling-bee-off-broadway' });
  const c = buildCaptions({ show: s, score: 77, tierId: 'recommended', tierLabel: 'Recommended', reviewCount: 32, breakdown: { rave: 10, positive: 10, mixed: 10, negative: 2 } });
  assert.ok(c.twitter.includes(s.title), 'full title kept on X');
  assert.match(c.twitter, /has a Critic Score of 77 \(Recommended\) from 32 critics' reviews\./);
  assert.match(c.twitter, /20 positive, 12 mixed or negative\. What's behind the split\?/);
  assert.ok(c.twitter.length > LIMITS.twitter, 'raw URL length would reject this valid X caption');
  assert.ok(xLength('twitter', c.twitter) <= shortBudget('twitter'));
  assert.ok(xLength('bluesky', c.bluesky) <= shortBudget('bluesky'));
});

test('dedupe path marker does not match a longer slug', () => {
  const [path] = postMarkers({ slug: 'proof' });
  assert.equal(path.test('see /show/proof-2000?utm_source=x'), false);
  assert.equal(path.test('see /show/proof?utm_source=x'), true);
  assert.equal(path.test('Full reviews: broadwayscorecard.com/show/proof (link in bio)'), true);
});

test('breakdown uses the site bar buckets with the market gold threshold', () => {
  const r = s => ({ s });
  // 65-69 is Positive on the site (blue badge band), so 69 is not Mixed.
  assert.deepEqual(breakdownFor([r(83), r(84.6), r(70), r(69), r(55), r(54), r(null)], 'broadway'), { rave: 2, positive: 2, mixed: 1, negative: 1 });
  assert.deepEqual(breakdownFor([r(84), r(85)], 'west-end'), { rave: 1, positive: 1, mixed: 0, negative: 0 }); // London gold is 85
});

test('breakdown counts by the critic verdict, falling back to the score band (BRO-6686)', () => {
  const rv = [{ s: 67, v: 'mixed' }, { s: 53, v: 'mixed' }, { s: 91, v: 'rave' }, { s: 78 }, { s: 48, v: 'pan' }];
  assert.deepEqual(breakdownFor(rv, 'off-broadway'), { rave: 1, positive: 1, mixed: 2, negative: 1 });
});

test('poster rules: a portrait at least 440 px wide, confirmed by the vision check', () => {
  assert.equal(isUsablePoster({ width: 480, height: 720 }), true);
  assert.equal(isUsablePoster({ width: 300, height: 450 }), false, 'too small');
  assert.equal(isUsablePoster({ width: 1080, height: 1080 }), false, 'square key art');
  assert.equal(artVerdict({ match: true }).ok, true);
  assert.equal(artVerdict({ match: false, confidence: 'low' }).ok, false, 'a low-confidence no still fails');
  assert.equal(artVerdict({ skipped: true }).ok, false, 'unverified art is not used');
  assert.equal(originalUrl('https://images.ctfassets.net/a/b/c/x.jpg?w=1920&fm=webp'), 'https://images.ctfassets.net/a/b/c/x.jpg');
  const show = { id: 's', todaytixId: 48323, images: { poster: '/images/shows/s/poster.jpg' } };
  const order = c => c.url ? 'source' : c.todaytixId ? 'todaytix' : 'local';
  assert.deepEqual(candidatesFor(show, { s: { poster: 'https://images.ctfassets.net/a/b/c/p.jpg?w=300' } }).map(order), ['source', 'todaytix', 'local']);
  assert.deepEqual(candidatesFor({ ...show, todaytixId: null }, {}).map(order), ['local'], 'no TodayTix id: site copy only');
});

test("the card's badge CSS is exactly the site's (src/app/globals.css)", () => {
  const css = fs.readFileSync(new URL('../src/app/globals.css', import.meta.url), 'utf8');
  const norm = s => s.replace(/\s+/g, ' ').replace(/\s*([:;,()])\s*/g, '$1').trim();
  for (const [cls, body] of Object.entries(SITE_CSS)) {
    const m = css.match(new RegExp(`\\.${cls}\\s*\\{([^}]*)\\}`));
    assert.ok(m, `.${cls} not found in globals.css`);
    assert.equal(norm(body), norm(m[1]), `.${cls} drifted from globals.css`);
  }
});

test('card HTML escapes text, uses the market logo, crowns only gold, lists non-zero buckets', () => {
  const card = { market: 'west-end', title: '<b>Tom & Jerry</b>', venue: 'Gielgud', score: 88, tierId: 'must-see', tierLabel: 'Critical Gold', breakdown: { rave: 3, positive: 0, mixed: 1, negative: 0 }, poster: null };
  const html = buildCardHtml(card);
  assert.ok(html.includes('&lt;b&gt;Tom &amp; Jerry&lt;/b&gt;'));
  assert.ok(html.includes('class="score-must-see"') && html.includes('<svg'), 'gold badge with crown');
  assert.ok(html.includes('#f472b6'), 'West End pink');
  assert.ok(html.includes('3 Rave') && html.includes('1 Mixed') && !html.includes('0 Positive'));
  const green = buildCardHtml({ ...card, market: 'broadway', score: 78, tierId: 'recommended', tierLabel: 'Recommended' });
  assert.ok(green.includes('class="score-great"') && !green.includes('<svg'));
});

test('retries and read-backs pick the right ledger entries', () => {
  const now = Date.parse('2026-11-06T16:00:00Z');
  const e = over => ({ showId: 'x', dueAt: '2026-11-06T15:00:00Z', pending: { bluesky: 't' }, attempts: 1, channels: { instagram: { postId: 'p1' } }, ...over });
  assert.equal(pendingRetries({ posts: [e()] }, now).length, 1);
  assert.equal(pendingRetries({ posts: [e({ attempts: 3 })] }, now).length, 0, 'gave up');
  assert.equal(pendingRetries({ posts: [e({ dueAt: '2026-11-05T01:00:00Z' })] }, now).length, 0, 'stale');
  assert.equal(postsToVerify({ posts: [e()] }, now).length, 1, '1h after due');
  assert.equal(postsToVerify({ posts: [e({ dueAt: '2026-11-06T15:45:00Z' })] }, now).length, 0, 'not yet due + 30 min');
  assert.equal(postsToVerify({ posts: [e({ channels: { instagram: { postId: 'p1', result: 'sent' } } })] }, now).length, 0, 'already read back');
  const ledger = { posts: [e(), e({ showId: 'y', attempts: 3 })] };
  const gaveUp = abandonRetries(ledger, now);
  assert.equal(gaveUp.length, 1, 'a network out of attempts is reported once');
  assert.match(gaveUp[0], /^y: gave up on bluesky/);
  assert.equal(ledger.posts[1].pending, undefined);
  assert.deepEqual(ledger.posts[1].abandoned, ['bluesky']);
  assert.ok(ledger.posts[0].pending, 'still owed a retry');
  assert.equal(abandonRetries(ledger, now).length, 0, 'not reported again');
});

test('Buffer metadata: Instagram and Facebook get the required post type', () => {
  assert.deepEqual(metadataFor('instagram'), { instagram: { type: 'post', shouldShareToFeed: true } });
  assert.deepEqual(metadataFor('facebook'), { facebook: { type: 'post' } });
  assert.equal(metadataFor('bluesky'), undefined);
});

// ---------------------------------------------------------------------------
// Brief posts (BRO-6368): compare template, approval hash, cross-lane rule.
const briefs = require('./social-autopost/briefs.js');
const cap = require('./social-autopost/captions.js');
const bufferLib = require('./social-autopost/buffer.js');
const { buildCompareHtml } = require('./social-autopost/render.js');
const { publishEvent, entryMarkers } = require('./social-autopost/run.js');

const NOW = Date.parse('2026-10-26T15:00:00Z');
const london = show({ id: 'tc-west-end-2024', slug: 'tc-west-end-2024', title: 'The Curious Case', category: 'west-end', status: 'closed', openingDate: null, previewsStartDate: '2024-10-10' });
const offb = show({ id: 'tc-off-broadway-2026', slug: 'tc-off-broadway', title: 'The Curious Case', category: 'off-broadway', openingDate: '2026-10-21' });
const desc = (s, score, reviewCount) => ({ show: s, score, reviewCount, tierId: 'must-see' });
// X counts any link as 23 characters (t.co); every other network counts it in full.
const xLength = (net, text) => [...(net === 'twitter' ? text.replace(/https?:\/\/\S+/g, 'x'.repeat(23)) : text)].length;
const compare = (hook = '') => briefs.buildCompare({ descA: desc(london, 85, 26), descB: desc(offb, 77, 24), hook, now: NOW });

test('compare: orders by date, states only the facts, "so far" for a new opening, both links, every limit', () => {
  const c = compare();
  assert.equal(c.older.show.id, london.id);
  assert.equal(c.newer.show.id, offb.id);
  assert.deepEqual(c.facts, { [london.id]: { score: 85, reviewCount: 26 }, [offb.id]: { score: 77, reviewCount: 24 } });
  assert.equal(c.delta, 8);
  for (const [net, text] of Object.entries(c.captions)) {
    if (net === 'altText') continue;
    assert.ok(xLength(net, text) <= LIMITS[net], `${net} over its limit`);
    assert.ok(!/[—–]/.test(text), `${net} has a dash`);
    assert.ok(!/transfer/i.test(text), `${net} says transfer`);
    assert.match(text, /77 from 24 critics so far/);
    assert.match(text, /85 from 26 critics(?! so far)/);
    assert.ok(cap.compareMarkers(offb).every(m => m.test(text)), `${net} misses a compare marker`);
    assert.ok(!cap.SCORE_SENTENCE.test(text), `${net} reuses the score-post sentence`);
    assert.deepEqual(cap.strayNumbers(text, [85, 26, 77, 24, 8, 2024, 2026]), []);
  }
  assert.match(c.captions.facebook, /broadwayscorecard\.com\/show\/tc-off-broadway\?/);
  assert.match(c.captions.facebook, /westendscorecard\.com\/show\/tc-west-end-2024\?/);
  assert.match(c.captions.instagram, /was also reviewed in London/);
  // A score post never matches a compare post's markers, and the reverse.
  const score = buildCaptions({ show: offb, score: 77, reviewCount: 24, breakdown: { rave: 5, positive: 10, mixed: 5, negative: 4 } });
  assert.ok(!cap.compareMarkers(offb).every(m => m.test(score.twitter)));
});

const SHORT_CAVEAT = 'Two years apart, different cities and critics.';
const CAVEAT = "Two years apart, in different cities, with different critics, so the scores aren't a like-for-like comparison.";

test('compare caveat: on all five networks after the score lines, computed in words, no digits or dashes', () => {
  const c = compare('A new cast takes it on');
  for (const net of ['instagram', 'facebook', 'threads']) {
    const text = c.captions[net];
    assert.ok(text.includes(CAVEAT), `${net} misses the caveat`);
    assert.ok(text.indexOf(CAVEAT) > text.search(/85 from 26 critics/), `${net} caveat before the scores`);
  }
  // On X and Bluesky the closing question outranks the caveat: the caveat goes first (full, then short, then none).
  for (const net of ['twitter', 'bluesky']) assert.match(c.captions[net], /critics (warmed|warm) to it more\?/, `${net} lost its question`);
  const real = 'The Curious Case of Benjamin Button';
  const x = briefs.buildCompare({ descA: desc({ ...london, title: real }, 85, 26), descB: desc({ ...offb, title: real }, 77, 24), hook: '', now: NOW }).captions.twitter;
  assert.ok(!x.includes(CAVEAT) && x.includes(real) && /critics warmed to it more\?/.test(x), 'X drops the caveat before the title or the question');
  if (x.includes(SHORT_CAVEAT)) assert.ok(x.indexOf(SHORT_CAVEAT) > x.search(/85 from 26 critics/));
  assert.equal(cap.compareCaveat(offb, london, { short: true }), SHORT_CAVEAT);
  assert.equal(cap.compareCaveat({ ...offb, openingDate: '2024-03-01' }, london, { short: true }), 'Different cities and critics.');
  assert.equal(cap.compareCaveat({ ...offb, openingDate: '2021-01-01' }, offb, { short: true }), 'Five years apart, different critics.');
  assert.equal(cap.compareCaveat(offb, offb, { short: true }), null);
  assert.equal(cap.compareCaveat(offb, london), CAVEAT);
  assert.equal(cap.compareCaveat({ ...offb, openingDate: '2025-03-01' }, london), "A year apart, in different cities, with different critics, so the scores aren't a like-for-like comparison.");
  assert.equal(cap.compareCaveat({ ...offb, openingDate: '2024-03-01' }, london), "In different cities, with different critics, so the scores aren't a like-for-like comparison.");
  assert.equal(cap.compareCaveat({ ...offb, category: 'broadway' }, offb), "In different markets, with different critics, so the scores aren't a like-for-like comparison.");
  assert.equal(cap.compareCaveat({ ...offb, openingDate: '2021-01-01' }, offb), "Five years apart, with different critics, so the scores aren't a like-for-like comparison.");
  assert.equal(cap.compareCaveat({ ...offb }, offb), null, 'same year, same market: no caveat');
  for (const s of [cap.compareCaveat(offb, { ...london, previewsStartDate: '1990-01-01' })]) assert.ok(!/\d|[\u2013\u2014]/.test(s), s);
});

test('compare caveat: a short network drops it before any number, link or the title', () => {
  const longTitle = 'The Extraordinarily Long Title Of A Musical About Many Things';
  const a = { ...london, title: longTitle }, b = { ...offb, title: longTitle };
  const c = briefs.buildCompare({ descA: desc(a, 85, 26), descB: desc(b, 77, 24), hook: '', now: NOW });
  for (const net of ['twitter', 'bluesky']) {
    const text = c.captions[net];
    assert.ok(xLength(net, text) <= LIMITS[net], `${net} over its limit`);
    assert.match(text, /77 from 24 critics so far/);
    assert.match(text, /85 from 26 critics/);
    assert.match(text, /\/show\/tc-off-broadway\?/);
    // The question outranks the caveat and the full title: caveat first, then the title, then the question.
    assert.match(text, /critics (warmed|warm) to it more\?/, `${net} lost its question`);
    if (text.includes(SHORT_CAVEAT)) assert.ok(text.includes(longTitle), `${net} kept the caveat but shortened the title`);
    assert.ok(!text.includes(CAVEAT) || !text.includes(SHORT_CAVEAT));
  }
});

test('compare: refuses mismatched titles, same city, digits or links in the hook, stray numbers', () => {
  assert.throws(() => briefs.orderCompare(london, { ...offb, title: 'Other' }), /same title/);
  assert.throws(() => briefs.orderCompare(london, { ...offb, category: 'off-west-end' }), /one New York and one London/);
  assert.throws(() => compare('Now 10 points higher'), /hook/);
  assert.throws(() => compare('See https://x.com'), /hook/);
  assert.throws(() => compare('It is better than London'), /hook/);
  assert.equal(cap.validateHook('Two cities, one strange story.'), null);
  // The hook rides where there is room; on X the caveat outranks it.
  const hooked = compare('Two cities, one strange story.').captions;
  assert.ok(hooked.instagram.startsWith('Two cities') && hooked.facebook.startsWith('Two cities'));
  assert.ok(/warmed to it more\?/.test(hooked.twitter), 'X keeps the question');
  assert.deepEqual(cap.strayNumbers('Score 77 from 24, see broadwayscorecard.com/show/x-2026 #Theatre2026', [77, 24]), []);
  assert.deepEqual(cap.strayNumbers('Score 78 from 24', [77, 24]), ['78']);
});

test('brief hash: stable across key order, changes with any fact; facts-changed lines', () => {
  const m = { a: 1, b: { c: [1, 2], d: 'x' } };
  assert.equal(briefs.hashManifest(m), briefs.hashManifest({ b: { d: 'x', c: [1, 2] }, a: 1 }));
  assert.notEqual(briefs.hashManifest(m), briefs.hashManifest({ ...m, a: 2 }));
  assert.match(briefs.hashManifest(m), briefs.HASH_RE);
  const was = { a: { score: 77, reviewCount: 24 } };
  assert.deepEqual(briefs.factChanges(was, { a: { score: 77, reviewCount: 24 } }), []);
  assert.deepEqual(briefs.factChanges(was, { a: { score: 77, reviewCount: 25 } }), ['a: reviewCount was 24, is now 25']);
  assert.equal(briefs.factChanges(was, {}).length, 1);
});

test('brief dedupe: same hash ever, same pair within 30 days', () => {
  const pair = briefs.pairKey([offb.id, london.id]);
  assert.equal(pair, briefs.pairKey([london.id, offb.id]));
  const ledger = { posts: [{ type: 'brief', hash: 'aaaaaaaaaaaa', pair, dueAt: '2026-10-10T14:00:00Z' }] };
  assert.ok(briefs.briefConflicts(ledger, { hash: 'aaaaaaaaaaaa', pair }, NOW).sameHash);
  assert.ok(briefs.briefConflicts(ledger, { hash: 'bbbbbbbbbbbb', pair }, NOW).samePair);
  assert.equal(briefs.briefConflicts(ledger, { hash: 'bbbbbbbbbbbb', pair }, NOW + 30 * 864e5).samePair, null);
  assert.equal(briefs.briefConflicts(ledger, { hash: 'bbbbbbbbbbbb', pair: 'x+y' }, NOW).samePair, null);
});

test('cross-lane rule: busy days per show, failed posts ignored, an empty-but-expected listing fails closed', () => {
  const tz = 'America/New_York';
  const posts = [
    { id: '1', text: 'x https://broadwayscorecard.com/show/tc-off-broadway?utm_source=x', status: 'sent', sentAt: '2026-10-26T14:00:00Z' },
    { id: '2', text: 'x https://broadwayscorecard.com/show/tc-off-broadway?utm_source=x', status: 'error', dueAt: '2026-10-27T14:00:00Z' },
    { id: '3', text: 'x https://broadwayscorecard.com/show/tc-off-broadway-2?utm_source=x', status: 'scheduled', dueAt: '2026-10-28T14:00:00Z' },
  ];
  assert.deepEqual([...bufferLib.busyDays(posts, { marker: cap.pathMarker(offb), tz })], ['2026-10-26']);
  assert.equal(bufferLib.listingProblem([], []), null);
  assert.equal(bufferLib.listingProblem(posts, ['3']), null);
  assert.match(bufferLib.listingProblem([], ['9']), /none of the 1/);
});

test('brief busy days: a ledger post the listing missed still blocks its day; a cancelled one does not', async () => {
  const run = require('./social-autopost/run.js');
  const ch = { service: 'bluesky', key: 'bluesky' };
  const listed = { id: 'a', text: 'x', status: 'scheduled', dueAt: '2026-10-27T14:00:00Z' };
  const fake = { ...bufferLib, listChannelPosts: async () => [listed] };
  const entry = (id, showId, dueAt, result) => ({ showId, dueAt, channels: { bluesky: { postId: id, ...(result ? { result } : {}) } } });
  const ledger = { posts: [entry('a', 'other', '2026-10-27T14:00:00Z'), entry('b', offb.id, '2026-10-29T14:00:00Z'), entry('c', offb.id, '2026-10-30T14:00:00Z', 'cancelled')] };
  const [r] = await run.briefBusyDays({ shows: [offb], channels: [ch], buffer: fake, ledger, now: NOW });
  assert.ok(r.busy.has('2026-10-29'));
  assert.ok(!r.busy.has('2026-10-30'));
});

test('brief channels: the newer production\'s home set only, never cross-posted', () => {
  const run = require('./social-autopost/run.js');
  const C = require('./social-autopost/config.js');
  const all = require('./social-autopost/routing.js').tagChannels([...Object.entries(C.CHANNEL_SETS.broadway).map(([service, id]) => ({ service, id })), { service: 'tiktok', id: 'not-ours' }], C.CHANNEL_SETS);
  assert.deepEqual(run.briefChannels(all, offb).map(c => c.key).sort(), Object.keys(C.CHANNEL_SETS.broadway).sort());
  // West End accounts not configured yet: a London-newer brief is not posted at all, like score posts (BRO-8085).
  assert.deepEqual(run.briefChannels(all, london), []);
  assert.deepEqual(run.briefChannels(all, london, { ungated: true }), [], 'an owner-approved brief is not a way round it');
  assert.ok(run.briefChannels(all, offb).every(c => c.set === 'broadway'));
});

test('compare: digits in the title are allowed, an over-limit or em-dash caption is refused', () => {
  const ny = show({ id: 's39-bway', slug: 's39-bway', title: 'The 39 Steps', category: 'broadway', openingDate: '2008-01-15' });
  const ld = show({ id: 's39-we', slug: 's39-we', title: 'The 39 Steps', category: 'west-end', openingDate: '2024-06-01' });
  const built = briefs.buildCompare({ descA: desc(ny, 70, 20), descB: desc(ld, 60, 15), now: NOW });
  assert.match(built.captions.twitter, /39 Steps/);
  assert.ok(briefs.allowedNumbers([ny, ld], built.facts, built.delta).includes('39'));
  const dashed = show({ id: 'd-we', slug: 'd-we', title: 'A \u2014 B', category: 'west-end', openingDate: '2024-06-01' });
  const dashedNy = show({ id: 'd-ny', slug: 'd-ny', title: 'A \u2014 B', category: 'broadway', openingDate: '2020-06-01' });
  assert.throws(() => briefs.buildCompare({ descA: desc(dashedNy, 70, 20), descB: desc(dashed, 60, 15), now: NOW }), /em dash/);
});

test('brief slot: skips a busy local day for either show, keeps 90 min from other posts, null past MAX_SLOT_DAYS', () => {
  const tz = 'America/New_York';
  const args = { now: NOW, tz, inWindow: sel.inWindow, nextWindowSlot: sel.nextWindowSlot, zonedTime: sel.zonedTime, localDay: bufferLib.localDay };
  const free = briefs.pickBriefSlot({ ...args, shows: [], taken: [] });
  assert.ok(free >= NOW + 10 * 60e3 && sel.inWindow(free, tz));
  const busy = briefs.pickBriefSlot({ ...args, shows: [{ tz: 'Europe/London', busy: new Set([bufferLib.localDay(free, 'Europe/London')]) }], taken: [] });
  assert.notEqual(bufferLib.localDay(busy, 'Europe/London'), bufferLib.localDay(free, 'Europe/London'));
  const spaced = briefs.pickBriefSlot({ ...args, shows: [], taken: [free] });
  assert.ok(spaced - free >= 90 * 60e3);
  const allBusy = new Set(Array.from({ length: briefs.MAX_SLOT_DAYS + 2 }, (_, i) => bufferLib.localDay(NOW + i * 864e5, tz)));
  assert.equal(briefs.pickBriefSlot({ ...args, shows: [{ tz, busy: allBusy }], taken: [] }), null);
});

test('publishEvent: adopts an existing post, creates the rest, one failure does not stop the others', async () => {
  const made = [];
  const buffer = {
    findExistingPost: async ({ channel }) => (channel.service === 'twitter' ? { id: 'old' } : null),
    createImagePost: async ({ channel, text }) => { if (channel.service === 'bluesky') throw new Error('boom'); made.push([channel.service, text]); return { id: `new-${channel.service}` }; },
  };
  const channels = ['twitter', 'threads', 'bluesky'].map(s => ({ service: s, key: s, network: s }));
  const captions = { twitter: 't', threads: 'th', bluesky: 'b', altText: 'a' };
  const { posted, errors } = await publishEvent({ channels, buffer, captions, imageUrl: 'u', markers: [], dueAt: new Date(NOW), label: 'brief:x', now: NOW });
  assert.deepEqual(posted, { twitter: { postId: 'old' }, threads: { postId: 'new-threads' } });
  assert.deepEqual(Object.keys(errors), ['bluesky']);
  assert.deepEqual(made, [['threads', 'th']]);
  // Retries use the brief's own markers, not the score post's.
  assert.ok(entryMarkers({ type: 'brief', slug: 'tc-off-broadway', category: 'off-broadway' }).length >= 1);
});

test('compare card HTML: both sides, crown only on gold, "so far", delta, escaped title', () => {
  const html = buildCompareHtml({ title: 'A & B', market: 'off-broadway', delta: 8, sides: [
    { market: 'west-end', label: 'London 2024', score: 85, tierId: 'must-see', reviewCount: 26, soFar: false, poster: null },
    { market: 'off-broadway', label: 'Off-Broadway 2026', score: 77, tierId: 'recommended', reviewCount: 24, soFar: true, poster: null },
  ] });
  assert.match(html, /A &amp; B/);
  assert.match(html, /London 2024/);
  assert.match(html, /24 critics so far/);
  assert.match(html, /26 critics</);
  assert.match(html, /8 points apart/);
  assert.equal((html.match(/fill="#FFD700"/g) || []).length, 1);
});

// ---- per-market channel routing (BRO-6378) ----
const routing = require('./social-autopost/routing.js');
const SETS_BOTH = { broadway: { instagram: 'b1' }, 'west-end': { instagram: 'w1' } };
const NONE = [];
const by = (...outlets) => outlets.map(outletId => ({ outletId }));

test('routing: West End and Off-West End go to West End channels only, Broadway and Off-Broadway to Broadway only', () => {
  for (const [category, want] of [['west-end', 'west-end'], ['off-west-end', 'west-end'], ['broadway', 'broadway'], ['off-broadway', 'broadway']]) {
    assert.deepEqual(routing.targetSets(show({ category }), NONE, SETS_BOTH, []), [want], category);
  }
});

test('routing: a high-profile show (other-market critics, same show there, or transfer) also posts to the other market', () => {
  // A high-profile London show stays on the West End accounts (owner, BRO-8085); only Broadway cross-posts.
  assert.equal(routing.isHighProfile(show({ category: 'west-end' }), by('nytimes'), []), true);
  assert.deepEqual(routing.targetSets(show({ category: 'west-end' }), by('nytimes'), SETS_BOTH, []), ['west-end']);
  assert.deepEqual(routing.targetSets(show({ category: 'broadway' }), by('telegraph'), SETS_BOTH, []), ['broadway', 'west-end']);
  // a market's own critics do not count, however many: London's nationals review nearly every West End opening
  assert.equal(routing.isHighProfile(show({ category: 'west-end' }), by('telegraph', 'times-uk', 'financialtimes', 'thestage', 'independent', 'sunday-times', 'guardian', 'evening-standard'), []), false);
  assert.deepEqual(routing.targetSets(show({ category: 'broadway' }), by('nytimes', 'variety', 'vulture'), SETS_BOTH, []), ['broadway']);
  const lon = show({ id: 'lon', category: 'west-end' });
  const nyc = show({ id: 'nyc', category: 'broadway', transferOf: 'lon' });
  assert.deepEqual(routing.targetSets(nyc, NONE, SETS_BOTH, [lon, nyc]), ['broadway', 'west-end']);
  // a transfer within the same market (Off-Broadway -> Broadway) is not cross-market
  const ob = show({ id: 'ob', category: 'off-broadway' });
  assert.deepEqual(routing.targetSets(show({ id: 'bw', transferOf: 'ob' }), NONE, SETS_BOTH, [ob]), ['broadway']);
});

test('routing: the same title on the other main stage within 3 years is high profile; Off- markets and old runs are not', () => {
  const we = show({ id: 'we', category: 'west-end', title: 'Oh, Mary!', openingDate: '2026-01-27' });
  const bw = show({ id: 'bw', category: 'broadway', title: 'Oh, Mary!', openingDate: '2024-07-11' });
  assert.equal(routing.isHighProfile(we, NONE, [we, bw]), true);
  assert.deepEqual(routing.targetSets(we, NONE, SETS_BOTH, [we, bw]), ['west-end'], 'London never cross-posts (BRO-8085)');
  assert.deepEqual(routing.targetSets(bw, NONE, SETS_BOTH, [we, bw]), ['broadway', 'west-end']);
  const old = { ...we, openingDate: '2028-01-01' };
  assert.deepEqual(routing.targetSets(bw, NONE, SETS_BOTH, [old, bw]), ['broadway'], 'more than 3 years apart');
  assert.equal(routing.isHighProfile(we, NONE, [we, { ...bw, openingDate: '2019-01-01' }]), false, 'more than 3 years apart');
  const owe = { ...we, category: 'off-west-end' };
  assert.equal(routing.isHighProfile(owe, NONE, [owe, bw]), false, 'Off-West End is not main stage');
  assert.deepEqual(routing.targetSets(bw, NONE, SETS_BOTH, [owe, bw]), ['broadway'], 'an Off-West End twin does not make Broadway high profile');
  assert.equal(routing.titleKey('The Phantom of the Opéra'), routing.titleKey('Phantom of the Opera'));
});

test('routing: rival productions of one play (different directors) are not twins; a missing or bad date never matches', () => {
  const dir = name => [{ role: 'Director', name }];
  const we = show({ id: 'we', category: 'west-end', title: 'Othello', openingDate: '2025-06-01', creativeTeam: dir('Tom Morris') });
  const bw = show({ id: 'bw', category: 'broadway', title: 'Othello', openingDate: '2025-03-23', creativeTeam: [...dir('Kenny Leon'), { role: 'Music Direction', name: 'Tom Morris' }] });
  assert.equal(routing.isHighProfile(we, NONE, [we, bw]), false, 'different directors');
  const same = { ...bw, creativeTeam: [{ role: 'Director & Choreographer', name: 'Tom Morris' }] };
  assert.equal(routing.isHighProfile(we, NONE, [we, same]), true, 'same director: the production transferred');
  assert.equal(routing.isHighProfile(we, NONE, [we, { ...bw, creativeTeam: [] }]), true, 'unknown director: title + date decide');
  assert.equal(routing.isHighProfile(we, NONE, [we, { ...bw, openingDate: 'TBA' }]), false);
  assert.equal(routing.isHighProfile({ ...we, openingDate: undefined }, NONE, [we, bw]), false);
});

test('routing: West End channels not configured yet -> London shows post nowhere, Broadway shows are not cross-posted', () => {
  const none = { broadway: { instagram: 'b1' }, 'west-end': {} };
  assert.deepEqual(routing.targetSets(show({ category: 'west-end' }), by('nytimes', 'telegraph'), none, []), []);
  assert.deepEqual(routing.targetSets(show({ category: 'broadway' }), by('nytimes', 'telegraph'), none, []), ['broadway'], 'no cross-post to an unconfigured set');
});

test('routing: channels are tagged by set; the Broadway ledger key stays the bare service name', () => {
  const tagged = routing.tagChannels([{ id: 'b1', service: 'instagram' }, { id: 'w1', service: 'instagram' }, { id: 'z', service: 'tiktok' }], SETS_BOTH);
  assert.deepEqual(tagged.map(c => [c.set, c.key]), [['broadway', 'instagram'], ['west-end', 'instagram@west-end'], [null, null]]);
});

test('routing: the live config has Broadway channels and routes every eligible category somewhere', () => {
  const C = require('./social-autopost/config.js');
  assert.ok(Object.keys(C.CHANNEL_SETS.broadway).length >= 5);
  // London shows wait for the West End accounts (BRO-6932, BRO-8085); every other category posts somewhere.
  for (const cat of C.ELIGIBLE_CATEGORIES) {
    const route = routing.targetSets(show({ category: cat }), NONE);
    if (routing.homeSet(show({ category: cat })) === 'west-end') assert.deepEqual(route, routing.postsToOwnSet(show({ category: cat })) ? ['west-end'] : [], cat);
    else assert.ok(route.length >= 1, cat);
  }
});

test('routing: a partly filled West End set is not active; duplicate ids across sets are rejected', () => {
  const part = { broadway: { instagram: 'b1', facebook: 'b2' }, 'west-end': { instagram: 'w1' } };
  assert.deepEqual(routing.targetSets(show({ category: 'west-end' }), by('nytimes', 'telegraph'), part, []), []);
  const dup = { broadway: { instagram: 'b1' }, 'west-end': { instagram: 'b1' } };
  assert.throws(() => routing.tagChannels([{ id: 'b1', service: 'instagram' }], dup), /both 'broadway' and 'west-end'/);
});

test('routing: a transfer link on either end makes both shows high profile', () => {
  const lon = show({ id: 'lon', category: 'west-end' });
  const nyc = show({ id: 'nyc', category: 'broadway', transferOf: 'lon' });
  assert.equal(routing.isHighProfile(lon, NONE, [lon, nyc]), true);
  assert.deepEqual(routing.targetSets(lon, NONE, SETS_BOTH, [lon, nyc]), ['west-end'], 'London never cross-posts (BRO-8085)');
});

test('brief refusal (BRO-8085): a London-newer brief is refused at preview until the West End accounts exist', () => {
  const { briefRefusal } = require('./social-autopost/run.js');
  const C = require('./social-autopost/config.js');
  const full = { ...C.CHANNEL_SETS, 'west-end': Object.fromEntries(Object.keys(C.CHANNEL_SETS.broadway).map(svc => [svc, `we-${svc}`])) };
  const empty = { ...C.CHANNEL_SETS, 'west-end': {} };
  assert.match(briefRefusal(london, empty), /no west-end social accounts are connected yet/);
  assert.equal(briefRefusal(london, full), null);
  assert.equal(briefRefusal(offb, empty), null, 'a Broadway-side brief still posts');
});

test('retry guard (BRO-8085): a pending London retry on a Broadway channel is dropped, never resent', async () => {
  const { retryBlocked, retryFailedChannels } = require('./social-autopost/run.js');
  const lon = show({ id: 'r-lon', category: 'west-end' });
  const nyc = show({ id: 'r-nyc', category: 'broadway' });
  const bw = { id: 'b1', service: 'bluesky', key: 'bluesky', set: 'broadway' };
  const we = { id: 'w1', service: 'bluesky', key: 'bluesky@west-end', set: 'west-end' };
  assert.equal(retryBlocked({ showId: lon.id }, bw, [lon, nyc]), true);
  assert.equal(retryBlocked({ showId: lon.id }, we, [lon, nyc]), false);
  assert.equal(retryBlocked({ showId: nyc.id }, bw, [lon, nyc]), false);
  assert.equal(retryBlocked({ id: 'brief:x' }, bw, [lon, nyc]), false, 'no show id: not a score post');
  const now = Date.parse('2026-11-23T12:00:00Z');
  const entry = { type: 'score', showId: lon.id, dueAt: '2026-11-23T11:00:00Z', attempts: 1, channels: {}, pending: { bluesky: 'text' }, errors: { bluesky: 'boom' } };
  const ledger = { posts: [entry] };
  let created = 0;
  const fake = { findExistingPost: async () => null, createImagePost: async () => { created++; return { id: 'p' }; } };
  const noWrite = () => {}; // never touch the real ledger file
  assert.equal(await retryFailedChannels(ledger, [bw], fake, now, [], [lon, nyc], noWrite), 0);
  assert.equal(created, 0, 'nothing posted to the Broadway account');
  assert.equal(entry.pending, undefined);
  assert.equal(entry.errors, undefined);
  // a Broadway show's retry on the same channel still goes out
  const nycEntry = { type: 'score', showId: nyc.id, dueAt: '2026-11-23T11:00:00Z', attempts: 1, channels: {}, pending: { bluesky: 'text' }, errors: {} };
  const out = await retryFailedChannels({ posts: [nycEntry] }, [bw], { ...fake, findExistingPost: async () => null }, now, [], [lon, nyc], noWrite);
  assert.equal(out, 0);
  assert.equal(created, 1);
  assert.equal(nycEntry.channels.bluesky.postId, 'p');
});

test('routing guard (BRO-8085): no London show ever reaches the Broadway accounts, whatever the config or signals', () => {
  const C = require('./social-autopost/config.js');
  const live = C.CHANNEL_SETS;
  const full = { ...live, 'west-end': Object.fromEntries(Object.keys(live.broadway).map(svc => [svc, `we-${svc}`])) };
  const part = { ...live, 'west-end': { [Object.keys(live.broadway)[0]]: 'we-1' } };
  const nyc = show({ id: 'g-nyc', category: 'broadway', title: 'Guard Show', openingDate: '2026-01-01', transferOf: 'g-lon' });
  const prevNotable = C.NOTABLE_ONLY.enabled;
  try {
    for (const notable of [false, true]) {
      C.NOTABLE_ONLY.enabled = notable;
      for (const category of ['west-end', 'off-west-end']) {
        const lon = show({ id: 'g-lon', category, title: 'Guard Show', openingDate: '2026-03-01', transferredTo: 'g-nyc' });
        for (const [name, sets] of [['live', live], ['full', full], ['part', part], ['none', { broadway: live.broadway }]]) {
          const why = `${category} ${name} notable=${notable}`;
          assert.ok(!routing.targetSetsUngated(lon, by('nytimes', 'variety'), sets, [lon, nyc]).includes('broadway'), why);
          assert.ok(!routing.targetSets(lon, by('nytimes', 'variety'), sets, [lon, nyc], {}).includes('broadway'), why);
        }
      }
    }
  } finally { C.NOTABLE_ONLY.enabled = prevNotable; }
});

test('self-test: channels added after go-live (West End) are unvalidated; legacy ledgers cover the Broadway set', () => {
  const { unvalidated } = require('./social-autopost/run.js');
  const C = require('./social-autopost/config.js');
  const b = Object.values(C.CHANNEL_SETS.broadway).map(id => ({ id }));
  assert.equal(unvalidated({ _meta: { bufferValidatedAt: 'x' } }, b).length, 0);
  assert.deepEqual(unvalidated({ _meta: { bufferValidatedAt: 'x' } }, [...b, { id: 'w1' }]).map(c => c.id), ['w1']);
  assert.equal(unvalidated({ _meta: {} }, b).length, b.length);
  assert.equal(unvalidated({ _meta: { bufferValidatedAt: 'x', bufferValidatedChannels: ['w1'] } }, [{ id: 'w1' }]).length, 0);
});

// ---- brief follow-ups: quota guard, poster sources, URL escaping (BRO-6368) ----
test('quota: reads the tightest Buffer rate limit and refuses a brief it cannot afford', () => {
  const h = { ratelimit: '"100-in-15min"; r=99; t=900, "250-in-1day"; r=0; t=408', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1793051582' };
  const rate = bufferLib.parseRateHeaders(k => h[k], NOW);
  assert.equal(rate.remaining, 0);
  assert.equal(rate.resetAt, NOW + 408e3);
  const need = require('./social-autopost/run.js').briefQuotaNeed(5, 5);
  assert.equal(need, 30);
  assert.match(bufferLib.quotaProblem(rate, need), /0 request\(s\) left under its rate limit and this needs 30; .* retry after/);
  assert.equal(bufferLib.quotaProblem({ remaining: 30, resetAt: null }, need), null);
  assert.match(bufferLib.quotaProblem(null, need), /unknown/);
  assert.deepEqual(bufferLib.parseRateHeaders(() => null), null);
});

test('quota: every Buffer answer updates the remaining quota (fake server via BUFFER_API_URL)', async () => {
  const http = require('http');
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', 'X-Ratelimit-Remaining': '42', 'X-Ratelimit-Reset': '1793051582' });
    res.end(JSON.stringify({ data: { account: { organizations: [] } } }));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const saved = { url: process.env.BUFFER_API_URL, key: process.env.BUFFER_API_KEY };
  process.env.BUFFER_API_URL = `http://127.0.0.1:${server.address().port}`;
  process.env.BUFFER_API_KEY = 'fake';
  try {
    await bufferLib.listChannels();
    assert.deepEqual(bufferLib.rateLimit(), { remaining: 42, resetAt: 1793051582e3 });
  } finally {
    for (const [k, v] of [['BUFFER_API_URL', saved.url], ['BUFFER_API_KEY', saved.key]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    await new Promise(r => server.close(r));
  }
});

test('poster: the compare card accepts a narrower original (10% stretch at most); Mezzanine art is a candidate', () => {
  const art = require('./social-autopost/art.js');
  const { COMPARE_POSTER_PX } = require('./social-autopost/render.js');
  assert.equal(art.minPosterWidth(COMPARE_POSTER_PX), 346);
  assert.ok(art.minPosterWidth(COMPARE_POSTER_PX) * 1.1 >= COMPARE_POSTER_PX);
  assert.ok(art.isUsablePoster({ width: 400, height: 631 }, art.minPosterWidth(COMPARE_POSTER_PX)));
  assert.ok(!art.isUsablePoster({ width: 400, height: 631 }), 'the score card still needs 440');
  assert.ok(!art.isUsablePoster({ width: 189, height: 267 }, art.minPosterWidth(COMPARE_POSTER_PX)));
  const shows = require('../data/shows.json');
  const all = shows.shows || shows;
  const bb = all.find(s => s.id === 'the-curious-case-of-benjamin-button-west-end-2024');
  if (bb) {
    const urls = art.candidatesFor(bb, {}, all, { mezzanine: true }).map(c => c.url).filter(Boolean);
    assert.ok(urls.some(u => /ambassadors/i.test(u)), `the Ambassadors Theatre art is a candidate: ${urls}`);
    const rejected = { ...bb, rejectedImageUrls: urls };
    assert.ok(!art.candidatesFor(bb, {}, all).some(c => c.url && /ambassadors/i.test(c.url)), 'score cards never use Mezzanine art');
    assert.ok(!art.candidatesFor(rejected, {}, all, { mezzanine: true }).some(c => c.url && /ambassadors/i.test(c.url)), 'a rejected image is never a candidate');
  }
});

test('compare: caption links carry raw ampersands, never HTML-escaped ones', () => {
  for (const text of Object.values(compare().captions)) assert.ok(!/&amp;/.test(text));
  assert.match(compare().captions.facebook, /\?utm_source=facebook&utm_medium=social&utm_campaign=brief/);
});

test('compare dedupe: a second pair with the same newer production never adopts the first pair\'s post', () => {
  const cap = require('./social-autopost/captions.js');
  const text = compare().captions.twitter;
  const newer = offb;
  assert.ok(cap.compareMarkers(newer, cap.productionLabel(london)).every(m => m.test(text)));
  assert.ok(!cap.compareMarkers(newer, 'Broadway 2019').every(m => m.test(text)), 'another older production must not match');
  assert.ok(cap.compareMarkers(newer).every(m => m.test(text)), 'ledger entries from before olderLabel still match');
});

// ---- London comparison posts (BRO-6373): strict matcher, selection rules, posting ----
const td = require('./lib/transfer-detection.js');
const lshow = (id, title, category, type, openingDate, over = {}) => ({ id, slug: id, title, category, type, status: 'closed', venue: 'V', openingDate, ...over });
const scored = ids => ({ hasScore: id => ids.includes(id) });
const find = (s, all, ids = all.map(x => x.id)) => td.findLondonRun(s, all, scored(ids));

test('london matcher: one same-type London run 0-5 years earlier with scores matches; previews date is the fallback', () => {
  const ny = lshow('bb-off-broadway-2026', 'The Curious Case of Benjamin Button', 'off-broadway', 'musical', '2026-10-21');
  const we = lshow('bb-west-end-2024', 'The Curious Case of Benjamin Button', 'west-end', 'musical', null, { previewsStartDate: '2024-10-10' });
  const r = find(ny, [ny, we]);
  assert.equal(r.london && r.london.id, we.id);
  assert.deepEqual(td.detectLondonComparePairs([ny, we], scored([ny.id, we.id])), [{ showId: ny.id, londonId: we.id, reason: r.reason }]);
  // The same day, or a few days after New York, is still "0 years earlier"; a London run that comes later is not.
  assert.ok(find(ny, [ny, { ...we, openingDate: '2026-10-21' }]).london);
  assert.equal(find(ny, [ny, { ...we, openingDate: '2026-11-01' }]).london, null);
});

test('london matcher: more than one candidate, a different type, a revival, a long gap or a missing score match nothing', () => {
  const ny = lshow('medea-off-broadway-2026', 'Medea', 'off-broadway', 'play', '2026-09-01');
  const opera = lshow('medea-opera-west-end-2025', 'Medea', 'west-end', 'opera', '2025-06-01');
  assert.match(find(ny, [ny, opera]).reason, /different type \(play vs opera\)/);
  const play = lshow('medea-west-end-2025', 'Medea', 'west-end', 'play', '2025-03-01');
  assert.match(find(ny, [ny, opera, play]).reason, /ambiguous/); // the opera counts toward "exactly one"
  const many = ['2022', '2025', '2026'].map(y => lshow(`much-ado-we-${y}`, 'Much Ado About Nothing', y === '2026' ? 'off-west-end' : 'west-end', 'play', `${y}-05-01`));
  const ado = lshow('much-ado-2026', 'Much Ado About Nothing', 'broadway', 'play', '2026-10-01');
  assert.match(find(ado, [ado, ...many]).reason, /ambiguous/);
  const one = lshow('x-we', 'Giant', 'west-end', 'play', '2025-01-01');
  const gi = lshow('unlinked-giant-2026', 'Giant', 'broadway', 'play', '2026-10-01');
  assert.ok(find(gi, [gi, one]).london);
  assert.match(find({ ...gi, isRevival: true }, [gi, one]).reason, /classic revival/);
  assert.match(find(gi, [gi, { ...one, originalProductionId: 'giant-1998' }]).reason, /classic revival/);
  assert.match(find(gi, [gi, { ...one, openingDate: '2019-01-01' }]).reason, /years earlier/);
  assert.match(find(gi, [gi, one], [gi.id]).reason, /no Critic Score/);
  assert.match(find(gi, [gi, one], [one.id]).reason, /no Critic Score/);
  assert.match(find({ ...gi, type: null }, [gi, one]).reason, /different type/);
  assert.match(find(gi, [gi, { ...one, openingDate: null, previewsStartDate: null }]).reason, /no opening or previews date/);
  // Only Broadway and Off-Broadway shows look for a London run; a different title never matches.
  assert.match(find(one, [gi, one]).reason, /not a Broadway/);
  assert.match(find(gi, [gi, { ...one, title: 'Giants' }]).reason, /no London run/);
});

test('Benjamin Button compares only with the scored Ambassadors run, never the Southwark tryout', () => {
  const title = 'The Curious Case of Benjamin Button';
  const ny = lshow('the-curious-case-of-benjamin-button-off-broadway-2026', title, 'off-broadway', 'musical', '2026-10-21');
  const we = lshow('the-curious-case-of-benjamin-button-west-end-2024', title, 'west-end', 'musical', '2024-11-06');
  const tryout = lshow('the-curious-case-of-benjamin-button-off-west-end-2023', title, 'off-west-end', 'musical', '2023-05-22');
  const all = [ny, tryout, we];
  assert.equal(find(ny, all).london?.id, we.id);
  assert.equal(find(ny, [ny, tryout]).london, null);
  assert.equal(find(ny, [ny, { ...we, id: 'unrelated-revival' }]).london, null);
  for (const omitted of [ny, we]) {
    assert.equal(find(ny, all, all.filter(s => s !== omitted).map(s => s.id)).london, null);
  }
  for (const over of [
    { _devOnly: true }, { provisional: true }, { category: 'regional' }, { title: 'Other' },
    { type: 'play' }, { type: null }, { openingDate: null }, { openingDate: '2027-03-01' },
  ]) {
    assert.equal(find(ny, [ny, tryout, { ...we, ...over }]).london, null);
  }
});

test('london matcher on the real data: Benjamin Button matches, the known false-positive traps do not', { skip: !fs.existsSync(new URL('../data/shows.json', import.meta.url)) }, () => {
  const raw = JSON.parse(fs.readFileSync(new URL('../data/shows.json', import.meta.url), 'utf8'));
  const shows = Array.isArray(raw) ? raw : raw.shows;
  const hasScore = () => true; // the traps must fail on their own, not for want of a score
  const run = id => td.findLondonRun(shows.find(s => s.id === id), shows, { hasScore });
  assert.equal(run('the-curious-case-of-benjamin-button-off-broadway-2026').london.id, 'the-curious-case-of-benjamin-button-west-end-2024');
  for (const id of ['medea-off-broadway-2026', 'othello-off-broadway-2026', 'romeo-and-juliet-off-broadway-2026']) {
    const s = shows.find(x => x.id === id);
    if (s) assert.equal(run(id).london, null, `${id} must not match: ${run(id).reason}`);
  }
});

// ---- selection ----
const NYC = 'America/New_York';
const lc = {
  ny: lshow('lc-2026', 'Lc', 'broadway', 'play', '2026-10-01', { status: 'open' }),
  we: lshow('lc-west-end-2025', 'Lc', 'west-end', 'play', '2025-03-01'),
};
const lcSlim = { [lc.ny.id]: { cs: 80, rc: 20 }, [lc.we.id]: { cs: 84, rc: 30 } };
const scorePost = (over = {}) => ({ type: 'score', showId: lc.ny.id, dueAt: '2026-10-20T14:00:00.000Z', channels: { twitter: { postId: 'p1' } }, ...over });
const lcFind = (ledger, now) => sel.findLondonCompareEvents({ shows: [lc.ny, lc.we], ledger, now, slim: lcSlim });
const at = iso => Date.parse(iso);

test('london-compare is due 10:00 New York time the morning after the score post went out', () => {
  const ledger = { posts: [scorePost()] };
  assert.equal(lcFind(ledger, at('2026-10-20T20:00:00Z')).length, 0); // the day of the score post
  assert.equal(lcFind(ledger, at('2026-10-21T12:30:00Z')).length, 0); // 08:30 local: more than the 70-minute creation lead early
  const [ev] = lcFind(ledger, at('2026-10-21T14:00:00Z')); // 10:00 EDT
  assert.equal(ev.type, 'london-compare');
  assert.equal(ev.show.id, lc.ny.id);
  assert.equal(ev.london.id, lc.we.id);
  assert.equal(ev.dueAt.toISOString(), '2026-10-21T14:00:00.000Z');
});

test('london-compare waits for a score post that really went out, and is dropped after the lookback', () => {
  const t = at('2026-10-21T15:00:00Z');
  assert.equal(lcFind({ posts: [] }, t).length, 0);
  assert.equal(lcFind({ posts: [scorePost({ skipped: 'backlog at go-live', channels: undefined })] }, t).length, 0);
  assert.equal(lcFind({ posts: [scorePost({ channels: {} })] }, t).length, 0);
  assert.equal(sel.londonCompareDecision(lc.ny, { shows: [lc.ny, lc.we], ledger: { posts: [scorePost()] }, now: t, slim: {}, done: new Set() }).why, 'no-london-run'); // no Critic Score on the site
  assert.equal(lcFind({ posts: [scorePost()] }, at('2026-10-21T14:00:00Z') + 6 * 864e5).length, 0);
  assert.equal(lcFind({ posts: [scorePost()] }, at('2026-10-21T14:00:00Z') + 4 * 864e5).length, 1);
});

test('london-compare never repeats: its own ledger key, or a brief for the same pair, stops it', () => {
  const t = at('2026-10-21T15:00:00Z');
  const done = { posts: [scorePost(), { type: 'london-compare', id: `london-compare:${lc.ny.id}`, showId: lc.ny.id }] };
  assert.equal(lcFind(done, t).length, 0);
  assert.ok(sel.doneKeys(done).has(`london-compare:${lc.ny.id}`));
  const brief = { posts: [scorePost(), { type: 'brief', id: 'brief:abc', hash: 'abc', pair: briefs.pairKey([lc.ny.id, lc.we.id]), dueAt: '2026-09-01T14:00:00Z' }] };
  assert.equal(lcFind(brief, t).length, 0); // even a brief older than the 30-day pair dedupe
  assert.equal(sel.londonCompareDecision(lc.ny, { shows: [lc.ny, lc.we], ledger: brief, now: t, slim: lcSlim, done: sel.doneKeys(brief) }).why, 'brief-exists');
  const other = { posts: [scorePost(), { type: 'brief', id: 'brief:def', hash: 'def', pair: 'a+b' }] };
  assert.equal(lcFind(other, t).length, 1);
});

test('london-compare lookback lists matches with the score post state; only a sent score post would fire', () => {
  const now = at('2026-10-27T12:00:00Z');
  const rows = ledger => sel.londonCompareLookback({ shows: [lc.ny, lc.we], ledger, now, slim: lcSlim, days: 90 });
  assert.deepEqual(rows({ posts: [] }).map(r => [r.show.id, r.scorePost, r.wouldFire]), [[lc.ny.id, 'none', false]]);
  assert.equal(rows({ posts: [{ type: 'score', showId: lc.ny.id, skipped: 'backlog at go-live' }] })[0].scorePost, 'skipped (backlog at go-live)');
  assert.equal(rows({ posts: [scorePost()] })[0].wouldFire, true);
  assert.equal(sel.londonCompareLookback({ shows: [lc.ny, lc.we], ledger: { posts: [] }, now, slim: lcSlim, days: 10 }).length, 0); // opened 26 days ago
});

test('london-compare ledger entries use the compare markers, so a retry never adopts a score post', () => {
  const m = entryMarkers({ type: 'london-compare', slug: 'lc', olderLabel: 'London 2025' });
  assert.equal(m.length, 3);
  assert.ok(m.some(re => re.source === cap.COMPARE_SENTENCE.source));
  assert.ok(!m.some(re => re.source === cap.SCORE_SENTENCE.source));
});

// ---- posting through a fake Buffer server (never the live API: the quota is shared) ----
async function withFakeBuffer(remaining, existing, fn) {
  const http = require('http');
  const seen = { created: [], listings: 0, requests: 0 };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      seen.requests++;
      const { query, variables } = JSON.parse(body);
      let data;
      if (/createPost/.test(query)) {
        seen.created.push(variables.input);
        data = { createPost: { post: { id: `new-${seen.created.length}`, dueAt: variables.input.dueAt, status: 'scheduled' } } };
      } else if (variables.input && variables.input.filter && variables.input.filter.dueAt) {
        seen.listings++;
        data = { posts: { edges: existing.map(node => ({ node })), pageInfo: { hasNextPage: false } } };
      } else if (/organizations/.test(query)) {
        data = { account: { organizations: [] } };
      } else {
        data = { channels: [] };
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'X-Ratelimit-Remaining': String(remaining), 'X-Ratelimit-Reset': '1793051582' });
      res.end(JSON.stringify({ data }));
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const saved = { url: process.env.BUFFER_API_URL, key: process.env.BUFFER_API_KEY };
  process.env.BUFFER_API_URL = `http://127.0.0.1:${server.address().port}`;
  process.env.BUFFER_API_KEY = 'fake';
  try {
    await fn(seen);
  } finally {
    for (const [k, v] of [['BUFFER_API_URL', saved.url], ['BUFFER_API_KEY', saved.key]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    await new Promise(r => server.close(r));
  }
}
const lcChannels = ['instagram', 'facebook', 'twitter', 'threads', 'bluesky'].map(s => ({ id: `ch-${s}`, key: s, service: s, network: s, set: 'broadway', organizationId: 'org' }));
const lcLedger = () => ({ _meta: { bufferValidatedChannels: lcChannels.map(c => c.id) }, posts: [scorePost()] });
const lcPost = async (ctxLedger, now = at('2026-10-21T14:05:00Z')) => {
  const run = require('./social-autopost/run.js');
  await bufferLib.listChannels().catch(() => {}); // lets the fake report its quota headers first, as allowedChannels does in a real run
  const built = briefs.buildCompare({ descA: desc(lc.we, 84, 30), descB: desc(lc.ny, 80, 20), hook: '', now });
  const summary = [], problems = [];
  await run.postCompare({
    label: `london-compare:${lc.ny.id}`, shows: [built.older.show, built.newer.show], newer: built.newer.show, olderLabel: cap.productionLabel(built.older.show),
    captions: built.captions, imageUrl: 'https://img.example/x.jpg', ctx: { ledger: ctxLedger, ledgerFile: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lc-ledger-')), 'ledger.json') }, buffer: bufferLib, channels: lcChannels, now,
    earliest: at('2026-10-21T14:00:00Z'), summary, problems,
    entry: { type: 'london-compare', id: `london-compare:${lc.ny.id}`, showId: lc.ny.id, template: 'compare', pair: briefs.pairKey([lc.ny.id, lc.we.id]), auto: true },
  });
  return { summary, problems };
};

test('a comparison keeps other networks when Instagram already has a post that day', async () => {
  const ledger = lcLedger();
  ledger.posts.push({ showId: 'another-show', dueAt: '2026-10-21T14:00:00Z', channels: { instagram: { postId: 'prior' } } });
  await withFakeBuffer(240, [{ id: 'p1', text: `Lc https://broadwayscorecard.com/show/${lc.ny.slug}?utm_source=twitter`, status: 'sent', dueAt: '2026-10-20T14:00:00.000Z' }, { id: 'prior', text: 'another show', status: 'scheduled', dueAt: '2026-10-21T14:00:00.000Z' }], async seen => {
    await lcPost(ledger);
    assert.equal(seen.created.length, 4);
    assert.ok(!seen.created.some(p => p.channelId === 'ch-instagram'));
  });
});

test('london-compare posts the compare card on all five networks and records london-compare:<showId>', async () => {
  const ledger = lcLedger();
  const run = require('./social-autopost/run.js');
  await withFakeBuffer(240, [{ id: 'p1', text: `Lc https://broadwayscorecard.com/show/${lc.ny.slug}?utm_source=twitter`, status: 'sent', dueAt: '2026-10-20T14:00:00.000Z' }], async seen => {
    await lcPost(ledger);
    assert.equal(seen.created.length, 5);
    const x = seen.created.find(i => i.channelId === 'ch-twitter');
    assert.match(x.text, /Lc was also reviewed in London\./);
    assert.match(x.text, /different cities and critics/);
    assert.match(x.text, /Why do you think London critics warmed to it more\?/);
    assert.match(x.text, /utm_campaign=brief/);
  });
  const entry = ledger.posts.find(p => p.type === 'london-compare');
  assert.equal(entry.id, `london-compare:${lc.ny.id}`);
  assert.equal(entry.showId, lc.ny.id);
  assert.deepEqual(entry.showIds, [lc.we.id, lc.ny.id]);
  assert.equal(entry.auto, true);
  assert.deepEqual(Object.keys(entry.channels).sort(), ['bluesky', 'facebook', 'instagram', 'threads', 'twitter']);
  assert.ok(sel.doneKeys(ledger).has(`london-compare:${lc.ny.id}`));
  // Next day, 10:00 New York time or later, never before the morning after the score post.
  assert.ok(Date.parse(entry.dueAt) >= at('2026-10-21T14:00:00Z'));

});

test('london-compare obeys the quota guard: too few Buffer requests left creates nothing', async () => {
  const ledger = lcLedger();
  await withFakeBuffer(5, [], async seen => {
    await assert.rejects(lcPost(ledger), e => e.code === 'QUOTA' && /left under its rate limit/.test(e.message));
    assert.equal(seen.created.length, 0);
    assert.equal(seen.listings, 0); // the guard runs before the cross-lane listing
  });
  assert.equal(ledger.posts.filter(p => p.type === 'london-compare').length, 0);
});

test('london-compare obeys the cross-lane rule: a day that already has a post for either show moves it to the next free day', async () => {
  const ledger = lcLedger();
  const day1 = { id: 'x1', text: `Lc https://broadwayscorecard.com/show/${lc.ny.slug}?utm_source=twitter`, status: 'scheduled', dueAt: '2026-10-21T14:00:00Z' };
  ledger.posts.push({ ...scorePost({ dueAt: '2026-10-21T14:00:00.000Z', channels: { twitter: { postId: 'x1' } } }), type: 'score' });
  await withFakeBuffer(240, [day1], async () => {
    await lcPost(ledger, at('2026-10-21T14:05:00Z'));
  });
  const entry = ledger.posts.find(p => p.type === 'london-compare');
  assert.ok(Date.parse(entry.dueAt) >= at('2026-10-22T13:00:00Z'), `moved off the busy day: ${entry.dueAt}`);
});

test('london-compare keeps the lane name in the social report', () => {
  const social = require('./lib/social-report.js');
  const lanes = social.laneNameOf ? social.laneNameOf('london-compare') : null;
  if (lanes) assert.equal(lanes, 'London comparison posts');
  assert.match(fs.readFileSync(new URL('./lib/social-report.js', import.meta.url), 'utf8'), /'london-compare': 'London comparison posts'/);
});

test('london matcher: titles must match as strictly as the compare card, provisional and twin New York rows match nothing', () => {
  const ny = lshow('old-friends-2025', "Stephen Sondheim's Old Friends", 'broadway', 'musical', '2025-03-01');
  const we = lshow('old-friends-we', 'Old Friends', 'west-end', 'musical', '2023-01-01');
  assert.match(find(ny, [ny, we]).reason, /no London run/); // buildCompare would refuse this pair
  const a = lshow('a-2026', 'Giant', 'broadway', 'play', '2026-10-01');
  const w = lshow('giant-we', 'Giant', 'west-end', 'play', '2025-01-01');
  assert.match(find({ ...a, provisional: true }, [a, w]).reason, /provisional/);
  const twin = lshow('giant-off-2026', 'Giant', 'off-broadway', 'play', '2026-03-01');
  assert.match(find(a, [a, w, twin]).reason, /ambiguous New York side/);
  // Every pair the matcher returns can be built into a compare card.
  const sameDay = lshow('giant-we-same', 'Giant', 'west-end', 'play', '2026-10-01');
  const built = briefs.buildCompare({ descA: desc(sameDay, 84, 30), descB: desc(a, 80, 20), hook: '', now: at('2026-10-21T14:05:00Z') });
  assert.equal(built.older.show.id, sameDay.id); // on a tie London is the older production
  assert.equal(built.newer.show.id, a.id);
});

test('a london-compare for a pair blocks a later brief for it, and a brief blocks the compare', () => {
  const pair = briefs.pairKey([lc.ny.id, lc.we.id]);
  const ledger = { posts: [{ type: 'london-compare', id: `london-compare:${lc.ny.id}`, showId: lc.ny.id, pair, dueAt: '2025-01-01T00:00:00Z' }] };
  assert.ok(briefs.briefConflicts(ledger, { hash: 'zzz', pair }, at('2026-10-27T00:00:00Z')).samePair);
  assert.equal(briefs.briefConflicts({ posts: [] }, { hash: 'zzz', pair }, at('2026-10-27T00:00:00Z')).samePair, null);
  assert.ok(sel.briefCoversPair({ posts: [{ type: 'brief', pair }] }, [lc.we.id, lc.ny.id]));
});

test('every London pair the matcher finds in the real data can be ordered into a compare card', { skip: !fs.existsSync(new URL('../data/shows.json', import.meta.url)) }, () => {
  const raw = JSON.parse(fs.readFileSync(new URL('../data/shows.json', import.meta.url), 'utf8'));
  const shows = Array.isArray(raw) ? raw : raw.shows;
  const byId = new Map(shows.map(x => [x.id, x]));
  const pairs = td.detectLondonComparePairs(shows, { hasScore: () => true });
  assert.ok(pairs.length >= 15);
  for (const p of pairs) assert.doesNotThrow(() => briefs.orderCompare(byId.get(p.londonId), byId.get(p.showId)), `${p.showId} / ${p.londonId}`);
});

// ---- weekly roundup and closing soon (BRO-6413) ----
const C6413 = require('./social-autopost/config.js');
const ymdOf = iso => iso.slice(0, 10);
// Fri 2026-10-23 10:00 New York = 14:00Z. Roundup window: opened Oct 15 to Oct 21.
const FRI = at('2026-10-23T14:00:00Z');
const rShow = (id, opening, over = {}) => lshow(id, id.toUpperCase(), 'broadway', 'play', opening, { status: 'open', ...over });
const rShows = [rShow('ra-2026', '2026-10-15'), rShow('rb-2026', '2026-10-20'), rShow('rc-2026', '2026-10-21'), rShow('rd-2026', '2026-10-22'), rShow('re-2026', '2026-10-14')];
const rSlim = { 'ra-2026': { cs: 83.4, rc: 14 }, 'rb-2026': { cs: 70.2, rc: 14 }, 'rc-2026': { cs: 77, rc: 14 }, 'rd-2026': { cs: 90, rc: 14 }, 're-2026': { cs: 95, rc: 14 } };
const rRev = Object.fromEntries(rShows.map(s => [s.id, reviews(3, 3, 8)]));
const rCtx = (over = {}) => ({ shows: rShows, ledger: { posts: [] }, now: FRI, slim: rSlim, getOutletTier, reviewsByShow: rRev, cfg: { ...C6413.WEEKLY_ROUNDUP, enabled: true }, ...over });

test('both new types ship ON (owner approved 2026-10-27), with the owner weekday, thresholds and range as plain config values', () => {
  assert.equal(C6413.WEEKLY_ROUNDUP.enabled, true);
  assert.equal(C6413.CLOSING_SOON.enabled, true);
  assert.equal(C6413.WEEKLY_ROUNDUP.weekday, 5);
  assert.equal(C6413.WEEKLY_ROUNDUP.minShows, 2);
  assert.equal(C6413.WEEKLY_ROUNDUP.maxRows, 6);
  assert.deepEqual([C6413.CLOSING_SOON.minDays, C6413.CLOSING_SOON.maxDays, C6413.CLOSING_SOON.minScore], [14, 28, 80]);
});

test('roundup: Friday 10:00 New York, window ends 2 days earlier so score posts keep their own day', () => {
  assert.equal(sel.roundupDay(FRI, 'broadway').ymd, '2026-10-23');
  assert.equal(sel.roundupDay(FRI - 3 * 3600e3, 'broadway').ymd, '2026-10-16'); // before the creation lead: still last week's
  assert.deepEqual(sel.roundupWindow('2026-10-23'), { first: '2026-10-15', last: '2026-10-21' });
  const events = sel.findRoundupEvents(rCtx());
  assert.equal(events.length, 1);
  assert.equal(events[0].id, 'weekly-roundup:broadway:2026-10-23');
  assert.deepEqual(events[0].candidates.map(s => s.id), ['ra-2026', 'rc-2026', 'rb-2026']); // best score first; Oct 14 and Oct 22 are outside
});

test('roundup: the weekday is one config value', () => {
  const wed = at('2026-10-28T14:00:00Z');
  assert.equal(sel.findRoundupEvents(rCtx({ now: wed })).length, 0, 'Friday config does not fire on Wednesday');
  const ev = sel.findRoundupEvents(rCtx({ now: wed, cfg: { ...C6413.WEEKLY_ROUNDUP, enabled: true, weekday: 3 } }));
  assert.equal(ev.length, 1);
  assert.equal(ev[0].ymd, '2026-10-28');
});

test('roundup: skips the week below 2 scored shows, never re-fires, drops past the lookback', () => {
  const one = rCtx({ shows: [rShows[0]] });
  assert.equal(sel.findRoundupEvents(one).length, 0);
  const unsettled = rCtx({ reviewsByShow: { ...rRev, 'rb-2026': [], 'rc-2026': [] } });
  assert.equal(sel.findRoundupEvents(unsettled).length, 0, 'unsettled scores do not count');
  assert.equal(sel.findRoundupEvents(rCtx({ ledger: { posts: [{ type: 'weekly-roundup', id: 'weekly-roundup:broadway:2026-10-23' }] } })).length, 0);
  assert.equal(sel.findRoundupEvents(rCtx({ now: FRI + 3 * 86400e3 })).length, 0, 'Monday is past the 2-day lookback');
});

test('roundup: a West End week goes to the West End set, Off-Broadway stays with Broadway', () => {
  const we = [lshow('wa-west-end-2026', 'WA', 'west-end', 'play', '2026-10-16', { status: 'open' }), lshow('wb-off-west-end-2026', 'WB', 'off-west-end', 'play', '2026-10-17', { status: 'open' }), rShow('ob-off-broadway-2026', '2026-10-16', { category: 'off-broadway' })];
  const slim = { 'wa-west-end-2026': { cs: 80, rc: 14 }, 'wb-off-west-end-2026': { cs: 71, rc: 14 }, 'ob-off-broadway-2026': { cs: 75, rc: 14 } };
  const rev = Object.fromEntries(we.map(s => [s.id, reviews(6, 3, 6)]));
  const ev = withWestEnd(() => sel.findRoundupEvents({ shows: we, ledger: { posts: [] }, now: at('2026-10-23T09:05:00Z'), slim, getOutletTier, reviewsByShow: rev, cfg: { ...C6413.WEEKLY_ROUNDUP, enabled: true } }));
  const bySet = Object.fromEntries(ev.map(e => [e.set, e.candidates.map(s => s.id)]));
  assert.deepEqual(bySet['west-end'], ['wa-west-end-2026', 'wb-off-west-end-2026']);
  assert.equal(bySet.broadway, undefined, 'one Off-Broadway show alone is under the minimum');
});

const rRows = [{ title: 'Alpha Show', category: 'broadway', score: 83, tierLabel: 'Critical Gold' }, { title: 'Beta 2', category: 'off-broadway', score: 77, tierLabel: 'Recommended' }, { title: 'Gamma', category: 'broadway', score: 70, tierLabel: 'Worth Seeing' }];
const rCaps = (rows = rRows, more = 0) => cap.buildRoundupCaptions({ set: 'broadway', first: '2026-10-15', last: '2026-10-21', rows, more });

test('roundup captions: facts only, every limit, no em dashes, the right markers, never a score or compare sentence', () => {
  const many = Array.from({ length: 6 }, (_, i) => ({ title: `A Fairly Long Show Title Number ${i + 1} Of Six`, category: i % 2 ? 'off-broadway' : 'broadway', score: 90 - i, tierLabel: 'Critical Gold' }));
  for (const [rows, more] of [[rRows, 0], [many, 3], [many.slice(0, 2), 0]]) {
    const caps = rCaps(rows, more);
    for (const [net, text] of Object.entries(caps)) {
      if (LIMITS[net]) assert.ok(xLength(net, text) <= LIMITS[net], `${net} ${xLength(net, text)} > ${LIMITS[net]}`);
      assert.doesNotMatch(text, /[—–]/);
      if (net !== 'altText') for (const re of cap.roundupMarkers('2026-10-15', '2026-10-21', 'broadway')) assert.match(text, re, `${net} carries the roundup marker`);
      assert.doesNotMatch(text, cap.SCORE_SENTENCE);
      assert.doesNotMatch(text, cap.COMPARE_SENTENCE);
    }
    assert.ok(caps.twitter.split('\n').filter(l => /: \d+$/.test(l)).length >= 2, 'X keeps at least two rows');
    for (const [net, text] of Object.entries(caps)) assert.deepEqual(cap.strayNumbers(text, cap.roundupAllowedNumbers({ rows, first: '2026-10-15', last: '2026-10-21', more })), [], net);
  }
});

test('roundup captions: a number that is not a fact is refused by the stray-number check', () => {
  const text = `${rCaps().threads}\nUp 12 points.`;
  assert.deepEqual(cap.strayNumbers(text, cap.roundupAllowedNumbers({ rows: rRows, first: '2026-10-15', last: '2026-10-21', more: 0 })), ['12']);
});

test('roundup card HTML: one row per show, at most 6, text escaped, badge classes from the site CSS', () => {
  const { buildRoundupHtml } = require('./social-autopost/render.js');
  const row = (i, title = `Show ${i}`) => ({ title, venue: 'V & Co <b>', score: 80 - i, tierId: 'recommended', poster: { dataUri: 'data:image/png;base64,AAAA' } });
  const html = buildRoundupHtml({ market: 'broadway', rows: [row(0, 'A <script>x</script> B'), row(1)], range: 'Oct 15 to Oct 21' });
  assert.equal((html.match(/data-row/g) || []).length, 2);
  assert.doesNotMatch(html, /<script>x/);
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /V &amp; Co &lt;b&gt;/);
  assert.match(html, /Oct 15 to Oct 21/);
  assert.match(html, /data-fit/);
  assert.throws(() => buildRoundupHtml({ market: 'broadway', rows: Array.from({ length: 7 }, (_, i) => row(i)), range: 'x' }));
  assert.throws(() => buildRoundupHtml({ market: 'broadway', rows: [], range: 'x' }));
});

// closing soon: show closes 2026-11-10; "today" Oct 27 = 14 days out
const cShow = (over = {}) => rShow('cs-2026', '2026-09-01', { closingDate: '2026-11-10', ...over });
const cSlim = (cs = 84) => ({ 'cs-2026': { cs, rc: 20 } });
const cFind = (over = {}) => sel.findClosingSoonEvents({ shows: [cShow(over.show)], ledger: { posts: [] }, now: at('2026-10-27T14:05:00Z'), slim: cSlim(over.cs), getOutletTier, reviewsByShow: { 'cs-2026': reviews(3, 3, 8) }, cfg: { ...C6413.CLOSING_SOON, enabled: true }, ...(over.ctx || {}) });

test('closing-soon: fires only 14 to 28 days before the closing date, with a score of 80 or more', () => {
  const day = d => at(`${d}T14:05:00Z`);
  const ev = cFind();
  assert.equal(ev.length, 1);
  assert.equal(ev[0].closing, '2026-11-10');
  assert.equal(ev[0].days, 14);
  assert.equal(ev[0].score, 84);
  assert.equal(cFind({ ctx: { now: day('2026-10-28') } }).length, 0, '13 days is too late');
  assert.equal(cFind({ ctx: { now: day('2026-10-13') } }).length, 1, '28 days is in');
  assert.equal(cFind({ ctx: { now: day('2026-10-12') } }).length, 0, '29 days is too early');
  assert.equal(cFind({ cs: 79.4 }).length, 0, 'rounds to 79: below 80');
  assert.equal(cFind({ cs: 79.5 }).length, 1, 'rounds to 80: in');
});

test('closing-soon: one per show ever, open shows with a real date and a settled score only', () => {
  assert.equal(cFind({ ctx: { ledger: { posts: [{ type: 'closing-soon', id: 'closing-soon:cs-2026', showId: 'cs-2026' }] } } }).length, 0);
  assert.ok(sel.doneKeys({ posts: [{ type: 'closing-soon', id: 'closing-soon:cs-2026', showId: 'cs-2026' }] }).has('closing-soon:cs-2026'));
  assert.equal(cFind({ show: { status: 'closed' } }).length, 0);
  assert.equal(cFind({ show: { closingDate: null } }).length, 0);
  assert.equal(cFind({ show: { closingDate: 'TBD' } }).length, 0);
  assert.equal(cFind({ ctx: { reviewsByShow: { 'cs-2026': [] } } }).length, 0, 'unsettled score');
  assert.equal(cFind({ show: { provisional: true } }).length, 0, 'provisional rows are ineligible');
});

test('closing captions: facts only, every limit, no em dashes, closing marker, not the score or compare sentence', () => {
  const s = cShow({ title: 'A Very Long Closing Show Title That Goes On And On For A While Over Here' });
  const p = { show: s, score: 84, tierLabel: 'Critical Gold', reviewCount: 32, breakdown: { rave: 19, positive: 11, mixed: 1, negative: 1 }, closing: '2026-11-10' };
  const caps = cap.buildClosingCaptions(p);
  for (const [net, text] of Object.entries(caps)) {
    if (LIMITS[net]) assert.ok(xLength(net, text) <= LIMITS[net], `${net} ${xLength(net, text)}`);
    assert.doesNotMatch(text, /[—–]/);
    assert.deepEqual(cap.strayNumbers(text, cap.closingAllowedNumbers(p)), [], net);
    if (net !== 'altText') for (const re of cap.closingMarkers(s)) assert.match(text, re, `${net} marker`);
    // Dedupe reads the post text only (buffer.js findExistingPost), never the image's alt text.
    if (net !== 'altText') assert.doesNotMatch(text, cap.SCORE_SENTENCE);
    assert.doesNotMatch(text, cap.COMPARE_SENTENCE);
  }
  assert.match(caps.threads, /closes Nov 10, with a Critic Score of 84/);
  assert.match(caps.twitter, /utm_campaign=closing/);
});

test('new types: ledger entries recover their own markers on a retry, never a score post', () => {
  const r = entryMarkers({ type: 'weekly-roundup', id: 'weekly-roundup:broadway:2026-10-23', set: 'broadway', first: '2026-10-15', last: '2026-10-21', showIds: [] });
  assert.ok(r.some(re => re.source === cap.roundupMarkers('2026-10-15', '2026-10-21', 'broadway')[1].source));
  const c = entryMarkers({ type: 'closing-soon', id: 'closing-soon:cs-2026', showId: 'cs-2026', showIds: ['cs-2026'] });
  assert.ok(c.some(re => re.source === cap.CLOSING_SENTENCE.source));
});

const newTypePost = async (ledger, { type, now, remaining }) => {
  const run = require('./social-autopost/run.js');
  await bufferLib.listChannels().catch(() => {});
  const summary = [], problems = [];
  const isRound = type === 'weekly-roundup';
  const s = cShow();
  const captions = isRound ? rCaps() : cap.buildClosingCaptions({ show: s, score: 84, tierLabel: 'Critical Gold', reviewCount: 32, breakdown: { rave: 19, positive: 11, mixed: 1, negative: 1 }, closing: '2026-11-10' });
  const markers = isRound ? cap.roundupMarkers('2026-10-15', '2026-10-21', 'broadway') : cap.closingMarkers(s);
  const entry = isRound
    ? { type, id: 'weekly-roundup:broadway:2026-10-23', set: 'broadway', first: '2026-10-15', last: '2026-10-21', showIds: ['ra-2026', 'rc-2026', 'rb-2026'], showId: 'ra-2026', template: 'roundup', auto: true }
    : { type, id: `closing-soon:${s.id}`, showId: s.id, template: 'closing', auto: true };
  await run.postCompare({
    label: entry.id, shows: isRound ? [rShows[0], rShows[2], rShows[1]] : [s], newer: isRound ? rShows[0] : s, olderLabel: '', markers,
    captions, imageUrl: 'https://img.example/x.jpg', ctx: { ledger, ledgerFile: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nt-ledger-')), 'ledger.json') }, buffer: bufferLib, channels: lcChannels, now,
    earliest: now, summary, problems, entry,
  });
};

for (const type of ['weekly-roundup', 'closing-soon']) {
  test(`${type}: posts on all five networks through the fake Buffer and records its ledger type and key`, async () => {
    const ledger = { _meta: { bufferValidatedChannels: lcChannels.map(c => c.id) }, posts: [] };
    await withFakeBuffer(240, [], async seen => {
      await newTypePost(ledger, { type, now: FRI });
      assert.equal(seen.created.length, 5);
      assert.deepEqual(seen.created.map(i => i.channelId).sort(), lcChannels.map(c => c.id).sort());
    });
    const entry = ledger.posts.find(p => p.type === type);
    assert.ok(entry, 'ledger entry written');
    assert.ok(sel.doneKeys(ledger).has(entry.id));
    assert.deepEqual(Object.keys(entry.channels).sort(), ['bluesky', 'facebook', 'instagram', 'threads', 'twitter']);
  });

  test(`${type}: the Buffer quota guard creates nothing when requests are low`, async () => {
    const ledger = { _meta: { bufferValidatedChannels: lcChannels.map(c => c.id) }, posts: [] };
    await withFakeBuffer(5, [], async seen => {
      await assert.rejects(newTypePost(ledger, { type, now: FRI }), e => e.code === 'QUOTA');
      assert.equal(seen.created.length, 0);
    });
    assert.equal(ledger.posts.filter(p => p.type === type).length, 0);
  });
}

test('closing-soon: a score post already scheduled for that show that day moves it to the next free day (cross-lane rule)', async () => {
  const s = cShow();
  const ledger = { _meta: { bufferValidatedChannels: lcChannels.map(c => c.id) }, posts: [{ type: 'score', showId: s.id, dueAt: '2026-10-27T14:00:00.000Z', channels: { twitter: { postId: 'x1' } } }] };
  const busy = { id: 'x1', text: `X https://broadwayscorecard.com/show/${s.slug}?utm_source=twitter`, status: 'scheduled', dueAt: '2026-10-27T14:00:00Z' };
  await withFakeBuffer(240, [busy], async () => { await newTypePost(ledger, { type: 'closing-soon', now: at('2026-10-27T14:05:00Z') }); });
  const entry = ledger.posts.find(p => p.type === 'closing-soon');
  assert.ok(Date.parse(entry.dueAt) >= at('2026-10-28T13:00:00Z'), `moved off the busy day: ${entry.dueAt}`);
});

test('new types: the kill switch stops both lanes, and the social report names them', () => {
  const src = fs.readFileSync(new URL('./social-autopost/run.js', import.meta.url), 'utf8');
  assert.match(src, /WEEKLY_ROUNDUP\.enabled/);
  assert.match(src, /CLOSING_SOON\.enabled/);
  assert.match(src, /kill|SOCIAL_AUTOPOST_DISABLED|disabled/i);
  const report = fs.readFileSync(new URL('./lib/social-report.js', import.meta.url), 'utf8');
  assert.match(report, /'weekly-roundup': 'weekly roundup posts'/);
  assert.match(report, /'closing-soon': 'closing soon posts'/);
});

const haveData = fs.existsSync(new URL('../data/shows.json', import.meta.url));
test('roundup and closing on the real data: every candidate has a slim score, no row is a duplicate, previews build captions', { skip: !haveData }, () => {
  const shows = require('../data/shows.json');
  const list = shows.shows || shows;
  const slimDir = new URL('../public/data/shows/', import.meta.url);
  const slim = Object.fromEntries(list.filter(s => fs.existsSync(new URL(`${s.id}.json`, slimDir))).map(s => [s.id, JSON.parse(fs.readFileSync(new URL(`${s.id}.json`, slimDir), 'utf8'))]));
  assert.ok(Object.keys(slim).length > 50);
  const ctx = { shows: list, ledger: { posts: [] }, now: FRI, slim, getOutletTier, reviewsByShow: {} };
  const rows = sel.roundupLookback({ ...ctx, days: 90 });
  assert.ok(rows.length >= 20);
  for (const r of rows) assert.equal(new Set(r.candidates.map(c => c.id)).size, r.candidates.length);
  const cl = sel.closingSoonLookback({ ...ctx, days: 90 });
  assert.ok(Array.isArray(cl));
});

// ---------------------------------------------------------------------------
// Voice (BRO-6417, scripts/social-autopost/VOICE.md): every builder ends with an open question built from the facts.

const VOICE_BANNED = [/thoughts\?/i, /\bagree\?/i, /tag a friend/i, /like if/i, /share if/i, /comment below/i, /drop a /i, /excited to share/i, /thrilled to/i,
  /\bdelve\b/i, /\brobust\b/i, /\bleverage\b/i, /\bunlock\b/i, /tapestry/i, /\brealm\b/i, /deep dive/i, /landscape of/i, /journey of/i, /navigate the/i, /[—–]/];
const ASKS = /\b(what|why|which|who|where|how|do you)\b[^.?!]*\?/i;
const LONG_TITLE = 'The Extraordinarily Long-Winded Musical Adventure of Somebody and Everybody Else Entirely';

/** Every builder, with tight (long title) and roomy fixtures. */
function voiceFixtures() {
  const out = [];
  for (const title of ['Hadestown', LONG_TITLE]) {
    for (const [tierId, tierLabel, breakdown] of [['must-see', 'Critical Gold', { rave: 19, positive: 11, mixed: 1, negative: 1 }], ['recommended', 'Recommended', { rave: 3, positive: 14, mixed: 12, negative: 2 }], ['skippable', 'Skippable', { rave: 0, positive: 2, mixed: 9, negative: 8 }]]) {
      const s = show({ title, id: 'voice-show', slug: 'voice-show' });
      const p = { show: s, score: 84, tierId, tierLabel, reviewCount: 32, breakdown };
      out.push({ name: `score ${tierId} ${title.length}`, caps: buildCaptions(p), allowed: cap.scoreAllowedNumbers(p) });
    }
    for (const [a, b] of [[85, 77], [77, 85], [80, 81]]) {
      const c = briefs.buildCompare({ descA: desc({ ...london, title }, a, 26), descB: desc({ ...offb, title }, b, 24), hook: '', now: NOW });
      out.push({ name: `compare ${a}/${b} ${title.length}`, caps: c.captions, allowed: [a, b, 26, 24, c.delta, 2024, 2026] });
    }
    const rows = Array.from({ length: 6 }, (_, i) => ({ title: `${title} ${i}`.slice(0, 60), category: 'broadway', score: 90 - i, tierLabel: 'Critical Gold' }));
    for (const [r, more] of [[rRows, 0], [rows, 2], [rows.slice(0, 2), 0]]) {
      const p = { set: 'broadway', first: '2026-10-15', last: '2026-10-21', rows: r, more };
      out.push({ name: `roundup ${r.length} ${title.length}`, caps: cap.buildRoundupCaptions(p), allowed: cap.roundupAllowedNumbers(p) });
    }
    const cs = cShow({ title });
    const cp = { show: cs, score: 84, tierLabel: 'Critical Gold', reviewCount: 32, breakdown: { rave: 19, positive: 11, mixed: 1, negative: 1 }, closing: '2026-11-10' };
    out.push({ name: `closing ${title.length}`, caps: cap.buildClosingCaptions(cp), allowed: cap.closingAllowedNumbers(cp) });
  }
  return out;
}

test('voice: every builder on every network carries an open closing question, within limits, no stray numbers', () => {
  for (const f of voiceFixtures()) {
    for (const net of Object.keys(LIMITS)) {
      const text = f.caps[net];
      assert.ok(xLength(net, text) <= LIMITS[net], `${f.name} ${net} over its limit (${xLength(net, text)})`);
      const body = text.replace(/https?:\/\/\S+/g, '');
      assert.match(body, ASKS, `${f.name} ${net} lost its question:\n${text}`);
      assert.doesNotMatch(body, /\b(yes|no)\b[^.?!]*\?$/im, `${f.name} ${net} asks a yes/no question`);
      assert.deepEqual(cap.strayNumbers(text, f.allowed), [], `${f.name} ${net} stray numbers`);
    }
  }
});

test('voice: no banned phrase, no em dash, and no question that is only engagement bait', () => {
  for (const f of voiceFixtures()) {
    for (const [net, text] of Object.entries(f.caps)) for (const re of VOICE_BANNED) assert.doesNotMatch(text, re, `${f.name} ${net} hits ${re}`);
  }
  const voice = fs.readFileSync(new URL('./social-autopost/VOICE.md', import.meta.url), 'utf8');
  assert.doesNotMatch(voice, /[—–]/, 'VOICE.md has a dash');
  assert.match(voice, /replies/i, 'VOICE.md covers replies');
  // Audience reception is a letter grade, never a number (VOICE.md rule 8, BRO-6922).
  for (const f of voiceFixtures()) {
    for (const [net, text] of Object.entries(f.caps)) assert.equal(cap.audienceNumber(text), null, `${f.name} ${net} gives audiences a number`);
  }
  const plansDir = new URL('./video-proto/plans/', import.meta.url);
  for (const file of fs.readdirSync(plansDir).filter(n => n.endsWith('.json'))) {
    assert.equal(cap.audienceNumber(fs.readFileSync(new URL(file, plansDir), 'utf8')), null, `${file} gives audiences a number`);
  }
  assert.match(voice, /Audience reception is a letter grade, never a number/, 'VOICE.md states the audience-grade rule');
  assert.match(fs.readFileSync(new URL('../.claude/commands/social-post.md', import.meta.url), 'utf8'), /VOICE\.md/, 'social-post.md points at VOICE.md');
});

test('voice: audiences get a letter grade, never a number, in captions, hooks and every voiceover template (BRO-6922)', () => {
  const { audienceNumber, validateHook } = require('./social-autopost/captions.js');
  for (const bad of ['Critic Score of 61 from 26 reviews, but audiences give it 82.', 'Audiences are happier than either: 90, against 79.',
    'And audiences give it eighty-two.', 'Audiences say ninety.', 'It scores an 82 with audiences.', 'Critics are 9 points warmer than audiences.',
    '82% of audiences liked it.', 'Four stars from audiences.', 'A 9 out of 10 from audiences.', 'Crowd-pleasing 82.',
    'Nine out of ten audiences love it.', '82 percent of audiences liked it.']) {
    assert.ok(audienceNumber(bad), `should block: ${bad}`);
  }
  for (const ok of ['Critic Score 61 from 26 reviews. Audiences give it an A-.', "Critic Score of 84 from 32 critics' reviews, and audiences give it an A+.",
    'Audiences give it an A- from 120 audience reviews.', 'Same show, two cities, an 8-point gap. Why do you think London critics warmed to it more?',
    "One of the season's hits, and audiences give it an A-.", 'Two of the critics loved it. Audiences give it a B.', 'Audiences give it an A from 1,200 audience reviews.']) {
    assert.equal(audienceNumber(ok), null, `should allow: ${ok}`);
  }
  assert.match(validateHook('Audiences give it eighty-two') || '', /audiences a number/);
  // Every voiceover line, with each number slot spoken as a number and each grade slot as a grade.
  const { LINES } = require('./video-proto/voscript.js');
  const GRADE = { a: 'an', G: 'A-minus', g: 'A-', Aud: 'Audiences agree and give it an A-.' };
  const NUMBER_SLOT = /^(n|N|s|tally|Tally|cn|Cn)$/;
  const fill = t => t.replace(/\{(\w+)\}/g, (_, k) => GRADE[k] ?? (NUMBER_SLOT.test(k) ? 'eighty-two' : 'Title'));
  let n = 0;
  for (const [slot, opts] of Object.entries(LINES)) for (const o of opts) {
    const text = fill(Array.isArray(o) ? o[0] : o); n++;
    assert.equal(audienceNumber(text), null, `voscript ${slot}: ${text}`);
  }
  assert.ok(n > 50, `only ${n} voiceover lines scanned`);
});

test('voice: compare question follows the direction and size of the gap; within 3 points the angle is agreement', () => {
  const q = (a, b) => cap.compareQuestion({ show: offb, score: a }, { show: london, score: b });
  assert.match(q(77, 90).long, /a 13-point gap\. Why do you think London critics warmed to it more\?/);
  assert.match(q(90, 77).long, /Why do you think New York critics warmed to it more\?/);
  assert.match(q(80, 81).long, /critics largely agree/);
  assert.match(q(80, 88).short, /^An 8-point gap\. Why did London critics warm to it more\?$/);
});

test('voice: a divided tally asks about the split, a one-sided one asks by tier', () => {
  assert.match(cap.scoreQuestion({ tierId: 'recommended', breakdown: { rave: 3, positive: 14, mixed: 12, negative: 2 } }).long, /17 positive, 14 mixed or negative/);
  assert.match(cap.scoreQuestion({ tierId: 'must-see', breakdown: { rave: 19, positive: 11, mixed: 1, negative: 1 } }).long, /raving/);
});

// ---------------------------------------------------------------------------
// Review fixes (BRO-6413 ship-check)

test('roundup markers: the Broadway and West End roundups of one week never adopt each other', () => {
  const b = cap.buildRoundupCaptions({ set: 'broadway', first: '2026-10-15', last: '2026-10-21', rows: rRows, more: 0 });
  const w = cap.buildRoundupCaptions({ set: 'west-end', first: '2026-10-15', last: '2026-10-21', rows: rRows, more: 0 });
  for (const net of ['twitter', 'bluesky', 'threads', 'instagram', 'facebook']) {
    assert.ok(cap.roundupMarkers('2026-10-15', '2026-10-21', 'broadway').every(re => re.test(b[net])), `${net} broadway own`);
    assert.ok(!cap.roundupMarkers('2026-10-15', '2026-10-21', 'broadway').every(re => re.test(w[net])), `${net} west end is not adopted as broadway`);
    assert.ok(!cap.roundupMarkers('2026-10-15', '2026-10-21', 'west-end').every(re => re.test(b[net])), `${net} broadway is not adopted as west end`);
  }
});

test('west end roundup and closing-soon post nowhere while the West End accounts are unconfigured', async () => {
  const run = require('./social-autopost/run.js');
  const ledger = { _meta: { bufferValidatedChannels: lcChannels.map(c => c.id) }, posts: [] };
  await withFakeBuffer(240, [], async seen => {
    const ctx = { ledger, shows: [] };
    const args = { ctx, buffer: bufferLib, channels: lcChannels, now: FRI, outDir: os.tmpdir(), summary: [], problems: [] };
    assert.equal(await run.runRoundup({ id: 'weekly-roundup:west-end:2026-10-23', set: 'west-end', first: '2026-10-15', last: '2026-10-21', candidates: [], dueAt: new Date(FRI) }, args), 'idle');
    assert.equal(await run.runClosingSoon({ show: { ...cShow(), category: 'west-end', id: 'we-closing-west-end-2026' }, closing: '2026-11-10', score: 84, dueAt: new Date(FRI) }, args), 'idle');
    assert.equal(seen.created.length, 0);
  });
  assert.equal(ledger.posts.length, 0);
});

test('closing-soon: a season of closings goes out at most maxPerDay a day, soonest first', () => {
  const mk = (i, closing) => cShow({ id: `c${i}-2026`, slug: `c${i}`, closingDate: closing });
  const shows = [mk(1, '2026-11-12'), mk(2, '2026-11-10'), mk(3, '2026-11-14'), mk(4, '2026-11-16')];
  const slim = Object.fromEntries(shows.map(s => [s.id, { cs: 85, rc: 14 }]));
  const rev = Object.fromEntries(shows.map(s => [s.id, reviews(6, 3, 6)]));
  const args = { shows, now: at('2026-10-27T14:00:00Z'), slim, getOutletTier, reviewsByShow: rev, cfg: { ...C6413.CLOSING_SOON, enabled: true } };
  const first = sel.findClosingSoonEvents({ ...args, ledger: { posts: [] } });
  assert.ok(first.length <= 2, `${first.length} closing-soon events in one day`);
  assert.deepEqual(first.map(e => e.closing), [...first.map(e => e.closing)].sort(), 'soonest first');
  const one = sel.findClosingSoonEvents({ ...args, ledger: { posts: [{ type: 'closing-soon', id: 'closing-soon:zz', showId: 'zz', date: '2026-10-27' }] } });
  assert.ok(one.length <= 1, 'one already sent today leaves room for one');
});

test('captions never cut a title through a number', () => {
  const p = { show: cShow({ title: '1776 The Musical About A Declaration That Goes On And On Forever Amen' }), score: 84, tierLabel: 'Critical Gold', reviewCount: 32, breakdown: { rave: 19, positive: 11, mixed: 1, negative: 1 }, closing: '2026-11-10' };
  const caps = cap.buildClosingCaptions(p);
  for (const net of ['twitter', 'bluesky']) assert.deepEqual(cap.strayNumbers(caps[net], cap.closingAllowedNumbers(p)), [], net);
});

test('closing captions: X keeps the question with a long real show link (the link counts 23 on X)', () => {
  const s = cShow({ title: 'School Girls; Or, The African Mean Girls Play' });
  const caps = cap.buildClosingCaptions({ show: s, score: 84, tierLabel: 'Critical Gold', reviewCount: 32, breakdown: { rave: 19, positive: 11, mixed: 1, negative: 1 }, closing: '2026-11-15' });
  assert.ok(caps.twitter.includes('Last chance') || caps.twitter.includes('does it live up'), caps.twitter);
  assert.ok(caps.twitter.includes(s.title), 'full title kept on X');
  assert.ok(xLength('twitter', caps.twitter) <= LIMITS.twitter);
});

// Opera Scorecard routing (BRO-6770)
const cfg = require('./social-autopost/config.js');
const operaShow = over => show({ id: 'tosca-off-broadway-2026', slug: 'tosca-off-broadway', title: 'Tosca', category: 'off-broadway', type: 'opera', venue: 'Metropolitan Opera House', ...over });
const full = { instagram: 'i', facebook: 'f', twitter: 't', threads: 'th', bluesky: 'b' };

test('opera: empty opera set posts nothing and never falls back to Broadway or West End', () => {
  const o = operaShow();
  assert.equal(routing.homeSet(o), 'opera');
  assert.deepEqual(routing.targetSets(o, [], cfg.CHANNEL_SETS), []);
  assert.deepEqual(routing.targetSets(operaShow({ category: 'off-west-end' }), [], cfg.CHANNEL_SETS), []);
  assert.equal(sel.findScoreEvents({ ...base(o, { reviewsByShow: { [o.id]: reviews(3, 3, 8) } }), now: Date.parse('2026-11-06T15:00:00Z') }).length, 0);
});

test('opera: a configured opera set gets opera shows only, and opera is never cross-posted', () => {
  const other = Object.fromEntries(Object.entries(full).map(([k, v]) => [k, `w-${v}`]));
  const sets = { ...cfg.CHANNEL_SETS, opera: full, 'west-end': other };
  assert.throws(() => routing.tagChannels([], { ...sets, 'west-end': full }), /both/);
  assert.deepEqual(routing.targetSets(operaShow(), [{ outletId: 'nytimes' }], sets), ['opera']);
  assert.deepEqual(routing.targetSets(show(), [], sets), ['broadway']); // a musical never goes to opera
  const rev = routing.tagChannels([{ id: 'i', service: 'instagram' }], sets);
  assert.equal(rev[0].key, 'instagram@opera');
  const prev = cfg.CHANNEL_SETS.opera; cfg.CHANNEL_SETS.opera = full;
  try {
    const o = operaShow();
    const ev = sel.findScoreEvents({ ...base(o), now: Date.parse('2026-11-06T15:00:00Z') });
    assert.equal(ev.length, 1);
    // other lanes stay opera-free
    assert.equal(sel.isEligibleShow(o), false);
  } finally { cfg.CHANNEL_SETS.opera = prev; }
});

test('opera captions link the opera page and carry opera hashtags', () => {
  const c = buildCaptions({ show: operaShow(), score: 84, tierId: 'critical-gold', tierLabel: 'Critical Gold', reviewCount: 9, breakdown: { rave: 5, positive: 3, mixed: 1, negative: 0 } });
  assert.match(c.instagram, /broadwayscorecard\.com\/opera\/tosca /);
  assert.match(c.instagram, /#MetOpera/);
  assert.doesNotMatch(c.twitter, /#Broadway/);
  const r = buildCaptions({ show: operaShow({ category: 'off-west-end' }), score: 84, tierId: 'critical-gold', tierLabel: 'Critical Gold', reviewCount: 9, breakdown: { rave: 5, positive: 3, mixed: 1, negative: 0 } });
  assert.match(r.instagram, /#RoyalOpera/);
  assert.doesNotMatch(r.instagram, /#MetOpera/);
});

// BRO-6932: quiet-day backfill of shows that missed the 10-day window.
const BF = { enabled: true, fromHour: 14, maxPerDay: 2, lookbackDays: 45, minDaysLeft: 2 };
const bShow = over => show({ id: 'bf-2026', category: 'off-broadway', openingDate: '2026-10-19', closingDate: '2026-11-15', ...over });
const live = (dueAt, extra = {}) => ({ type: 'score', showId: 'other', dueAt, channels: { twitter: { postId: 'p1' } }, ...extra });
const bFind = (over = {}) => {
  const s = over.s || bShow();
  return sel.findBackfillEvents({ ...base(s), now: Date.parse(over.now || '2026-11-03T19:05:00Z'), cfg: BF, ...(over.args || {}) }); // 14:05 New York
};

test('quiet-day backfill posts a settled show that aged out, from 14:00 New York (BRO-6932)', () => {
  const ev = bFind();
  assert.equal(ev.length, 1);
  assert.equal(ev[0].backfill, true);
  assert.equal(ev[0].type, 'score');
  assert.equal(ev[0].dueAt.toISOString(), '2026-11-03T19:15:00.000Z');
  assert.equal(bFind({ now: '2026-11-03T18:55:00Z' }).length, 0, '13:55 New York: too early');
  assert.equal(sel.findScoreEvents({ ...base(bShow()), now: Date.parse('2026-11-03T19:05:00Z') }).length, 0, 'the normal score lane has given up on it');
});

test('quiet-day backfill stays off on a busy day, counts its own posts and respects maxPerDay', () => {
  assert.equal(bFind({ args: { busy: true } }).length, 0, 'another post is due this run');
  assert.equal(bFind({ args: { ledger: { posts: [live('2026-11-03T15:00:00Z')] } } }).length, 0, 'a score post went out this morning');
  assert.equal(bFind({ args: { ledger: { posts: [live('2026-11-03T23:30:00Z')] } } }).length, 0, 'one is scheduled for this evening');
  assert.equal(bFind({ args: { ledger: { posts: [live('2026-11-02T15:00:00Z')] } } }).length, 1, 'yesterday does not count');
  assert.equal(bFind({ args: { ledger: { posts: [live('2026-11-03T15:00:00Z', { channels: { twitter: { postId: 'p1', result: 'cancelled' } } })] } } }).length, 1, 'a cancelled post does not count');
  assert.equal(bFind({ args: { ledger: { posts: [live('2026-11-03T19:00:00Z', { backfill: true }), live('2026-11-03T17:30:00Z', { backfill: true })] } } }).length, 0, 'two backfills today already');
  assert.equal(bFind({ args: { ledger: { posts: [live('2026-11-03T17:30:00Z', { backfill: true })] } } }).length, 1, 'one backfill today: room for one more');
  assert.equal(bFind({ args: { cfg: { ...BF, enabled: false } } }).length, 0, 'switched off');
});

test('quiet-day backfill candidates: open, not closing soon, recent, unposted, settled, newest first', () => {
  assert.equal(bFind({ s: bShow({ status: 'closed' }) }).length, 0, 'closed');
  assert.equal(bFind({ s: bShow({ closingDate: '2026-11-04' }) }).length, 0, 'closes tomorrow');
  assert.equal(bFind({ s: bShow({ closingDate: '2026-11-05' }) }).length, 1, 'closes in two days');
  assert.equal(bFind({ s: bShow({ openingDate: '2026-09-10' }) }).length, 0, 'opened more than 45 days ago');
  assert.equal(bFind({ s: bShow({ openingDate: '2026-10-28' }) }).length, 0, 'still inside the 10-day window: the normal lane owns it');
  assert.equal(bFind({ args: { ledger: { posts: [{ type: 'score', showId: 'bf-2026', date: '2026-10-25', channels: { twitter: { postId: 'p0' } } }] } } }).length, 0, 'already posted');
  assert.equal(bFind({ args: { ledger: { posts: [{ type: 'score', showId: 'bf-2026', skipped: 'backlog at go-live' }] } } }).length, 1, 'a go-live backlog skip is still owed');
  for (const type of ['brief', 'closing-soon', 'london-compare']) {
    assert.equal(bFind({ args: { ledger: { posts: [{ type, showIds: ['bf-2026', 'other'], date: '2026-10-27', channels: { twitter: { postId: 'p0' } } }] } } }).length, 0, `${type} card already covered it`);
  }
  assert.equal(bFind({ s: bShow({ category: 'west-end' }) }).length, 0, 'no old London show on the Broadway fallback');
  assert.equal(withWestEnd(() => bFind({ s: bShow({ category: 'west-end', openingDate: '2026-10-19' }), now: '2026-11-03T19:05:00Z' })).length, 1, 'on its own accounts it can');
  assert.equal(bFind({ args: { reviewsByShow: { 'bf-2026': reviews(0, 1, 3) } } }).length, 0, 'score not settled');
  assert.equal(bFind({ args: { blocked: id => id === 'bf-2026' } }).length, 0, 'failed too often');
  const a = bShow({ id: 'a-2026', openingDate: '2026-10-18' }), b = bShow({ id: 'z-2026', openingDate: '2026-10-22' }), c = bShow({ id: 'c-2026', openingDate: '2026-10-20' });
  const ids = [a, b, c].map(x => x.id);
  const ev = sel.findBackfillEvents({ shows: [a, b, c], ledger: empty, getOutletTier, now: Date.parse('2026-11-03T19:05:00Z'), cfg: BF,
    slim: Object.fromEntries(ids.map(id => [id, { cs: 80, rc: 14 }])), reviewsByShow: Object.fromEntries(ids.map(id => [id, reviews(3, 3, 8)])) });
  assert.deepEqual(ev.map(e => e.show.id), ['z-2026', 'c-2026'], 'newest two');
  const ready = sel.scheduleEvents(ev, empty, Date.parse('2026-11-03T19:05:00Z'));
  assert.deepEqual(ready.map(e => e.show.id), ['z-2026'], 'the newest goes first; the second waits 90 minutes for a later run');
});

// ---- moved template (BRO-6934): same show, same city, new theatre ----
const jcsOld = show({ id: 'jcs-west-end-2026', slug: 'jcs-west-end-2026', title: 'Jesus Christ Superstar', category: 'west-end', status: 'closed', venue: 'London Palladium', openingDate: '2026-07-07', previewsStartDate: '2026-06-20', closingDate: '2026-09-05' });
const jcsNew = show({ id: 'jcs-drury-lane-west-end-2026', slug: 'jcs-drury-lane-west-end-2026', title: 'Jesus Christ Superstar', category: 'west-end', status: 'open', venue: 'Theatre Royal Drury Lane', openingDate: '2026-10-16', previewsStartDate: '2026-10-16', closingDate: '2027-01-09' });
const moved = (a = jcsOld, b = jcsNew, sa = [74, 28], sb = [76, 32], hook = '') =>
  briefs.buildMoved({ descA: desc(a, ...sa), descB: desc(b, ...sb), hook, now: Date.parse('2026-11-03T15:00:00Z') });

test('moved: only the same title, one city, two theatres, older run closed first', () => {
  assert.equal(briefs.orderMoved(jcsNew, jcsOld).older.id, jcsOld.id);
  assert.ok(briefs.TEMPLATES.includes('moved'));
  assert.throws(() => briefs.orderCompare(jcsOld, jcsNew), /one New York and one London/); // compare still refuses a same-city pair
  assert.throws(() => briefs.orderMoved(london, offb), /one city/);
  assert.throws(() => briefs.orderMoved(jcsOld, { ...jcsNew, title: 'Hamilton' }), /same title/);
  assert.throws(() => briefs.orderMoved(jcsOld, { ...jcsNew, venue: 'london palladium' }), /different theatres/);
  assert.throws(() => briefs.orderMoved(jcsOld, { ...jcsNew, venue: '' }), /venue/);
  assert.throws(() => briefs.orderMoved(jcsOld, { ...jcsOld, id: 'z' }), /different theatres/);
  assert.throws(() => briefs.orderMoved(jcsOld, jcsOld), /two different/);
  assert.throws(() => briefs.orderMoved({ ...jcsOld, closingDate: '2026-11-01' }, jcsNew), /closed before/); // overlapping runs are not a move
  assert.throws(() => briefs.orderMoved({ ...jcsOld, closingDate: null, status: 'open' }, jcsNew), /closed before/);
  assert.equal(briefs.orderMoved({ ...jcsOld, closingDate: null }, jcsNew).older.id, jcsOld.id); // closed status without a date is enough
});

test('moved: captions state venue facts, no cross-city caveat, every limit, no stray numbers', () => {
  const m = moved();
  assert.equal(m.older.show.id, jcsOld.id);
  assert.equal(m.delta, 2);
  assert.deepEqual(m.card.sides.map(s => s.label), ['London Palladium', 'Theatre Royal Drury Lane']);
  assert.equal(m.card.kicker, 'Same show, new theatre');
  for (const [net, text] of Object.entries(m.captions)) {
    if (net === 'altText') continue;
    assert.ok(xLength(net, text) <= LIMITS[net], `${net} over its limit`);
    assert.ok(!/[—–]/.test(text), `${net} has a dash`);
    assert.match(text, /At the London Palladium: (Critic Score )?74 from 28 critics/);
    assert.match(text, /At the Theatre Royal Drury Lane: (Critic Score )?76 from 32 critics(?! so far)/);
    if (!['twitter', 'bluesky'].includes(net)) assert.match(text, /moved from the London Palladium to the Theatre Royal Drury Lane/); // the short networks shrink the lead-in to the title
    assert.ok(!/different cities|like-for-like|also reviewed in/.test(text), `${net} carries a cross-city line`);
    assert.ok(cap.movedMarkers(jcsNew, 'London Palladium').every(mk => mk.test(text)), `${net} misses a moved marker`);
    assert.ok(!cap.COMPARE_SENTENCE.test(text) && !cap.SCORE_SENTENCE.test(text), `${net} reuses another post type's sentence`);
    assert.match(text, /\?(\n|$|\s*\n?https)/, `${net} does not end on its question`);
    assert.deepEqual(cap.strayNumbers(text, [74, 28, 76, 32, 2, 2026]), []);
  }
  assert.match(m.captions.facebook, /westendscorecard\.com\/show\/jcs-west-end-2026\?/);
  assert.match(m.captions.facebook, /westendscorecard\.com\/show\/jcs-drury-lane-west-end-2026\?/);
  assert.match(m.captions.twitter, /critics largely agree|carried over/); // a 2-point gap asks about agreement
  assert.match(m.captions.altText, /moved from the London Palladium to the Theatre Royal Drury Lane/);
});

test('moved: a wide gap names the warmer theatre; a new run says "so far"; the hook rules still apply', () => {
  const m = moved(jcsOld, jcsNew, [88, 28], [76, 32]);
  assert.match(m.captions.facebook, /12-point gap\. Why do you think critics warmed to it more at the London Palladium\?/);
  const fresh = briefs.buildMoved({ descA: desc(jcsOld, 74, 28), descB: desc(jcsNew, 76, 6), now: Date.parse('2026-10-20T15:00:00Z') });
  assert.match(fresh.captions.twitter, /76 from 6 critics so far/);
  assert.throws(() => moved(jcsOld, jcsNew, [74, 28], [76, 32], 'It is better now.'), /comparison word/);
  assert.match(moved(jcsOld, jcsNew, [74, 28], [76, 32], 'Same cast, new stage.').captions.facebook, /^Same cast, new stage\./);
  assert.throws(() => briefs.buildMoved({ descA: desc(london, 85, 26), descB: desc(offb, 77, 24), now: NOW }), /one city/);
});

test('moved: a long venue still fits X and Bluesky with the facts and link kept', () => {
  const long = { ...jcsNew, venue: 'The Royal Shakespeare Company Theatre at the Barbican Centre' };
  const m = moved(jcsOld, long);
  for (const net of ['twitter', 'bluesky']) {
    assert.ok(xLength(net, m.captions[net]) <= LIMITS[net], `${net} over its limit`);
    assert.match(m.captions[net], /74 from 28 critics/);
    assert.match(m.captions[net], /https:\/\/westendscorecard\.com\/show\//);
  }
});

test('moved: the card labels sides by theatre, and the ledger entry gets moved markers', () => {
  const html = buildCompareHtml(moved().card);
  assert.match(html, />London Palladium</);
  assert.match(html, />Theatre Royal Drury Lane</);
  assert.match(html, /Same show, new theatre/);
  assert.ok(!/Reviewed in two cities/.test(html));
  assert.match(buildCompareHtml({ ...moved().card, delta: 0 }), /The same score at both theatres/);
  assert.equal(briefs.olderLabelFor('moved', jcsOld), 'London Palladium');
  assert.equal(briefs.olderLabelFor('compare', jcsOld), 'London 2026');
  const mk = entryMarkers({ type: 'brief', template: 'moved', slug: jcsNew.slug, olderLabel: 'London Palladium' });
  assert.ok(mk.every(r => r.test(moved().captions.facebook)));
  // another pair with the same newer production never matches this pair's posts
  assert.ok(!entryMarkers({ type: 'brief', template: 'moved', slug: jcsNew.slug, olderLabel: 'Adelphi Theatre' }).every(r => r.test(moved().captions.facebook)));
  // a compare entry keeps its compare markers
  assert.ok(entryMarkers({ type: 'brief', template: 'compare', slug: offb.slug, olderLabel: 'London 2024' }).some(r => r === cap.COMPARE_SENTENCE));
});

test('moved: the same pair dedupes like a compare pair', () => {
  const pair = briefs.pairKey([jcsOld.id, jcsNew.id]);
  const ledger = { posts: [{ type: 'brief', hash: 'aaaaaaaaaaaa', pair, dueAt: '2026-11-04T15:00:00Z' }] };
  const c = briefs.briefConflicts(ledger, { hash: 'bbbbbbbbbbbb', pair }, Date.parse('2026-11-10T00:00:00Z'));
  assert.equal(c.samePair.hash, 'aaaaaaaaaaaa');
  assert.equal(briefs.briefConflicts(ledger, { hash: 'aaaaaaaaaaaa', pair }, Date.now()).sameHash.hash, 'aaaaaaaaaaaa');
});

test('moved: venue digits, a leading "The", very long venues and previews overlap (ship-check findings)', () => {
  const ny = (venue, over = {}) => show({ id: `p-${venue.length}`, slug: `p-${venue.length}`, title: 'Proof', category: 'off-broadway', venue, status: 'open', openingDate: '2026-10-16', previewsStartDate: '2026-10-16', ...over });
  const oldRun = show({ id: 'p-old', slug: 'p-old', title: 'Proof', category: 'off-broadway', venue: 'The Public Theater', status: 'closed', openingDate: '2026-07-07', previewsStartDate: '2026-06-20', closingDate: '2026-09-05' });
  // digits in a venue name are not stray numbers
  const studio = briefs.buildMoved({ descA: desc(oldRun, 74, 28), descB: desc(ny('Studio 54'), 76, 32), now: NOW });
  assert.match(studio.captions.facebook, /At Studio 54 ?|At the Studio 54: Critic Score 76/);
  // no "the The"
  const the = briefs.buildMoved({ descA: desc(oldRun, 74, 28), descB: desc(ny('The Shed'), 76, 32), now: NOW });
  for (const [net, text] of Object.entries(the.captions)) assert.ok(!/the The\b/i.test(text), `${net} says "the The"`);
  assert.match(the.captions.facebook, /moved from the Public Theater to the Shed\./);
  assert.ok(cap.movedMarkers(ny('The Shed'), 'The Public Theater').every(mk => mk.test(the.captions.facebook)));
  // very long venue names still fit Bluesky and X
  const longOld = { ...oldRun, venue: 'Laura Pels Theatre at the Harold and Miriam Steinberg Center for Theatre' };
  const longNew = ny('Second Stage Theater at the Irene Diamond Stage and Education Center');
  const long = briefs.buildMoved({ descA: desc(longOld, 74, 28), descB: desc(longNew, 76, 32), now: NOW });
  for (const net of ['twitter', 'bluesky']) assert.ok(xLength(net, long.captions[net]) <= LIMITS[net], `${net} over its limit`);
  // a run that overlaps the new run's previews is not a move
  assert.throws(() => briefs.orderMoved({ ...oldRun, closingDate: '2026-10-01' }, ny('Studio 54', { openingDate: '2026-10-16', previewsStartDate: '2026-09-20' })), /closed before/);
});

// ---- AI-written score posts (BRO-6959) ----
const ai = require('./social-autopost/ai-captions.js');
const facts = require('./social-autopost/facts.js');

// Six Broadway openings this fall plus an older production of the first title. All offline.
const AI_NOW = Date.parse('2026-11-04T15:00:00Z');
function aiFixture() {
  const rv = (n, v, t = 3) => Array.from({ length: n }, (_, i) => ({ o: `Outlet ${v} ${i}`, v, s: { rave: 95, positive: 80, mixed: 60, negative: 40 }[v], b: v[0].toUpperCase() + v.slice(1), t }));
  const mk = (id, title, opening, cs, extra = {}) => ({
    show: { id, slug: id, title, type: 'play', category: 'broadway', openingDate: opening, status: 'open' },
    pub: { cs, rc: 20, rv: [...rv(2, 'positive', 1), ...rv(4, 'negative', 1), ...rv(1, 'rave'), ...rv(8, 'positive'), ...rv(5, 'mixed')], ...extra },
  });
  const rows = [
    mk('good-men-2026', 'Good Men', '2026-10-29', 61, { au: { score: 88, sources: { mezzanine: { c: 400 } } }, bo: { tw: { c: 100 } } }),
    mk('b-2026', 'Show B', '2026-09-20', 80), mk('c-2026', 'Show C', '2026-10-01', 75),
    mk('d-2026', 'Show D', '2026-10-10', 70), mk('e-2026', 'Show E', '2026-10-20', 66),
    mk('good-men-1989', 'Good Men', '1989-11-15', 85),
  ];
  const shows = rows.map(r => r.show), slim = Object.fromEntries(rows.map(r => [r.show.id, r.pub]));
  const desc = { show: shows[0], score: 61, tierId: 'mixed', tierLabel: 'Mixed', reviewCount: 20, breakdown: { rave: 1, positive: 10, mixed: 5, negative: 4 } };
  return { ctx: { shows, slim }, desc };
}
const GOOD = {
  lead: 'season-rank',
  post: 'Of the 5 Broadway shows that opened since September 1 and have at least 8 reviews, Good Men has the lowest Critic Score: 61 (Mixed).\n\nThe top-tier critics were rough on it. Only 2 of 6 were positive, and 4 were negative.\n\nAll 20 reviews: 1 rave, 10 positive, 5 mixed, 4 negative.',
  x: 'Good Men has the lowest Critic Score of the 5 Broadway shows that opened since September 1 with at least 8 reviews: 61 (Mixed). Only 2 of 6 top-tier critics were positive.',
};

test('ai fact pool: the season rank keeps its qualifier, audiences get a grade only, an earlier production is offered', () => {
  const { ctx, desc } = aiFixture();
  const pool = facts.buildFactPool(desc.show, ctx, AI_NOW);
  const rank = pool.facts.find(f => f.tag === 'season-rank');
  assert.match(rank.text, /the lowest of the 5 Broadway shows that opened since September 1 and have at least 8 reviews/);
  assert.equal(rank.weight, 3);
  const aud = pool.facts.find(f => f.tag === 'audience');
  assert.match(aud.text, /Audience grade: [A-F][+-]?\./);
  assert.equal(cap.audienceNumber(aud.text.split('.')[0]), null);
  assert.ok(!pool.numbers.has('88'), 'the audience score is never an allowed number');
  assert.match(pool.facts.find(f => f.tag === 'earlier-production').text, /Broadway 1989, Critic Score 85/);
  assert.ok(facts.factSheet(pool).startsWith('SHOW: Good Men (Broadway)'));
});

test('ai checkDraft: a faithful draft passes; numbers, audience scores, dashes and stock phrases are refused', () => {
  const { ctx, desc } = aiFixture();
  const pool = facts.buildFactPool(desc.show, ctx, AI_NOW);
  assert.deepEqual(ai.checkDraft(GOOD, pool, 'Good Men'), []);
  const bad = (field, text) => ai.checkDraft({ ...GOOD, [field]: text }, pool, 'Good Men').join(' | ');
  assert.match(bad('x', `${GOOD.x} Up 12 points.`), /not in the facts: 12/);
  assert.match(bad('x', `${GOOD.x} Twenty-seven critics agree.`), /not in the facts: 27/);
  assert.match(bad('post', `${GOOD.post} Audiences give it 88%.`), /gives audiences a number/);
  assert.match(bad('post', GOOD.post.replace('. Only', ', only') + ' Critics — split.'), /dash/);
  assert.match(bad('x', `The reviews are in. ${GOOD.x}`.slice(0, 250)), /stock opener/);
  assert.match(bad('x', 'Good Men opened to mixed reviews from top-tier critics.'), /must say "Critic Score"/);
  assert.match(bad('x', 'Good Men closes Nov 10, with a Critic Score of 61 (Mixed).'), /must not read like/);
  assert.match(bad('post', GOOD.post.replace('Good Men', 'The show')), /must name the show/);
  assert.deepEqual(ai.wordNumbers('twenty-six reviews, no one, one of them, the second highest, nine critics'), ['26', '2', '9']);
});

test('ai writeScoreCaptions: an approved draft fills every network within limits and keeps the dedupe markers', async () => {
  const { ctx, desc } = aiFixture();
  let checked = 0;
  const r = await ai.writeScoreCaptions(desc, ctx, AI_NOW, { writer: async () => GOOD, checker: async () => { checked++; return { supported: true, problems: [] }; } });
  assert.equal(r.meta.writer, 'ai');
  assert.equal(r.meta.lead, 'season-rank');
  assert.equal(checked, 1);
  for (const [net, text] of Object.entries(r.captions)) {
    if (LIMITS[net]) assert.ok(xLength(net, text) <= LIMITS[net], `${net} ${xLength(net, text)}`);
    if (net !== 'altText') for (const re of postMarkers(desc.show)) assert.match(text, re, `${net} keeps the dedupe marker`);
  }
  assert.ok(r.captions.facebook.startsWith(GOOD.post));
  assert.match(r.captions.instagram, /\(link in bio\)/);
});

test('ai writeScoreCaptions: a rejected draft is rewritten once, then the template stands in; errors never throw', async () => {
  const { ctx, desc } = aiFixture();
  const template = buildCaptions(desc);
  const prompts = [];
  // First draft has a stray number; the rewrite (which sees the problem) is clean.
  const drafts = [{ ...GOOD, x: `${GOOD.x} Up 12.` }, GOOD];
  const r1 = await ai.writeScoreCaptions(desc, ctx, AI_NOW, { writer: async p => { prompts.push(p); return drafts.shift(); }, checker: async () => ({ supported: true, problems: [] }) });
  assert.equal(r1.meta.writer, 'ai');
  assert.equal(r1.meta.attempts, 2);
  assert.match(prompts[1], /not in the facts: 12/);
  // The fact checker objects both times: template.
  const r2 = await ai.writeScoreCaptions(desc, ctx, AI_NOW, { writer: async () => GOOD, checker: async () => ({ supported: false, problems: ['"rough" overstates it'] }) });
  assert.equal(r2.meta.writer, 'template');
  assert.deepEqual(r2.captions, template);
  assert.match(r2.meta.problems[0], /fact check/);
  // The writer is down: template, with the reason.
  const r3 = await ai.writeScoreCaptions(desc, ctx, AI_NOW, { writer: async () => { throw new Error('Claude writer HTTP 529'); }, checker: async () => ({ supported: true, problems: [] }) });
  assert.equal(r3.meta.writer, 'template');
  assert.match(r3.meta.fallback, /529/);
  assert.equal(r3.meta.outage, true, 'an API failure is flagged so run.js reports it');
  assert.deepEqual(r3.captions, template);
});

test('ai writer switch: live follows config; dry runs draft only when forced; kill switch and missing keys win', () => {
  const keys = { ANTHROPIC_API_KEY: 'x', OPENAI_API_KEY: 'y' };
  assert.match(ai.aiDisabledReason(keys), /enabled is false/);
  assert.equal(ai.aiDisabledReason(keys, { enabled: true }), null);
  assert.match(ai.aiDisabledReason(keys, { enabled: true, dryRun: true }), /dry run/, 'a preview never pays unless forced');
  assert.equal(ai.aiDisabledReason({ ...keys, SOCIAL_AI_CAPTIONS_FORCE: 'true' }, { dryRun: true }), null);
  assert.match(ai.aiDisabledReason({ ...keys, SOCIAL_AI_CAPTIONS_FORCE: 'true' }, { dryRun: false }), /enabled is false/, 'force never turns it on for live posts');
  assert.match(ai.aiDisabledReason({ ANTHROPIC_API_KEY: 'x' }, { enabled: true }), /OPENAI/);
  assert.match(ai.aiDisabledReason({ OPENAI_API_KEY: 'y' }, { enabled: true }), /ANTHROPIC/);
  assert.match(ai.aiDisabledReason({ ...keys, SOCIAL_AI_CAPTIONS_DISABLED: 'true' }, { enabled: true }), /DISABLED/);
});

test('ai writeScoreCaptions: a "supported" verdict that lists a problem is a rejection; a spent run budget means template', async () => {
  const { ctx, desc } = aiFixture();
  const r = await ai.writeScoreCaptions(desc, ctx, AI_NOW, { writer: async () => GOOD, checker: async () => ({ supported: true, problems: ['"rough" overstates it'] }) });
  assert.equal(r.meta.writer, 'template');
  assert.equal(r.meta.attempts, 2);
  let called = 0;
  const late = await ai.writeScoreCaptions(desc, ctx, AI_NOW, { deadline: Date.now() - 1, writer: async () => { called++; return GOOD; }, checker: async () => ({ supported: true, problems: [] }) });
  assert.equal(late.meta.writer, 'template');
  assert.match(late.meta.fallback, /budget/);
  assert.equal(called, 0);
});

test('ai fact pool: ranks use the shown (rounded) score, so equal scores are a tie', () => {
  const { ctx, desc } = aiFixture();
  ctx.slim['b-2026'].cs = 61.4; // shows as 61, same as Good Men; nothing lower
  const rank = facts.buildFactPool(desc.show, ctx, AI_NOW).facts.find(f => f.tag === 'season-rank');
  assert.match(rank.text, /tied for the lowest of the 5 Broadway shows/);
});

test('ai fact pool: an earlier production outside a social market (a tour) is skipped, not a crash', () => {
  const { ctx, desc } = aiFixture();
  const tour = { id: 'good-men-tour-2020', slug: 'good-men-tour-2020', title: 'Good Men', type: 'play', category: 'tour', openingDate: '2020-01-10' };
  ctx.shows.push(tour); ctx.slim[tour.id] = { cs: 50, rc: 12, rv: [] };
  const pool = facts.buildFactPool(desc.show, ctx, AI_NOW);
  assert.match(pool.facts.find(f => f.tag === 'earlier-production').text, /Broadway 1989/);
});

test('ai writeScoreCaptions: a kept draft is reused only while the fact sheet is unchanged', async () => {
  const { ctx, desc } = aiFixture();
  const cache = {}; let writes = 0;
  const deps = { cache, writer: async () => { writes++; return GOOD; }, checker: async () => ({ supported: true, problems: [] }) };
  await ai.writeScoreCaptions(desc, ctx, AI_NOW, deps);
  const again = await ai.writeScoreCaptions(desc, ctx, AI_NOW, deps);
  assert.equal(again.meta.reused, true);
  assert.equal(writes, 1);
  ctx.slim['good-men-2026'].bo.tw.c = 91; // a fact changed: draft again
  const fresh = await ai.writeScoreCaptions(desc, ctx, AI_NOW, deps);
  assert.ok(!fresh.meta.reused);
  assert.equal(writes, 2);
});

test('ai fact pool: an earlier production of another type (an opera vs the play) is not offered; closing days count New York calendar days', () => {
  const { ctx, desc } = aiFixture();
  ctx.shows.find(s => s.id === 'good-men-1989').type = 'opera';
  assert.ok(!facts.buildFactPool(desc.show, ctx, AI_NOW).facts.some(f => f.tag === 'earlier-production'));
  desc.show.closingDate = '2026-11-20'; // AI_NOW is 10am New York on Nov 4
  assert.match(facts.buildFactPool(desc.show, ctx, AI_NOW).facts.find(f => f.tag === 'closing').text, /16 days after this post/);
});

test('ai checkDraft: a number in the title never vouches for a claim; decimals are refused', () => {
  const { ctx, desc } = aiFixture();
  const pool = facts.buildFactPool(desc.show, ctx, AI_NOW);
  const t = 'Good Men 13';
  const d = { post: GOOD.post.replace(/Good Men/g, t), x: GOOD.x.replace('Good Men', t) };
  assert.deepEqual(ai.checkDraft(d, pool, t), []);
  assert.match(ai.checkDraft({ ...d, x: `${d.x} 13 raves.` }, pool, t).join(' | '), /not in the facts: 13/);
  assert.match(ai.checkDraft({ ...d, x: d.x.replace('61 (Mixed)', '61.4 (Mixed)') }, pool, t).join(' | '), /decimal/);
});

// BRO-6935: touring and out-of-town shows post on the Broadway accounts, score lane only.
test('touring: US tryouts post, UK regional, local-only and tour legs do not', () => {
  const reg = over => show({ id: 'r-2026', category: 'regional', venue: 'Goodman Theatre, Chicago, IL', ...over });
  assert.equal(sel.touringEligible(reg(), [reg()]), true);
  assert.equal(sel.touringEligible(reg({ venue: 'Royal Shakespeare Theatre, Stratford-upon-Avon' })), false, 'UK flagship house');
  assert.equal(sel.touringEligible(reg({ localOnly: true })), false);
  assert.equal(sel.touringEligible(reg({ tourParent: 'big-tour' })), false, 'one leg of a multi-venue tour');
});

test('touring: only the first national tour launch with launch evidence posts', () => {
  const tour = over => show({ id: 'a-tour-2024', category: 'tour', tourOf: 'a-2019', tourLaunchEvidence: 'roundup 2024', openingDate: '2024-10-20', ...over });
  const first = tour(), relaunch = tour({ id: 'a-tour-2027', openingDate: '2027-01-12' });
  assert.equal(sel.touringEligible(first, [first, relaunch]), true);
  assert.equal(sel.touringEligible(relaunch, [first, relaunch]), false, 'a relaunch is not the first launch');
  assert.equal(sel.touringEligible(tour({ tourLaunchEvidence: undefined }), []), false, 'no launch evidence');
  assert.equal(sel.touringEligible(first), false, 'fails closed without the show list');
  const second = tour({ id: 'a-tour-2026', tourOf: 'a-2025', openingDate: '2026-02-01', title: first.title });
  assert.equal(sel.touringEligible(second, [first, second]), false, 'a second tour with a new tourOf and the same title');
  assert.equal(sel.touringEligible(tour({ tourParent: 'p' }), []), false);
});

test('touring: score lane only, routed to the Broadway set, floors stricter than Off-Broadway', () => {
  const C = require('./social-autopost/config.js');
  const tour = show({ id: 't-tour-2026', category: 'tour', tourOf: 't-2020', tourLaunchEvidence: 'x' });
  assert.equal(sel.isEligibleShow(tour), false, 'roundups, closing-soon and backfill never pick touring shows');
  assert.equal(sel.isEligibleShow(tour, { allowTouring: true, shows: [tour] }), true);
  assert.deepEqual(routing.targetSets(tour, NONE), ['broadway']);
  const lond = { outletId: 'telegraph' };
  assert.deepEqual(routing.targetSets(tour, [lond], SETS_BOTH, []), ['broadway'], 'never cross-posted to the West End accounts');
  for (const cat of ['regional', 'tour']) {
    assert.ok(C.SCORE_FLOORS[cat].t1 >= 1 && C.SCORE_FLOORS[cat].total >= C.SCORE_FLOORS['off-broadway'].total, cat);
  }
  // a 1 tier-1 review show clears the floor; a show with none does not
  const s = { ...tour, openingDate: '2026-10-01' };
  const ok = sel.scoreSettled(s, { reviewsByShow: { [s.id]: reviews(1, 3, 6) }, slim: { [s.id]: { cs: 80, rc: 10 } }, getOutletTier, shows: [s] });
  const none = sel.scoreSettled(s, { reviewsByShow: { [s.id]: reviews(0, 3, 8) }, slim: { [s.id]: { cs: 80, rc: 11 } }, getOutletTier, shows: [s] });
  assert.equal(ok.ok, true);
  assert.equal(none.ok, false);
  assert.equal(sel.scoreDecision(tour, { ...base(tour), done: new Set(), now: Date.parse('2026-11-06T15:00:00Z') }).why === 'ineligible', false);
});

test('short captions drop the question before clipping a show name past recognition', () => {
  const cap = require('./social-autopost/captions.js');
  const show = { id: 'clifford-odets-waiting-for-lefty-off-broadway', slug: 'clifford-odets-waiting-for-lefty-off-broadway', title: 'Clifford Odets’ Waiting for Lefty', category: 'off-broadway' };
  const c = cap.buildCaptions({ show, score: 68, tierId: 'worth-seeing', tierLabel: 'Worth Seeing', reviewCount: 10, breakdown: { rave: 2, positive: 4, mixed: 3, negative: 1 } });
  assert.match(c.twitter, /Clifford Odets’ Waiting for Lefty has a Critic Score of 68/);
  // Bluesky counts the long link in full: the title may shorten, but it must still name the show.
  assert.match(c.bluesky, /^Clifford Odets’ Waiting.{0,12} has a Critic Score of 68/);
  assert.ok([...c.bluesky].length <= LIMITS.bluesky);
  // With the question too, the old order clipped the title to "Clifford…"; a long question now goes first.
  const long = cap.buildCaptions({ show: { ...show, title: 'Clifford Odets’ Waiting for Lefty and Other Plays' }, score: 68, tierId: 'worth-seeing', tierLabel: 'Worth Seeing', reviewCount: 10, breakdown: { rave: 2, positive: 4, mixed: 3, negative: 1 } });
  assert.doesNotMatch(long.bluesky, /^Clifford… /);
  assert.match(long.bluesky, /^Clifford Odets’ Waiting/);
});

// BRO-7188: a Buffer plan lapse (2026-11-08: limit 3, 7 connected, 4 of ours locked)
// pages the owner instead of riding the workflow's digest-only failure.
const planCh = (service, plan, extra = {}) => ({ id: `ch-${service}`, service, key: service, set: 'broadway', network: service, organizationId: 'org', orgPlan: plan, ...extra });
const lapsed = { channelCount: 7, limit: 3 };

test('plan limit: locked channels in an org over its plan limit raise the alert, naming them', () => {
  const st = bufferLib.planLimitStatus([planCh('facebook', lapsed, { isLocked: true }), planCh('twitter', lapsed, { isLocked: true }), planCh('instagram', lapsed)]);
  assert.equal(st.state, 'alert');
  assert.match(st.message, /allows 3 channel\(s\) but 7 are connected, so Buffer locked facebook, twitter\./);
  assert.match(st.message, /renewed or upgraded/);
});

test('plan limit: a lock the plan does not explain, an unlimited plan, or a channel we ignore is not a plan problem', () => {
  assert.deepEqual(bufferLib.planLimitStatus([planCh('facebook', { channelCount: 3, limit: 7 }, { isLocked: true })]), { state: 'clear' });
  assert.deepEqual(bufferLib.planLimitStatus([planCh('facebook', { channelCount: 9, limit: null }, { isLocked: true })]), { state: 'clear' });
  assert.deepEqual(bufferLib.planLimitStatus([planCh('facebook', lapsed, { isLocked: true, set: null, key: null }), planCh('bluesky', lapsed)]), { state: 'clear' });
  assert.deepEqual(bufferLib.planLimitStatus([planCh('facebook', lapsed, { isDisconnected: true })]), { state: 'clear' });
});

test('plan limit: an unread plan neither pages nor re-arms', () => {
  assert.deepEqual(bufferLib.planLimitStatus([planCh('facebook', null, { isLocked: true }), planCh('bluesky', lapsed)]), { state: 'unknown' });
  // One org unreadable must not hide another org that is plainly over its limit.
  assert.equal(bufferLib.planLimitStatus([planCh('facebook', null, { isLocked: true }), planCh('bluesky', lapsed, { isLocked: true, organizationId: 'org2' })]).state, 'alert');
});

test('plan limit: routePlanStatus pages on a lapse, re-arms when clear, does nothing when unknown, never throws', async () => {
  const { routePlanStatus, PLAN_LIMIT_KEY } = require('./social-autopost/plan-alert.js');
  const calls = [];
  const router = (over = {}) => ({
    routeAlert: async o => { calls.push(['route', o]); return { action: 'human', delivered: true, ...over }; },
    resolveCondition: k => { calls.push(['resolve', k]); return true; },
  });
  const alert = bufferLib.planLimitStatus([planCh('facebook', lapsed, { isLocked: true })]);
  assert.deepEqual(await routePlanStatus(alert, { router: router() }), { sent: 'human' });
  assert.equal(calls[0][1].conditionKey, PLAN_LIMIT_KEY);
  assert.equal(calls[0][1].disposition, 'human');
  assert.match(calls[0][1].description, /Buffer locked facebook/);
  assert.match((await routePlanStatus(alert, { router: router({ delivered: false }) })).problem, /did not send/);
  calls.length = 0;
  assert.deepEqual(await routePlanStatus({ state: 'clear' }, { router: router() }), { resolved: true });
  assert.deepEqual(calls, [['resolve', PLAN_LIMIT_KEY]]);
  calls.length = 0;
  assert.deepEqual(await routePlanStatus({ state: 'unknown' }, { router: router() }), {});
  assert.deepEqual(calls, []);
  const broken = { routeAlert: async () => { throw new Error('resend down'); }, resolveCondition: () => false };
  assert.match((await routePlanStatus(alert, { router: broken })).problem, /alerting the owner failed: resend down/);
});

test('plan limit: run.js records the status for the alert step and returns the problem', () => {
  const run = require('./social-autopost/run.js');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'plan-')), 'buffer-plan.json');
  const saved = process.env.BUFFER_PLAN_STATUS_FILE;
  process.env.BUFFER_PLAN_STATUS_FILE = file;
  try {
    assert.match(run.recordPlanStatus([planCh('facebook', lapsed, { isLocked: true })]), /Buffer locked facebook/);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).state, 'alert');
    assert.equal(run.recordPlanStatus([planCh('facebook', lapsed)]), null);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).state, 'clear');
  } finally {
    if (saved === undefined) delete process.env.BUFFER_PLAN_STATUS_FILE; else process.env.BUFFER_PLAN_STATUS_FILE = saved;
  }
});

test('plan limit: the key pages the owner with a billing action', () => {
  const pw = require('./lib/page-worthy-alerts.js');
  assert.equal(pw.isPageWorthy('social:buffer-plan-limit'), true);
  assert.match(pw.ownerActionFor('social:buffer-plan-limit'), /Buffer plan/);
});

test('plan limit: listChannels carries each org plan, and falls back to no plan when Buffer refuses the fields', async () => {
  const http = require('http');
  for (const refuse of [false, true]) {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        const { query } = JSON.parse(body);
        let out;
        if (/limits/.test(query)) out = refuse ? { errors: [{ message: 'Cannot query field "limits"' }] } : { data: { account: { organizations: [{ id: 'o1', name: 'BSC', channelCount: 7, limits: { channels: 3 } }] } } };
        else if (/organizations/.test(query)) out = { data: { account: { organizations: [{ id: 'o1', name: 'BSC' }] } } };
        else out = { data: { channels: [{ id: 'c1', name: 'fb', service: 'facebook', isLocked: true }] } };
        res.writeHead(200, { 'Content-Type': 'application/json', 'X-Ratelimit-Remaining': '100', 'X-Ratelimit-Reset': '1793051582' });
        res.end(JSON.stringify(out));
      });
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const saved = { url: process.env.BUFFER_API_URL, key: process.env.BUFFER_API_KEY };
    process.env.BUFFER_API_URL = `http://127.0.0.1:${server.address().port}`;
    process.env.BUFFER_API_KEY = 'fake';
    try {
      const chs = await bufferLib.listChannels();
      assert.equal(chs.length, 1);
      assert.deepEqual(chs[0].orgPlan, refuse ? null : { channelCount: 7, limit: 3 });
    } finally {
      for (const [k, v] of [['BUFFER_API_URL', saved.url], ['BUFFER_API_KEY', saved.key]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      await new Promise(r => server.close(r));
    }
  }
});

// BRO-7417: an owner-approved brief skips the BRO-7413 notability gate; every automatic lane keeps it.
// These turn the gate on (this file runs with it off, line 16) and drive postCompare through the fake Buffer.
const withNotableGate = async fn => {
  const NO = require('./social-autopost/config.js').NOTABLE_ONLY;
  const was = NO.enabled;
  NO.enabled = true;
  try { await fn(); } finally { NO.enabled = was; }
};
const tinyOb = show({ id: 'tiny-ob-7417-2026', slug: 'tiny-ob-7417', title: 'Tiny', category: 'off-broadway', venue: 'A Basement', openingDate: '2026-10-15' });
const tinySlim = { [tinyOb.id]: { cs: 70, rc: 3, rv: [{ t: 3 }, { t: 3 }, { t: 2 }], au: { sources: {} } } }; // 0 tier-1, no audience: not notable
const gatePost = async ({ newer, slim, ungated, type }) => {
  const run = require('./social-autopost/run.js');
  await bufferLib.listChannels().catch(() => {});
  const ledger = { _meta: { bufferValidatedChannels: lcChannels.map(c => c.id) }, posts: [] };
  const caps = Object.fromEntries(['twitter', 'bluesky', 'threads', 'instagram', 'facebook'].map(n => [n, `${newer.title} brief`]));
  await run.postCompare({
    label: `${type}:${newer.id}`, shows: [newer], newer, olderLabel: '', captions: { ...caps, altText: 'x' }, imageUrl: 'https://img.example/x.jpg',
    ctx: { ledger, slim, ledgerFile: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gate-ledger-')), 'ledger.json') }, buffer: bufferLib, channels: lcChannels,
    now: FRI, earliest: FRI, summary: [], problems: [], ungated, markers: [/(?!)/],
    entry: { type, id: `${type}:${newer.id}`, showId: newer.id },
  });
  return ledger;
};

test('BRO-7417: an owner-approved brief for a non-notable Off-Broadway show posts to the Broadway accounts', async () => {
  await withNotableGate(async () => {
    assert.ok(!require('./social-autopost/notable.js').socialNotable(tinyOb, tinySlim), 'fixture is not notable');
    await withFakeBuffer(240, [], async seen => {
      const ledger = await gatePost({ newer: tinyOb, slim: tinySlim, ungated: true, type: 'brief' });
      assert.equal(seen.created.length, 5, 'brief goes out on all five Broadway networks');
      assert.ok(seen.created.every(i => lcChannels.some(c => c.id === i.channelId && c.set === 'broadway')));
      assert.ok(ledger.posts.find(p => p.type === 'brief'));
    });
  });
});

test('BRO-7417: the automatic lanes stay gated for the same non-notable show (score post, compare tail)', async () => {
  await withNotableGate(async () => {
    // Score post: the show is not eligible, so no score event is ever built for it.
    assert.deepEqual(require('./social-autopost/routing.js').targetSets(tinyOb, [], require('./social-autopost/config.js').CHANNEL_SETS, null, tinySlim), []);
    assert.equal(sel.isEligibleShow(tinyOb, { slim: tinySlim }), false);
    assert.equal(sel.findScoreEvents({ shows: [tinyOb], ledger: { posts: [] }, now: FRI, slim: tinySlim, getOutletTier, reviewsByShow: { [tinyOb.id]: reviews(0, 3, 0) } }).length, 0);
    // The shared post tail without ungated (closing-soon, roundup, london-compare) finds no channel.
    await withFakeBuffer(240, [], async seen => {
      await assert.rejects(gatePost({ newer: tinyOb, slim: tinySlim, ungated: false, type: 'closing-soon' }), /no usable channel/);
      assert.equal(seen.created.length, 0);
    });
  });
});

test('BRO-7417: london-compare with the gate on posts when its New York show is notable, and never when it is not', async () => {
  await withNotableGate(async () => {
    // Notable (Broadway) NYC side: selected and posted on all five networks.
    assert.equal(lcFind({ posts: [scorePost()] }, at('2026-10-21T14:05:00Z')).length, 1);
    const ledger = lcLedger();
    await withFakeBuffer(240, [{ id: 'p1', text: `Lc https://broadwayscorecard.com/show/${lc.ny.slug}?utm_source=twitter`, status: 'sent', dueAt: '2026-10-20T14:00:00.000Z' }], async seen => {
      await lcPost(ledger);
      assert.equal(seen.created.length, 5);
    });
    // Non-notable Off-Broadway NYC side: never selected, and the post tail refuses it too.
    const obNy = { ...lc.ny, id: 'lc-ob-2026', category: 'off-broadway', venue: 'A Basement' };
    const obSlim = { [obNy.id]: { cs: 80, rc: 3, rv: [{ t: 3 }], au: { sources: {} } }, [lc.we.id]: lcSlim[lc.we.id] };
    const d = sel.londonCompareDecision(obNy, { shows: [obNy, lc.we], ledger: { posts: [scorePost({ showId: obNy.id })] }, now: at('2026-10-21T14:05:00Z'), slim: obSlim, done: new Set() });
    assert.equal(d.why, 'ineligible');
    const built = briefs.buildCompare({ descA: desc(lc.we, 84, 30), descB: desc(obNy, 80, 3), hook: '', now: FRI });
    assert.equal(built.newer.show.id, obNy.id, 'the New York show is the newer side the gate checks');
    await withFakeBuffer(240, [], async seen => {
      await assert.rejects(gatePost({ newer: obNy, slim: obSlim, ungated: false, type: 'london-compare' }), /no usable channel/);
      assert.equal(seen.created.length, 0);
    });
  });
});

test('BRO-7417: the post tail judges notability on ctx.slim, not on the public show files (revert run.js slim: ctx.slim and this fails)', async () => {
  await withNotableGate(async () => {
    const hot = show({ id: 'hot-ob-7417-2026', slug: 'hot-ob-7417', title: 'Hot', category: 'off-broadway', venue: 'A Basement', openingDate: '2026-10-15' });
    const hotSlim = { [hot.id]: { cs: 82, rc: 6, rv: [{ t: 1 }, { t: 1 }, { t: 1 }, { t: 1 }], au: { sources: {} } } }; // 4 tier-1: notable
    assert.ok(require('./social-autopost/notable.js').socialNotable(hot, hotSlim), 'fixture is notable through ctx.slim');
    assert.ok(!require('./social-autopost/notable.js').socialNotable(hot), 'and not through the public files (none exist for it)');
    await withFakeBuffer(240, [], async seen => {
      await gatePost({ newer: hot, slim: hotSlim, ungated: false, type: 'closing-soon' });
      assert.equal(seen.created.length, 5);
    });
  });
});

// ── About paragraph (BRO-7244) ──
const ab = require('./social-autopost/about-line.js');
const ABOUT = 'Every marine is played by a retired officer, and the audience votes on the verdict from the jury box.';
const REVIEWS = ['A cast of retired officers plays the marines in 1986.', 'The crowd sits as the jury and gives its verdict by a show of hands.', 'Twelve benches face the stand.'];
const isAbout = p => /Write one short paragraph/.test(p);
const okCheck = async () => ({ supported: true, problems: [] });
const aboutWriter = line => async p => (isAbout(p) ? { hook: 'audience is the jury', line } : GOOD);
const withoutAbout = (ctx, desc) => ai.writeScoreCaptions(desc, ctx, AI_NOW, { writer: async () => GOOD, checker: okCheck });

test('about paragraph: goes second in the long post only; X and Bluesky are untouched; off means today\'s captions', async () => {
  const { ctx, desc } = aiFixture();
  const off = await withoutAbout(ctx, desc);
  const on = await ai.writeScoreCaptions(desc, ctx, AI_NOW, { writer: aboutWriter(ABOUT), checker: okCheck, reviews: REVIEWS });
  assert.equal('aboutLine' in off.meta, false);
  const [lead, ...rest] = GOOD.post.split('\n\n');
  const want = [lead, ABOUT, ...rest].join('\n\n');
  for (const net of ['facebook', 'instagram']) assert.equal(on.captions[net], off.captions[net].replace(GOOD.post, want));
  for (const net of ['twitter', 'bluesky', 'altText']) assert.equal(on.captions[net], off.captions[net]);
  for (const net of Object.keys(LIMITS)) {
    assert.ok(xLength(net, on.captions[net]) <= LIMITS[net], net);
    for (const re of postMarkers(desc.show)) assert.match(on.captions[net], re, `${net} keeps the dedupe marker`);
  }
  assert.equal(on.meta.aboutLine, 'ai');
});

test('about paragraph: Threads drops it before it drops the long post', () => {
  const { desc } = aiFixture();
  const long = { ...GOOD, post: GOOD.post.padEnd(330, ' more') };
  assert.ok(ai.captionsFromDraft(desc, long, ABOUT).threads.startsWith(long.post));
  assert.ok(ai.captionsFromDraft(desc, GOOD, ABOUT).threads.includes(ABOUT));
});

test('about paragraph: refused, too few reviews or an outage posts without it and never holds the post', async () => {
  const { ctx, desc } = aiFixture();
  const plain = (await withoutAbout(ctx, desc)).captions;
  const run = (writer, checker = okCheck, reviews = REVIEWS) => ai.writeScoreCaptions(desc, ctx, AI_NOW, { reviews, writer, checker });
  const refused = await run(aboutWriter(ABOUT), async p => (/PARAGRAPH:/.test(p) ? { supported: false, problems: ['no retired officers'] } : { supported: true, problems: [] }));
  assert.deepEqual(refused.captions, plain);
  assert.equal(refused.meta.aboutLine, 'none: lines failed checks');
  const down = await run(async p => { if (isAbout(p)) throw new Error('Claude writer HTTP 529'); return GOOD; });
  assert.deepEqual(down.captions, plain);
  assert.equal(down.meta.writer, 'ai');
  assert.equal(down.meta.aboutOutage, true);
  assert.equal((await run(aboutWriter(null))).meta.aboutLine, 'none: too little known about the show');
  let asked = 0;
  const few = await run(async p => { if (isAbout(p)) asked++; return GOOD; }, okCheck, REVIEWS.slice(0, 2));
  assert.equal(asked, 0);
  assert.deepEqual(few.captions, plain);
});

test('about paragraph: review text never reaches the log, the metadata or the draft cache', async () => {
  const { ctx, desc } = aiFixture();
  const logs = [], cache = {};
  const copied = 'The crowd sits as the jury and gives its verdict every night.', lines = [copied, ABOUT, ABOUT];
  let checks = 0;
  const r = await ai.writeScoreCaptions(desc, ctx, AI_NOW, {
    reviews: REVIEWS, cache, log: m => logs.push(m),
    writer: async p => (isAbout(p) ? { hook: REVIEWS[1], line: lines.shift() } : GOOD),
    checker: async p => (/PARAGRAPH:/.test(p) && !checks++ ? { supported: false, problems: [`the source says ${REVIEWS[0]}`] } : { supported: true, problems: [] }),
  });
  assert.equal(r.meta.aboutLine, 'ai');
  assert.equal(logs.filter(l => /about line \d rejected: (?:copied phrase|fact check)$/.test(l)).length, 2, logs.join('\n'));
  assert.doesNotMatch(JSON.stringify([logs, r, cache]), /sits as the jury|retired officers plays/);
  const broken = await ab.writeAboutLine('x', '', { writer: async () => JSON.parse(REVIEWS[1]), checker: okCheck });
  assert.equal(broken.reason, 'unreadable reply');
});

test('about paragraph: is skipped when it would eat the time other posts need', async () => {
  const { ctx, desc } = aiFixture();
  let asked = 0;
  const r = await ai.writeScoreCaptions(desc, ctx, AI_NOW, { reviews: REVIEWS, checker: okCheck, deadline: Date.now() + 2 * 60e3, writer: async p => { if (isAbout(p)) asked++; return GOOD; } });
  assert.equal(r.meta.writer, 'ai');
  assert.equal(asked, 0);
});

test('about paragraph: a rejected line is rewritten with the reasons', async () => {
  const { desc } = aiFixture();
  const prompts = [], lines = [`${ABOUT.slice(0, -1)} in 2004.`, ABOUT];
  const r = await ab.writeAboutLine(ab.aboutFacts(desc.show, REVIEWS), GOOD.post, { writer: async p => { prompts.push(p); return { hook: 'h', line: lines.shift() }; }, checker: okCheck });
  assert.equal(r.text, ABOUT);
  assert.match(prompts[1], /not in the facts: 2004/);
});

test('about paragraph: code refuses praise, dashes, quotes, review talk, unknown numbers and copied phrases', () => {
  const src = ab.aboutFacts(aiFixture().desc.show, REVIEWS);
  assert.deepEqual(ab.checkAboutLine(ABOUT, src), []);
  assert.deepEqual(ab.checkAboutLine('Set in the 1980s, it seats the audience on twelve benches and asks for a verdict.', src), []);
  for (const [bad, why] of [
    [ABOUT.replace('Every', 'Every acclaimed'), /praise/], [ABOUT.replace(', and', ' — and'), /dash/], [ABOUT.replace('retired', '"retired"'), /quotation/],
    [ABOUT.replace('audience', 'critics'), /critics or reviews/], [`${ABOUT}\nMore.`, /one paragraph/], ['Short.', /characters/], [undefined, /reply was not/],
    [ABOUT.replace('Every marine', 'Fourteen marines'), /not in the facts: 14/], [ABOUT.replace('marine', 'marine of the 1920s'), /not in the facts/],
    ['The crowd sits as the jury and gives its verdict every night.', /copies/],
  ]) assert.match(ab.checkAboutLine(bad, src).join(' '), why, String(bad));
});

test('about paragraph: a kept draft is dropped when it is switched on or the sources change, and after an outage or a spent budget', async () => {
  const { ctx, desc } = aiFixture();
  let cache = {}, posts = 0, down = false;
  const writer = async p => { if (!isAbout(p)) { posts++; return GOOD; } if (down) throw new Error('Claude writer HTTP 529'); return { hook: 'h', line: ABOUT }; };
  const go = reviews => ai.writeScoreCaptions(desc, ctx, AI_NOW, { cache, writer, checker: okCheck, reviews });
  await go();
  // Off: the same key as before the paragraph existed, so kept drafts survive.
  const sheet = facts.factSheet(facts.buildFactPool(desc.show, ctx, AI_NOW));
  assert.equal(cache[desc.show.id].sheetHash, createHash('sha1').update(ai.writerPrompt(sheet, null)).digest('hex').slice(0, 16));
  await go(REVIEWS);
  assert.equal(posts, 2);
  assert.equal((await go(REVIEWS)).meta.reused, true);
  await go([...REVIEWS, 'It is set in Cuba.']);
  assert.equal(posts, 3);
  cache = {}; down = true;
  assert.equal((await go(REVIEWS)).meta.aboutOutage, true);
  assert.deepEqual(cache, {});
  const late = await ab.writeAboutLine(ab.aboutFacts(desc.show, REVIEWS), GOOD.post, { writer, checker: okCheck, late: () => true });
  assert.equal(late.retry, true);
});

test('about paragraph: odd show data never throws, and review files are filtered', () => {
  const show = aiFixture().desc.show;
  for (const odd of ['Ann Star', { name: 'Ann Star' }, null, [null, 'Ann Star', {}, { role: 'Ensemble' }]]) {
    const text = ab.aboutFacts({ ...show, cast: odd, creativeTeam: odd, castBilling: odd }, REVIEWS);
    assert.match(text, /REVIEW 3/);
    assert.doesNotMatch(text, /undefined/);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'about-'));
  fs.mkdirSync(path.join(dir, 's'));
  const put = (name, r) => fs.writeFileSync(path.join(dir, 's', name), typeof r === 'string' ? r : JSON.stringify(r));
  const good = { contentTier: 'complete', fullText: 'word '.repeat(300) };
  put('a.json', good); put('b.json', { ...good, wrongProduction: true }); put('c.json', { ...good, wrongShow: true }); put('d.json', { ...good, contentTier: 'excerpt' }); put('e.json', '{bad'); put('f.txt', 'x');
  assert.equal(ab.reviewTexts('s', dir).length, 1);
  assert.deepEqual(ab.reviewTexts('missing', dir), []);
  fs.rmSync(dir, { recursive: true });
});
