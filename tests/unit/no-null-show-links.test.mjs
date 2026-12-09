// BRO-9026: /show/null 404s were 84/day, all from Meta crawlers (meta-externalagent, meta-webindexer),
// none from people; served show-page HTML contains no /show/null link. The watch must not raise a
// dead-link alert for crawler artifacts, but must still alert when a browser requests a null slug.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { analyze, isCrawlerUa, renderSummary } = require('../../scripts/lib/four-oh-four-watch.js');

const META = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36 (compatible; meta-webindexer/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler))';
const HUMAN = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36';
const row = (id, ua, path = '/show/null') => ({ requestId: id, statusCode: 404, requestPath: path, route: '/show/[slug]', clientUserAgent: ua });

test('crawler detection', () => {
  assert.equal(isCrawlerUa(META), true);
  assert.equal(isCrawlerUa('meta-externalagent/1.1'), true);
  assert.equal(isCrawlerUa(HUMAN), false);
  assert.equal(isCrawlerUa(undefined), false);
});

test('meta crawler /show/null is counted but does not alert', () => {
  const r = analyze([row('a', META), row('b', META)]);
  assert.equal(r.alerts.length, 0);
  assert.equal(r.nullPaths.length, 0);
  assert.equal(r.crawlerNullPaths[0].hits, 2);
  assert.match(renderSummary(r), /crawlers/);
});

test('a browser requesting /show/null still alerts', () => {
  const r = analyze([row('a', META), row('b', HUMAN), row('c', '')]);
  assert.equal(r.alerts.length, 1);
  assert.equal(r.alerts[0].kind, 'null-slug');
  assert.equal(r.nullPaths[0].hits, 2);
  assert.equal(r.crawlerNullPaths[0].hits, 1);
});
