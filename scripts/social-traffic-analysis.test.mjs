import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const L = require('./lib/social-traffic-analysis.js');

const url = (net, camp, path = '/show/hamilton') => `Hamilton scores 92 https://broadwayscorecard.com${path}?utm_source=${net}&utm_medium=social&utm_campaign=${camp}.`;

test('Buffer metrics are parsed: views, clicks, likes', () => {
  const m = L.parseBufferMetrics({ metrics: [{ name: 'Impressions', value: 120 }, { name: 'Link Clicks', value: 4 }, { name: 'likes', value: 9 }] });
  assert.deepEqual(m, { views: 120, clicks: 4, likes: 9, hasMetrics: true });
  assert.deepEqual(L.parseBufferMetrics({ metrics: [] }), { views: 0, clicks: 0, likes: 0, hasMetrics: false });
  assert.equal(L.parseBufferMetrics({}).hasMetrics, false);
  assert.equal(L.parseBufferMetrics({ metrics: [{ name: 'views', value: 'x' }] }).views, 0);
});

test('Buffer metrics aggregate per network and skip unsent posts', () => {
  const posts = [
    { status: 'sent', channelService: 'bluesky', metrics: [{ name: 'views', value: 100 }] },
    { status: 'sent', channelService: 'bluesky', metrics: [{ name: 'views', value: 10 }] },
    { status: 'sent', channelService: 'bluesky', metrics: [{ name: 'views', value: 40 }, { name: 'clicks', value: 3 }] },
    { status: 'scheduled', channelService: 'bluesky', metrics: [{ name: 'views', value: 9999 }] },
    { status: 'sent', channelService: 'threads', metrics: [] },
  ];
  const a = L.aggregateByNetwork(posts);
  assert.equal(a.bluesky.posts, 3);
  assert.equal(a.bluesky.views, 150);
  assert.equal(a.bluesky.clicks, 3);
  assert.equal(a.bluesky.medianViews, 40);
  assert.equal(a.bluesky.realViewPosts, 2);
  assert.equal(a.threads.withMetrics, 0);
});

test('utm links are extracted from post text', () => {
  assert.deepEqual(L.extractUtm(url('Bluesky', 'Autopost')), { host: 'broadwayscorecard.com', path: '/show/hamilton', source: 'bluesky', campaign: 'autopost' });
  assert.equal(L.extractUtm('no link here'), null);
  assert.equal(L.extractUtm('https://broadwayscorecard.com/show/x'), null);
});

test('PostHog referral and signup rows link to posts by utm source+campaign, never double counted', () => {
  const posts = [
    { text: url('bluesky', 'autopost') },
    { text: url('bluesky', 'autopost', '/show/wicked') },
    { text: url('threads', 'roundup') },
    { text: 'plain text post' },
  ];
  const ph = [{ source: 'bluesky', campaign: 'autopost', sessions: 12, signups: 2 }, { source: 'instagram', campaign: 'autopost', sessions: 50, signups: 5 }];
  const t = L.linkTraffic(posts, ph);
  assert.equal(t.bluesky.posts, 2);
  assert.equal(t.bluesky.linkedPosts, 2);
  assert.equal(t.bluesky.sessions, 12);
  assert.equal(t.bluesky.signups, 2);
  assert.equal(t.threads.sessions, 0);
  assert.equal(t.instagram, undefined);
});

test('verdicts say which networks drive real views and site traffic', () => {
  const by = {
    bluesky: { posts: 4, withMetrics: 4, views: 400, medianViews: 100, realViewPosts: 4 },
    threads: { posts: 4, withMetrics: 4, views: 8, medianViews: 2, realViewPosts: 0 },
    x: { posts: 3, withMetrics: 0, views: 0, medianViews: 0, realViewPosts: 0 },
    facebook: { posts: 2, withMetrics: 2, views: 90, medianViews: 45, realViewPosts: 2 },
  };
  const tr = { bluesky: { sessions: 30, signups: 1 }, threads: { sessions: 0, signups: 0 }, facebook: { sessions: 0, signups: 0 } };
  const v = L.verdicts(by, tr);
  assert.equal(v.bluesky.label, 'real views and site traffic');
  assert.equal(v.threads.label, 'neither real views nor site traffic');
  assert.match(v.x.label, /views unknown/);
  assert.equal(v.facebook.label, 'views but no tracked site traffic');
});

test('a post with only likes/clicks metrics counts as views unknown, not zero views', () => {
  assert.equal(L.parseBufferMetrics({ metrics: [{ name: 'likes', value: 3 }] }).hasMetrics, false);
  const a = L.aggregateByNetwork([{ status: 'sent', text: url('threads', 'autopost'), metrics: [{ name: 'likes', value: 3 }] }]);
  assert.equal(a.threads.withMetrics, 0);
});

test('utm extraction ignores trailing punctuation and non-site links', () => {
  assert.equal(L.extractUtm('see https://broadwayscorecard.com/show/x?utm_source=bluesky&utm_campaign=autopost!').campaign, 'autopost');
  assert.equal(L.extractUtm('https://example.com/a?utm_source=foo https://broadwayscorecard.com/?utm_source=threads&utm_campaign=roundup').source, 'threads');
});
