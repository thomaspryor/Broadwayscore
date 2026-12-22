// BRO-9741: the weekly social channels email. Tom's rule: a change counts only
// against the channel's own normal and only when it is bigger than normal weekly
// swing; a quiet week says so. These tests pin that behaviour.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { buildChannelsReport, weekKey, postNumbers } = require('./social-channels-report.js');
const { buildHtml } = require('./social-channels-email.js');

const NOW = Date.parse('2026-12-22T14:00:00Z'); // Tuesday; report week = Mon Dec 14
const DAY = 86400000;

// Steady account: every network posts on Tue and Thu each week with similar numbers.
function steadyPosts({ weeks = 9, tiktokThisWeek = 160, xReach = 100 } = {}) {
  const posts = [];
  for (let w = 0; w < weeks; w++) {
    const monday = Date.parse('2026-12-14T17:00:00Z') - (weeks - 1 - w) * 7 * DAY;
    for (const d of [1, 3]) {
      const sentAt = new Date(monday + d * DAY).toISOString();
      const last = w === weeks - 1;
      posts.push({ id: `x${w}${d}`, service: 'twitter', sentAt, lane: 'score', title: 'X post', metrics: [{ type: 'impressions', value: xReach + (d * 7) % 13 }, { type: 'reactions', value: 1 }] });
      posts.push({ id: `t${w}${d}`, service: 'tiktok', sentAt, lane: 'video', title: `Video ${w}${d}`, metrics: [{ type: 'views', value: last && d === 1 ? tiktokThisWeek : 150 + (w % 3) * 10 }, { type: 'reactions', value: 3 }] });
      posts.push({ id: `b${w}${d}`, service: 'bluesky', sentAt, lane: 'score', title: 'Bsky', metrics: [{ type: 'reactions', value: 1 }] });
    }
  }
  return posts;
}
const steadyPeople = () => Object.fromEntries(Array.from({ length: 9 }, (_, i) => [new Date(Date.parse('2026-10-19T12:00:00Z') + i * 7 * DAY).toISOString().slice(0, 10), { twitter: 4, bluesky: 1 }]));

test('weekKey is the UTC Monday, as the traffic email counts weeks', () => {
  assert.equal(weekKey(Date.parse('2026-12-20T23:59:00Z')), '2026-12-14'); // Sun, last minute UTC
  assert.equal(weekKey(Date.parse('2026-12-21T00:00:00Z')), '2026-12-21'); // Mon 00:00 UTC
  assert.equal(weekKey(Date.parse('2026-12-17T12:00:00Z')), '2026-12-14'); // midweek
});

test('Buffer metrics: views or impressions are reach; Bluesky has none', () => {
  assert.equal(postNumbers([{ type: 'impressions', value: 40 }]).reach, 40);
  assert.equal(postNumbers([{ type: 'reactions', value: 2 }, { type: 'reposts', value: 1 }]).reach, null);
  assert.equal(postNumbers([{ type: 'reactions', value: 2 }, { type: 'reposts', value: 1 }]).likes, 3);
});

test('a quiet week says nothing moved, with no colour', () => {
  const { report } = buildChannelsReport({ posts: steadyPosts(), people: steadyPeople(), reddit: {}, now: NOW });
  assert.equal(report.week, '2026-12-14');
  assert.equal(report.verdict, 'Nothing moved outside its normal range this week.');
  assert.equal(report.standouts.length, 0);
  const html = buildHtml(report);
  assert.ok(!html.includes('#047857') && !html.includes('#b91c1c'), 'no green or red in a quiet week');
});

