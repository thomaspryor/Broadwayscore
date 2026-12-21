import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { analyze, renderSummary, isNoise, badSlugSegment } = createRequire(import.meta.url)('./four-oh-four-watch.js');

let n = 0;
const row = (requestPath, route, id) => ({ requestPath, route, statusCode: 404, requestId: id || `r${n++}` });

test('flags literal null/undefined slug segments (live examples)', () => {
  for (const p of ['/show/null', '/critics/outlets/null', '/creative/null', '/cast/null', '/compare/null', '/theater/null', '/show/undefined', '/biz/season/null', '/show/%5Bobject%20Object%5D']) {
    assert.equal(badSlugSegment(p), true, p);
  }
  for (const p of ['/show/hamilton', '/critics/vicki-hyman', '/show/nullable-musical', '/theater/null-island-hall']) {
    assert.equal(badSlugSegment(p), false, p);
  }
});

test('drops noise but keeps real dead paths', () => {
  for (const p of ['/favicon.ico', '/apple-touch-icon.png', '/ingest/array/phc_x/config', '/data/shows/fixture-a.json', '/wp-login.php', '/x.php', '/.env']) assert.equal(isNoise(p), true, p);
  for (const p of ['/show/murder-in-the-cathedral-west-end', '/theater/foo']) assert.equal(isNoise(p), false, p);
});

test('alerts on null slugs, groups by route, dedupes by requestId, ignores non-404', () => {
  const rows = [
    row('/show/null', '/show/[slug]', 'a'), row('/show/null', '/show/[slug]', 'a'), row('/show/null', '/show/[slug]', 'b'),
    row('/critics/outlets/null', '/critics/outlets/[slug]'), row('/show/real-gone', '/show/[slug]'), row('/favicon.ico', '/favicon.ico'),
    { requestPath: '/ok', route: '/ok', statusCode: 200, requestId: 'z' },
  ];
  const r = analyze(rows);
  assert.equal(r.total, 5); assert.equal(r.noise, 1); assert.equal(r.kept, 4);
  assert.deepEqual(r.nullPaths.map((x) => [x.path, x.hits]), [['/show/null', 2], ['/critics/outlets/null', 1]]);
  assert.equal(r.alerts.length, 1); assert.equal(r.alerts[0].kind, 'null-slug');
  assert.deepEqual(r.alerts[0].routes, ['/critics/outlets/[slug]', '/show/[slug]']);
});

test('route flood: reported at 20 distinct paths, alerts only at the alert threshold', () => {
  const mk = (k) => Array.from({ length: k }, (_, i) => row(`/theater/t${i}`, '/theater/[slug]'));
  assert.equal(analyze(mk(25)).floods.length, 1);
  assert.equal(analyze(mk(25)).alerts.length, 0);
  const big = analyze(mk(70));
  assert.equal(big.alerts[0].kind, 'route-flood'); assert.equal(big.alerts[0].distinct, 70);
  assert.equal(analyze(mk(25), { routeFloodAlert: 20 }).alerts.length, 1);
});

test('sanitizes hostile paths in samples and summary', () => {
  const r = analyze([row('/show/null/`@everyone|<b>', '/show/[slug]', 'h')]);
  assert.ok(!/[`@<>|]/.test(r.nullPaths[0].path));
  assert.ok(renderSummary(r, { truncated: true }).includes('Incomplete'));
});

test('string status codes count and a low alert threshold still reports the flood', () => {
  const mk = (k) => Array.from({ length: k }, (_, i) => ({ ...row(`/theater/s${i}`, '/theater/[slug]'), statusCode: '404' }));
  const r = analyze(mk(12), { routeFloodAlert: 10 });
  assert.equal(r.total, 12); assert.equal(r.floods.length, 1); assert.equal(r.alerts.length, 1);
});

test('route summaries retain crawler and other request counts for investigating floods', () => {
  const rows = [
    { ...row('/show/hidden', '/show/[slug]'), clientUserAgent: 'Googlebot/2.1' },
    { ...row('/show/other', '/show/[slug]'), clientUserAgent: 'Mozilla/5.0' },
    row('/show/unknown', '/show/[slug]'),
  ];
  const result = analyze(rows);
  assert.equal(result.routes[0].crawlerHits, 1);
  assert.equal(result.routes[0].otherHits, 2);
  assert.match(renderSummary(result), /1 crawler, 2 other\/unknown/);
});
