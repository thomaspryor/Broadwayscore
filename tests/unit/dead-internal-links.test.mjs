// BRO-9498: links on our own pages led to pages that do not exist (three hidden Giant runs linked from critic pages, the
// Royal Opera House, directors with no Broadway credit), while the 404 watch only counted guessed addresses.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { analyze, deadLinkCandidates, linkedPaths, pageLinksTo, sitePagePath, isToolUa } = require('../../scripts/lib/four-oh-four-watch.js');
const { confirmDeadLinks, withKnownDeadLinks } = require('../../scripts/check-404-watch.js');

const HUMAN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/152.0.0.0 Safari/537.36';
const SITE = 'https://broadwayscorecard.com';
let n = 0;
const row = (path, referer = '', ua = HUMAN) => ({ requestId: `r${n++}`, statusCode: 404, route: '/show/[slug]', requestPath: path, requestReferer: referer, clientUserAgent: ua, timestamp: '2026-12-28T13:20:34.783Z' });
const flood = (r) => r.alerts.some((a) => a.kind === 'route-flood');

test('a 404 reached from another page of ours is a suspect; self, home noise and outside referers are not', () => {
  const c = deadLinkCandidates([
    row('/show/giant-west-end-2025', `${SITE}/critics/nick-curtis`), row('/show/giant-west-end-2025', `${SITE}/critics/nick-curtis?x=1`),
    row('/show/a', `${SITE}/show/a`), row('/show/b', 'https://www.google.com/'), row('/show/c'), row('/critics/d', `${SITE}/sitemap/3.xml`),
  ]);
  assert.deepEqual(c, [{ path: '/show/giant-west-end-2025', page: '/critics/nick-curtis', hits: 2 }]);
  assert.equal(sitePagePath('https://evilbroadwayscorecard.com/x'), null);
});

test('only a link the page really shows, to an address that still 404s, is a dead link', async () => {
  const site = {
    '/critics/nick-curtis': [200, '<a href="/show/giant-west-end-2025">x</a><a href="/show/back">y</a>'],
    '/critics/other': [200, '<a href="/show/fine">x</a>'], '/critics/down': [500, ''],
    '/show/back': [200, ''], '/show/giant-west-end-2025': [404, ''],
  };
  const fetchImpl = async (u) => { const [status, html] = site[u.replace(SITE, '')]; return { status, text: async () => html }; };
  const c = [['/show/giant-west-end-2025', '/critics/nick-curtis'], ['/show/back', '/critics/nick-curtis'], ['/show/gone', '/critics/other'], ['/show/z', '/critics/down']].map(([path, page]) => ({ path, page, hits: 1 }));
  const r = await confirmDeadLinks(c, { fetchImpl });
  assert.deepEqual(r.found.map((d) => d.path), ['/show/giant-west-end-2025']);
  assert.equal(r.unread, 1);
  assert.equal((await confirmDeadLinks(c, { fetchImpl, max: 1 })).unread, 3, 'pages and addresses past the cap are not judged');
});

test('our own checks and home-page claims the home page does not back up do not make a flood', () => {
  const tools = Array.from({ length: 80 }, (_, i) => row(`/show/t-${i}`, '', i % 2 ? 'curl/8.5.0' : 'node'));
  assert.equal(flood(analyze(tools)), false);
  const home = Array.from({ length: 80 }, (_, i) => ({ ...row(`/show/h-${i}`, `${SITE}/`), timestamp: `2026-12-28T${String(i % 24).padStart(2, '0')}:00:00Z` }));
  assert.equal(flood(analyze(home)), true, 'unreadable home page: keep counting');
  assert.equal(flood(analyze(home, { homeLinks: new Set(['/show/other']) })), false);
  assert.equal(flood(analyze(home, { homeLinks: linkedPaths(home.map((r) => `<a href="${r.requestPath}">`).join('')) })), true, 'real links on the home page still alert');
});

test('a path anyone else also asked for stays counted', () => {
  const rows = Array.from({ length: 80 }, (_, i) => row(`/show/m-${i}`, '', 'curl/8.5.0')).concat(Array.from({ length: 80 }, (_, i) => row(`/show/m-${i}`)));
  assert.equal(flood(analyze(rows)), true);
  assert.equal(isToolUa(HUMAN), false);
  assert.equal(isToolUa('BroadwayScorecard/1.0 (data ingestion)'), true);
  assert.equal(isToolUa('BroadwayScorecard/93 CFNetwork/1568 Darwin/24.0.0'), false, 'the iPhone app');
});

test('a scanner sending hundreds of made-up addresses does not use up the checks', async () => {
  const c = Array.from({ length: 300 }, (_, i) => ({ path: `/show/a-${i}`, page: '/', hits: 1 })).concat([{ path: '/show/z', page: '/critics/k', hits: 1 }]);
  let reads = 0;
  const fetchImpl = async (u) => { reads += 1; const p = u.replace(SITE, ''); return p === '/show/z' ? { status: 404, text: async () => '' } : { status: 200, text: async () => (p === '/critics/k' ? "<a href='/show/z/'>" : '') }; };
  assert.deepEqual(await confirmDeadLinks(c, { fetchImpl }), { found: [c[300]], checked: 301, unread: 0 });
  assert.equal(reads, 3);
});

test('a link behind "show more" counts, and a link the open alert named is checked again with no new click', () => {
  assert.equal(pageLinksTo('<script>{\\"showSlug\\":\\"giant-x\\"}</script>', '/show/giant-x'), true);
  assert.equal(pageLinksTo('<p>giant-x</p>', '/show/giant-x'), false);
  const known = { status: 'open', deadLinks: [{ path: '/show/a', page: '/critics/b' }] };
  assert.deepEqual(withKnownDeadLinks([], known), [{ path: '/show/a', page: '/critics/b', hits: 0 }]);
  assert.deepEqual(withKnownDeadLinks([{ path: '/show/a', page: '/critics/b', hits: 2 }], known).length, 1);
  assert.deepEqual(withKnownDeadLinks([], { ...known, status: 'resolved' }), []);
});

const src = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
test('critic and outlet pages list no review of a show that has no page', () => {
  assert.match(src('src/lib/data-reviews.ts'), /if \(show\._devOnly\) continue;/);
});