test('a post far above its own network normal is a standout; one in line is not', () => {
  const { report } = buildChannelsReport({ posts: steadyPosts({ tiktokThisWeek: 1600 }), people: steadyPeople(), now: NOW });
  assert.equal(report.standouts.length, 1);
  assert.equal(report.standouts[0].service, 'tiktok');
  assert.ok(report.standouts[0].times > 9);
  assert.match(report.verdict, /broke out on TikTok/);
  assert.doesNotMatch(report.verdict, /\dx a typical/, 'numbers live in the breakout section, not the headline too');
  // 2x normal is ordinary swing for a small account, not a standout.
  const two = buildChannelsReport({ posts: steadyPosts({ tiktokThisWeek: 320 }), people: steadyPeople(), now: NOW }).report;
  assert.equal(two.standouts.length, 0);
});

test('small counts get no verdict and no percentage (people sent to the site)', () => {
  const { report } = buildChannelsReport({ posts: steadyPosts(), people: steadyPeople(), now: NOW });
  assert.equal(report.tiles.people.verdict, 'too-few');
  assert.equal(report.tiles.people.pct, null);
});

test('drops in reach are held back until 4 weeks were measured the same way', () => {
  const posts = steadyPosts({ xReach: 2000 }).map((p) => (p.service === 'twitter' && p.sentAt > '2026-12-14' ? { ...p, metrics: [{ type: 'impressions', value: 50 }] } : p));
  const fresh = buildChannelsReport({ posts, people: steadyPeople(), now: NOW }).report;
  const x = fresh.networks.find((n) => n.network === 'twitter');
  assert.equal(x.reachJudge.verdict, 'normal');
  assert.equal(x.reachJudge.downHeld, true);
  // With real snapshots for every earlier week the drop is shown.
  const first = buildChannelsReport({ posts, people: steadyPeople(), now: NOW });
  const hist = { weeks: Object.fromEntries(first.report.prior.map((w) => [w, { networks: buildChannelsReport({ posts, people: steadyPeople(), now: Date.parse(`${w}T12:00:00Z`) + 8 * DAY }).history.weeks[w].networks }])) };
  const later = buildChannelsReport({ posts, people: steadyPeople(), history: hist, now: NOW }).report;
  assert.equal(later.realWeeks, 8);
  assert.equal(later.networks.find((n) => n.network === 'twitter').reachJudge.verdict, 'down');
});

test('history keeps this week as a snapshot and drops weeks older than 12', () => {
  const old = { weeks: { '2026-01-05': { networks: {} } } };
  const { history, report } = buildChannelsReport({ posts: steadyPosts(), people: steadyPeople(), history: old, now: NOW });
  assert.ok(history.weeks[report.week] && !history.weeks[report.week].backfilled);
  assert.ok(!history.weeks['2026-01-05']);
  const kept = buildChannelsReport({ posts: steadyPosts(), people: steadyPeople(), history: { weeks: { '2026-09-28': { networks: {} } } }, now: NOW }).history;
  assert.ok(kept.weeks['2026-09-28'], '11 weeks back is kept');
});

test('the email names what Buffer cannot report, and slow calls only in the first email of a month', () => {
  const { report } = buildChannelsReport({ posts: steadyPosts(), people: steadyPeople(), now: NOW });
  const html = buildHtml({ ...report, monthly: false, decisions: [{ kind: 'network', text: 'CUT-THIS' }] });
  assert.match(html, /follower counts/);
  assert.ok(!html.includes('CUT-THIS'));
  assert.ok(buildHtml({ ...report, monthly: true, decisions: [{ kind: 'network', text: 'CUT-THIS' }] }).includes('CUT-THIS'));
});

test('a re-run keeps the on-time snapshot and knows the week was emailed', () => {
  const { markEmailed } = require('./social-channels-report.js');
  const first = buildChannelsReport({ posts: steadyPosts(), people: steadyPeople(), now: NOW });
  const stamped = markEmailed(first.history, first.report.week, new Date(NOW).toISOString());
  // Same week, a day later, posts have grown: the stored numbers must not change.
  const grown = steadyPosts().map((p) => ({ ...p, metrics: p.metrics.map((m) => ({ ...m, value: m.value * 3 })) }));
  const again = buildChannelsReport({ posts: grown, people: steadyPeople(), history: stamped, now: NOW + DAY });
  assert.equal(again.history.alreadyEmailed, true);
  assert.deepEqual(again.history.weeks[first.report.week].networks, first.history.weeks[first.report.week].networks);
});

