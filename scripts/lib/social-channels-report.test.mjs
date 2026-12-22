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

test('weekKey is the ET Monday, also late Sunday night ET', () => {
  assert.equal(weekKey(Date.parse('2026-12-21T04:30:00Z')), '2026-12-14'); // Sun 11:30 PM ET
  assert.equal(weekKey(Date.parse('2026-12-21T05:30:00Z')), '2026-12-21'); // Mon 12:30 AM ET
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
  assert.match(report.verdict, /One post broke out: TikTok/);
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
