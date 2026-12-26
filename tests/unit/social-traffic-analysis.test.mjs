import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { buildSocialReport } = require('../../scripts/lib/social-report.js');

const now = Date.parse('2026-12-10T12:00:00Z');
const posts = [
  { id: 'older', service: 'twitter', sentAt: '2026-12-05T12:00:00Z', text: '/show/alpha', metrics: [{ type: 'impressions', value: 1000 }, { type: 'reactions', value: 4 }, { type: 'shares', value: 2 }] },
  { id: 'newer', service: 'twitter', sentAt: '2026-12-07T12:00:00Z', text: '/show/alpha', metrics: [{ type: 'views', value: 10 }, { type: 'impressions', value: 99 }, { type: 'comments', value: 1 }] },
  { id: 'bio', service: 'instagram', sentAt: '2026-12-06T12:00:00Z', text: 'link in bio', metrics: [{ type: 'views', value: 50 }, { type: 'saves', value: 3 }] },
];
const ledger = { posts: [{ slug: 'alpha', title: 'Alpha', channels: { instagram: { postId: 'bio' } } }] };

test('aggregates Buffer metrics and ranks posts by attributed traffic before views', () => {
  const report = buildSocialReport({ bufferPosts: posts, ledger, now, utmRows: [
    { source: 'twitter', path: '/show/alpha', day: '2026-12-06', campaign: 'autopost', views: 1 },
    { source: 'twitter', path: '/show/alpha', day: '2026-12-08', campaign: 'autopost', views: 4 },
    { source: 'twitter', path: '/show/alpha', day: '2026-12-04', campaign: 'autopost', views: 7 },
  ], bioRows: [
    { source: 'instagram', path: '/show/alpha', day: '2026-12-08', views: 2 },
    { source: 'none', path: '/show/alpha', day: '2026-12-08', views: 3 },
  ] });
  const byId = Object.fromEntries(report.weekly.posts.map((p) => [p.id, p]));
  assert.deepEqual([byId.older.views, byId.older.interactions, byId.older.visits], [1000, 6, 1]);
  assert.deepEqual([byId.newer.views, byId.newer.interactions, byId.newer.visits], [10, 1, 4]);
  assert.deepEqual([byId.bio.views, byId.bio.interactions, byId.bio.visits], [50, 3, 2]);
  assert.equal(report.weekly.unmatchedVisits, 10);
  assert.equal(report.weekly.best.id, 'newer');
  assert.match(report.weekly.shows[0].line, /1060 views.*7 site visits/);
});

test('campaign attribution keeps compare and score posts separate', () => {
  const compare = { id: 'compare', service: 'twitter', sentAt: '2026-12-08T12:00:00Z', text: '/show/alpha\n/show/beta', metrics: [] };
  const report = buildSocialReport({ bufferPosts: [...posts, compare], ledger: { posts: [
    ...ledger.posts, { type: 'brief', slug: 'alpha', title: 'Compare', channels: { twitter: { postId: 'compare' } } },
  ] }, now, utmRows: [
    { source: 'twitter', path: '/show/alpha', day: '2026-12-09', campaign: 'autopost', views: 3 },
    { source: 'twitter', path: '/show/beta', day: '2026-12-09', campaign: 'brief', views: 5 },
    { source: 'facebook', path: '/show/alpha', day: '2026-12-09', campaign: 'brief', views: 2 },
  ] });
  const byId = Object.fromEntries(report.weekly.posts.map((p) => [p.id, p]));
  assert.equal(byId.newer.visits, 3);
  assert.equal(byId.compare.visits, 5);
  assert.equal(report.weekly.unmatchedVisits, 2);
});