test('a week first measured late is stored as backfilled, not as a fair snapshot', () => {
  const late = buildChannelsReport({ posts: steadyPosts(), people: steadyPeople(), now: Date.parse('2026-12-24T14:00:00Z') });
  assert.equal(late.history.weeks['2026-12-14'].backfilled, true);
});

test('a network that started three weeks ago is judged only on its own weeks', () => {
  const posts = steadyPosts();
  for (let w = 0; w < 4; w++) {
    const sentAt = new Date(Date.parse('2026-11-24T17:00:00Z') + w * 7 * DAY).toISOString();
    posts.push({ id: `th${w}`, service: 'threads', sentAt, lane: 'score', title: 'T', metrics: [{ type: 'views', value: 400 }] });
  }
  const { report } = buildChannelsReport({ posts, people: steadyPeople(), now: NOW });
  const t = report.networks.find((n) => n.network === 'threads');
  assert.equal(t.normal.postsPerWeek, 1); // 3 earlier weeks with one post each, not 3 posts over 8 weeks
  assert.equal(t.reachJudge.verdict, 'too-few'); // under 4 weeks of its own history
});

test('a late week that was emailed is not emailed again on the next run', () => {
  const { markEmailed } = require('./social-channels-report.js');
  const lateNow = Date.parse('2026-12-24T14:00:00Z');
  const first = buildChannelsReport({ posts: steadyPosts(), people: steadyPeople(), now: lateNow });
  const stamped = markEmailed(first.history, '2026-12-14', new Date(lateNow).toISOString());
  const again = buildChannelsReport({ posts: steadyPosts(), people: steadyPeople(), history: stamped, now: lateNow + DAY });
  assert.equal(again.history.alreadyEmailed, true);
});

test('the total of people sent to the site uses the deduplicated count when given', () => {
  const people = steadyPeople();
  const peopleTotal = Object.fromEntries(Object.keys(people).map((w) => [w, 4])); // the X and Bluesky reader overlap
  const { report } = buildChannelsReport({ posts: steadyPosts(), people, peopleTotal, now: NOW });
  assert.equal(report.tiles.people.value, 4);
});

test('breakout pattern: same post on two networks, and a post type checked against chance', async () => {
  const { describeStandouts, fisherGreater } = await import('./social-channels-report.js').then((m) => m.default || m);
  const prior = ['2026-11-02', '2026-11-09'];
  const mk = (service, lane, reach, week = '2026-11-02') => ({ service, lane, reach, week });
  // Videos broke out 2 of 10 times, other posts 2 of 40: leans, but could be chance.
  const past = [
    ...Array.from({ length: 8 }, () => mk('tiktok', 'video', 100)), mk('tiktok', 'video', 900), mk('tiktok', 'video', 900),
    ...Array.from({ length: 38 }, () => mk('tiktok', 'score', 100)), mk('tiktok', 'score', 900), mk('tiktok', 'score', 900),
  ];
  const standouts = [{ service: 'tiktok', lane: 'video', title: 'Spring Awakening (video)' }, { service: 'youtube', lane: 'video', title: 'Spring Awakening (video)' }];
  const leaning = describeStandouts(standouts, past, prior);
  assert.match(leaning, /Same video on TikTok and YouTube/);
  assert.match(leaning, /2 of 10 videos broke out, against 2 of 40 other posts/);
  assert.match(leaning, /not proven yet/);
  // Videos 6 of 10 against 1 of 40: well past chance, so it says do more.
  const strong = [
    ...Array.from({ length: 4 }, () => mk('tiktok', 'video', 100)), ...Array.from({ length: 6 }, () => mk('tiktok', 'video', 900)),
    ...Array.from({ length: 39 }, () => mk('tiktok', 'score', 100)), mk('tiktok', 'score', 900),
  ];
  assert.match(describeStandouts(standouts, strong, prior), /more than chance, so post more videos/);
  assert.ok(fisherGreater(6, 10, 1, 40) < 0.05);
  assert.equal(describeStandouts([], past, prior), null);
});

