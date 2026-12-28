// BRO-9741: the weekly social channels email. Tom's rule: a change counts only
// against the channel's own normal and only when it is bigger than normal weekly
// swing; a quiet week says so. These tests pin that behaviour.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { buildChannelsReport, weekKey, postNumbers, shareTrend } = require('./social-channels-report.js');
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
  const html = buildHtml(report);
  assert.match(html, /Threads, Facebook and X don't show one/);
  // Nothing cleared a test: the section says so instead of inventing advice.
  assert.match(html, /What to try next<\/h2><p[^>]*>Nothing cleared the bar for a change this week/);
  assert.ok(buildHtml({ ...report, nextSteps: ['CUT-THIS'] }).includes('<li style="margin:6px 0;">CUT-THIS</li>'));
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
  assert.match(html, /color:#047857;">81</); // likes above normal: coloured in the funnel strip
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

test('follower counts parse from each public profile page', () => {
  const { PARSERS, parseCount } = require('./social-followers.js');
  assert.equal(PARSERS.instagram('<meta content="1,378 Followers, 12 Following, 52 Posts - See">'), 1378);
  assert.equal(PARSERS.instagram('<meta content="1.2K Followers, 3 Following">'), 1200);
  assert.equal(PARSERS.tiktok('{"stats":{"followerCount":24,"heartCount":147}}'), 24);
  assert.equal(PARSERS.youtube('<span>2 subscribers</span>'), 2);
  assert.equal(PARSERS.youtube('<span>1 subscriber</span>'), 1);
  assert.equal(PARSERS.instagram('<title>Page Not Found</title>'), null);
  assert.equal(parseCount('3M'), 3000000);
  assert.equal(parseCount('n/a'), null);
});

test('followers: a page that did not answer carries last week, and the change counts only fresh readings', () => {
  const history = { weeks: { '2026-12-07': { networks: {}, followers: { instagram: 378, tiktok: 20, bluesky: 10 } } } };
  const posts = [...steadyPosts(), { id: 'ig1', service: 'instagram', sentAt: '2026-12-15T17:00:00Z', lane: 'score', title: 'IG', metrics: [{ type: 'views', value: 80 }] }];
  const { report, history: next } = buildChannelsReport({ posts, people: steadyPeople(), followers: { tiktok: 24, bluesky: 10 }, history, now: NOW });
  const by = Object.fromEntries(report.audience.map((a) => [a.network, a]));
  assert.equal(by.instagram.followers, 378);
  assert.equal(by.instagram.carried, true);
  assert.equal(by.instagram.change, null);
  assert.equal(by.tiktok.change, 4);
  assert.equal(report.followersTotal, 378 + 24 + 10);
  assert.equal(report.followersChange, 4);
  assert.deepEqual(report.followersMissing, []);
  assert.deepEqual(next.weeks['2026-12-14'].followers, { tiktok: 24, bluesky: 10 }); // only what was read is stored
  const html = buildHtml(report);
  assert.match(html, /\+4 this week/);
  assert.match(html, /[A-Za-z, ]+ only, \+4 this week/); // only the networks read, never "all followers"
});

test('followers: a readable network with no reading ever is named, not counted as zero', () => {
  const posts = [...steadyPosts(), { id: 'ig1', service: 'instagram', sentAt: '2026-12-15T17:00:00Z', lane: 'score', title: 'IG', metrics: [{ type: 'views', value: 80 }] }];
  const { report } = buildChannelsReport({ posts, people: steadyPeople(), followers: { tiktok: 24 }, now: NOW });
  assert.deepEqual(report.followersMissing, ['Bluesky', 'Instagram']);
  assert.match(buildHtml(report), /TikTok only; Bluesky and Instagram unreadable/);
});

test('post types: compared with other posts on the same network; a type that is all a network posts gets no figure', () => {
  const posts = steadyPosts();
  // On X, closing-soon posts reach twice the score posts.
  for (let w = 0; w < 8; w++) for (const d of [2, 4]) posts.push({ id: `c${w}${d}`, service: 'twitter', sentAt: new Date(Date.parse('2026-10-19T17:00:00Z') + w * 7 * DAY + d * DAY).toISOString(), lane: 'closing-soon', title: 'Closing', metrics: [{ type: 'impressions', value: 210 }] });
  const { report } = buildChannelsReport({ posts, people: steadyPeople(), now: NOW });
  const by = Object.fromEntries(report.types.map((t) => [t.lane, t]));
  assert.equal(by.video.index, null); // TikTok posts only videos: nothing to compare with
  assert.ok(by['closing-soon'].index > 1.9 && by['closing-soon'].index < 2.2, String(by['closing-soon'].index));
});

test('best posts: ranked against their own network, with a floor on views', () => {
  const posts = steadyPosts({ tiktokThisWeek: 900 });
  for (let w = 0; w < 8; w++) posts.push({ id: `f${w}`, service: 'facebook', sentAt: new Date(Date.parse('2026-10-20T17:00:00Z') + w * 7 * DAY).toISOString(), lane: 'score', title: 'FB', metrics: [{ type: 'impressions', value: 4 }] });
  posts.push({ id: 'fbig', service: 'facebook', sentAt: '2026-12-15T17:00:00Z', lane: 'score', title: 'Tiny FB hit', metrics: [{ type: 'impressions', value: 41 }] });
  const { report } = buildChannelsReport({ posts, people: steadyPeople(), now: NOW });
  assert.ok(!report.topPosts.some((p) => p.title === 'Tiny FB hit'));
  assert.equal(report.topPosts[0].network, 'tiktok');
  assert.equal(report.topPosts[0].breakout, true);
});

test('site actions: 8 weeks summed per source; under 20 people shows counts, not a share; failed posts named', () => {
  const funnel = {};
  for (let i = 0; i < 9; i++) {
    const w = new Date(Date.parse('2026-10-19T12:00:00Z') + i * 7 * DAY).toISOString().slice(0, 10);
    funnel[w] = { posts: { people: 2, multi: 1, back: 0, buyers: i === 8 ? 1 : 0 }, search: { people: 1000, multi: 340, back: 50, buyers: 50 } };
  }
  const failed = [{ id: 'e1', service: 'twitter', dueAt: '2026-12-16T15:00:00Z' }, { id: 'e0', service: 'twitter', dueAt: '2026-12-02T15:00:00Z' }];
  const { report } = buildChannelsReport({ posts: steadyPosts(), people: steadyPeople(), funnel, failed, now: NOW });
  const posts = report.funnel.find((f) => f.group === 'posts');
  assert.deepEqual(posts.week, { people: 2, multi: 1, back: 0, buyers: 1 });
  assert.equal(posts.eight.people, 16);
  assert.deepEqual(report.failed, [{ network: 'twitter', name: 'X' }]);
  const html = buildHtml(report);
  assert.match(html, /8 of 16/); // 16 people: a count, not 50%
  assert.match(html, />34%</); // Google: 2,720 of 8,000
  assert.match(html, /1 failed to post \(X\)/);
});

test('followers: an older reading is carried across a two-week gap, and a change is only ever one week', () => {
  const history = { weeks: { '2026-11-23': { networks: {}, followers: { instagram: 360, tiktok: 15 } }, '2026-12-07': { networks: {}, followers: { tiktok: 20 } } } };
  const posts = [...steadyPosts(), { id: 'ig1', service: 'instagram', sentAt: '2026-12-15T17:00:00Z', lane: 'score', title: 'IG', metrics: [{ type: 'views', value: 80 }] }];
  // Instagram was last read three weeks back: carried, not missing. YouTube's first reading has no change.
  const { report } = buildChannelsReport({ posts, people: steadyPeople(), followers: { tiktok: 24, youtube: 2 }, history, now: NOW });
  const by = Object.fromEntries(report.audience.map((a) => [a.network, a]));
  assert.equal(by.instagram.followers, 360);
  assert.equal(by.instagram.carried, true);
  assert.equal(by.instagram.carriedFrom, '2026-11-23');
  assert.equal(by.tiktok.change, 4);
  // A network back after a gap shows no change rather than several weeks' growth as "this week".
  const r2 = buildChannelsReport({ posts, people: steadyPeople(), followers: { instagram: 380, tiktok: 24 }, history, now: NOW }).report;
  assert.equal(Object.fromEntries(r2.audience.map((a) => [a.network, a])).instagram.change, null);
  assert.equal(r2.followersChange, 4);
  assert.match(buildHtml(r2), /\+4 this week/); // a mix of fresh and first readings still shows the change
});

test('followers: a re-run fills networks the first run missed, and a misread page is dropped', () => {
  const history = { weeks: { '2026-12-07': { networks: {}, followers: { instagram: 378, tiktok: 20 } } } };
  const first = buildChannelsReport({ posts: steadyPosts(), people: steadyPeople(), followers: { tiktok: 24 }, history, now: NOW });
  const again = buildChannelsReport({ posts: steadyPosts(), people: steadyPeople(), followers: { tiktok: 99, instagram: 380 }, history: first.history, now: NOW + 3600000 });
  assert.deepEqual(again.history.weeks['2026-12-14'].followers, { tiktok: 24, instagram: 380 }); // first reading kept, gap filled
  const bad = buildChannelsReport({ posts: steadyPosts(), people: steadyPeople(), followers: { instagram: 2, tiktok: 24 }, history, now: NOW });
  assert.deepEqual(bad.history.weeks['2026-12-14'].followers, { tiktok: 24 });
  assert.deepEqual(bad.report.followersRejected, [{ network: 'instagram', read: 2, last: 378 }]);
});

test('site actions: a failed query shows a dash, never zero ticket clicks', () => {
  const { report } = buildChannelsReport({ posts: steadyPosts(), people: steadyPeople(), funnel: null, now: NOW });
  assert.equal(report.funnel, null);
  const html = buildHtml(report);
  assert.match(html, />–<\/div><div[^>]*>Tickets</);
  assert.doesNotMatch(html, /What visitors did/);
});

test('engagement rate counts only likes on posts that reported views', () => {
  const posts = [{ id: 'a', service: 'instagram', sentAt: '2026-12-15T17:00:00Z', lane: 'score', title: 'A', metrics: [{ type: 'views', value: 100 }, { type: 'reactions', value: 5 }] },
    { id: 'b', service: 'instagram', sentAt: '2026-12-16T17:00:00Z', lane: 'score', title: 'B', metrics: [{ type: 'reactions', value: 50 }] }];
  const { report } = buildChannelsReport({ posts, now: NOW });
  assert.equal(report.tiles.rate.value, 0.05);
});

test('trends: a share moves only when the change beats chance, with enough people on both sides', () => {
  assert.equal(shareTrend(60, 100, 30, 100), 'up');
  assert.equal(shareTrend(30, 100, 60, 100), 'down');
  assert.equal(shareTrend(35, 100, 30, 100), null); // within normal variation
  assert.equal(shareTrend(9, 10, 1, 10), null); // too few people to say
});

test('site actions: people this week judged against a usual week, and a share that rose gets an arrow', () => {
  const funnel = {};
  for (let i = 0; i < 9; i++) {
    const w = new Date(Date.parse('2026-10-19T12:00:00Z') + i * 7 * DAY).toISOString().slice(0, 10);
    // Google: 2+ pages climbs from 30% to 40% in the latest 4 weeks; tickets stay flat.
    funnel[w] = { search: { people: 1000, multi: i >= 4 ? 400 : 300, back: 50, buyers: 50 } };
  }
  const { report } = buildChannelsReport({ posts: steadyPosts(), people: steadyPeople(), funnel, now: NOW });
  const g = report.funnel.find((f) => f.group === 'search');
  assert.equal(g.usual, 1000);
  assert.equal(g.trend.multi, 'up');
  assert.equal(g.trend.buyers, null);
  const html = buildHtml(report);
  assert.match(html, />\d+% ↑</);
  assert.match(html, /moved against the half before by more than chance/);
});

test('post types: a type that started beating its network gets an up arrow', () => {
  const posts = steadyPosts();
  // On X, closing-soon posts trail the score posts for 4 weeks, then beat them.
  for (let w = 0; w < 8; w++) for (const d of [1, 2, 3, 4, 5]) posts.push({ id: `c${w}${d}`, service: 'twitter', sentAt: new Date(Date.parse('2026-10-19T17:00:00Z') + w * 7 * DAY + d * DAY).toISOString(), lane: 'closing-soon', title: 'Closing', metrics: [{ type: 'impressions', value: w >= 4 ? 300 : 20 }] });
  const { report } = buildChannelsReport({ posts, people: steadyPeople(), now: NOW });
  const t = report.types.find((x) => x.lane === 'closing-soon');
  assert.equal(t.trend, 'up');
  assert.match(buildHtml(report), /x ↑</);
  assert.ok(report.nextSteps.some((x) => /^Closing soon posts have been beating their network more often lately/.test(x)));
  assert.match(buildHtml(report), /What to try next<\/h2><ul/);
});

test('engagement rate: above normal only when above every earlier week', () => {
  const posts = steadyPosts();
  const { report } = buildChannelsReport({ posts, people: steadyPeople(), now: NOW });
  assert.ok(['normal', 'up', 'down', 'too-few'].includes(report.tiles.rate.verdict));
  // A week that is only the highest of 8 is not called above normal.
  const mild = buildChannelsReport({ posts: [...posts, { id: 'mild', service: 'instagram', sentAt: '2026-12-16T17:00:00Z', lane: 'score', title: 'Mild', metrics: [{ type: 'views', value: 100 }, { type: 'reactions', value: 1 }] }], people: steadyPeople(), now: NOW }).report;
  assert.notEqual(mild.tiles.rate.verdict, 'up');
  const r2 = buildChannelsReport({ posts: [...posts, { id: 'hot', service: 'instagram', sentAt: '2026-12-16T17:00:00Z', lane: 'score', title: 'Hot', metrics: [{ type: 'views', value: 100 }, { type: 'reactions', value: 90 }] }], people: steadyPeople(), now: NOW }).report;
  assert.equal(r2.tiles.rate.verdict, 'up');
  assert.match(buildHtml(r2), /Above normal \(usual [\d.]+%\)/);
});

test('site actions: weeks the query did not cover are left out of the usual, not counted as zero', () => {
  const funnel = { '2026-12-07': { search: { people: 1000, multi: 300, back: 50, buyers: 50 } }, '2026-12-14': { search: { people: 900, multi: 300, back: 50, buyers: 50 } } };
  const { report } = buildChannelsReport({ posts: steadyPosts(), people: steadyPeople(), funnel, now: NOW });
  const g = report.funnel.find((f) => f.group === 'search');
  assert.equal(g.usual, 1000);
  assert.equal(g.weeks, 1);
});

test('engagement rate: a drop is held until 4 weeks were measured the same way', () => {
  const posts = steadyPosts().map((p) => (p.sentAt >= '2026-12-14' ? { ...p, metrics: p.metrics.map((m) => (m.type === 'reactions' ? { ...m, value: 0 } : m)) } : p));
  const { report } = buildChannelsReport({ posts, people: steadyPeople(), now: NOW });
  assert.equal(report.realWeeks, 0);
  assert.notEqual(report.tiles.rate.verdict, 'down');
});

test('a week with no posts at all says so in the subject and headline, never "a normal week"', () => {
  const { buildSubject } = require('./social-channels-email.js');
  const posts = steadyPosts().filter((p) => p.sentAt < '2026-12-14');
  const { report } = buildChannelsReport({ posts, people: steadyPeople(), now: NOW });
  assert.equal(report.posted, 0);
  assert.match(report.verdict, /^No automatic posts went out \(usual \d+\)/);
  assert.match(buildSubject(report), /no posts went out$/);
  assert.doesNotMatch(buildHtml(report), /Nothing moved|0 posts went out/);
  // An account that never posted has nothing to go silent from.
  assert.equal(buildChannelsReport({ posts: [], now: NOW }).report.silent, false);
});