test('email: plain verdict words with the usual figure, no ranges, one line per table cell', () => {
  const report = JSON.parse(JSON.stringify({
    week: '2026-12-14', verdict: 'Nothing moved outside its normal range this week.', posted: 10, postedNormal: 10, realWeeks: 1, minRealWeeks: 4, monthly: false,
    tiles: { reach: { value: 2756, verdict: 'normal', mean: 2321, low: 0, high: 4679 }, likes: { value: 81, verdict: 'up', mean: 39, low: 10, high: 70 }, people: { value: 25, verdict: 'normal', mean: 41, low: 0, high: 90 }, reddit: { value: 211, verdict: 'normal', mean: 147, low: 60, high: 230 } },
    networks: [{ network: 'twitter', name: 'X', posts: 5, reach: 900, likes: 0, people: 20, reachJudge: { verdict: 'normal', mean: 1000.4 }, peopleJudge: { verdict: 'too-few', mean: 12 }, normal: { postsPerWeek: 5, peoplePerWeek: 0.1 } }],
    standouts: [], standoutPattern: null, decisions: [], series: { people: [] },
  }));
  const html = buildHtml(report);
  assert.match(html, /Normal week \(usual 2,321\)/);
  assert.match(html, /Above normal \(usual 39\)/);
  assert.doesNotMatch(html, /4,679|normal swing up to|anything from/);
  const cells = html.match(/<td[^>]*>[\s\S]*?<\/td>/g) || [];
  assert.ok(cells.length >= 5);
  for (const c of cells) assert.doesNotMatch(c, /<div|<br/, `cell holds one line: ${c}`);
  assert.doesNotMatch(html, /0\.1/);
});

test('Reddit query matches exactly the domains the traffic email calls Reddit', () => {
  const { REDDIT_DOMAIN_RE } = require('./social-channels-report.js');
  const { sourceName } = require('./traffic-report-human.js');
  const re = new RegExp(REDDIT_DOMAIN_RE.replace(/\\\\/g, '\\'));
  for (const d of ['www.reddit.com', 'old.reddit.com', 'reddit.com', 'com.reddit.frontpage', 'new.reddit.com', 'google.com', 'notreddit.com', '$direct', 'out.reddit.com']) {
    assert.equal(re.test(d.toLowerCase()), sourceName(d) === 'Reddit', d);
  }
});

test('breakout text: one network twice is not "travelled", and a non-video says post', async () => {
  const { describeStandouts } = require('./social-channels-report.js');
  const one = describeStandouts([{ service: 'twitter', lane: 'score', title: 'X' }, { service: 'twitter', lane: 'score', title: 'X' }], [], []);
  assert.ok(!one || !/travelled|X and X/.test(one));
  const two = describeStandouts([{ service: 'twitter', lane: 'score', title: 'X' }, { service: 'threads', lane: 'score', title: 'X' }], [], []);
  assert.match(two, /Same post on X and Threads/);
});

test('on-time cutoff counts from 00:00 UTC Monday, the end of a UTC week', () => {
  const end = Date.parse('2026-12-21T00:00:00Z');
  const at = (h) => buildChannelsReport({ posts: steadyPosts(), people: steadyPeople(), now: end + h * 3600e3 }).history.weeks['2026-12-14'];
  assert.ok(!at(41).backfilled, '41h after the week ended is on time');
  assert.ok(at(43).backfilled, '43h after is late');
});
