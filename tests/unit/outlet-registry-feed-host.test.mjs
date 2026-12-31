// LIVE-DATA-LANE: reads data/outlet-registry.json (read by the test), a registry the bots edit. Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-8107).
// BRO-7401: the first pass missed Everything Theatre on 3 Off-West End openings because the registry
// said domain "everythingtheatre.co.uk" (no such host) while the real site is everything-theatre.co.uk.
// Every `site:<domain>` SERP query, domain->outlet lookup and domain-based coverage check used the dead
// host, so SERP returned 0 results and the outlet was only ever found by a later aggregator-gap audit.
// Class guard: an outlet's registry domain (or a domainAlias) must match the host of every feed, API or
// census source we poll for it. Pure data check, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
const registry = JSON.parse(fs.readFileSync(new URL('../../data/outlet-registry.json', import.meta.url), 'utf8'));
const OUTLETS = registry.outlets || registry;
const poller = require('../../scripts/outlet-listing-poller.js');
const { LANE_FEEDS } = require('../../scripts/lib/opening-night-lane/lane-sources.js');
const census = require('../../scripts/lib/outlet-census-sources.js');

// Hosted-platform API gateways: the host says nothing about the outlet's own domain.
const PLATFORM_HOSTS = new Set(['public-api.wordpress.com']);
// Outlets whose feed lives on a hosting domain while the site answers on its own domain (checked, not drift).
const FEED_HOST_EXEMPT = { 'broadway-and-me': 'Blogger sitemap (broadwayandme.blogspot.com): all 94 corpus URLs are on the blogspot host while the registry primary domain is broadwayandme.com (BRO-7816; swapping them trips the hosted-blog-platform tier test)', 'bobs-theater-blog': 'Blogger feed (gotham-playgoer.blogspot.com) behind the bobstheaterblog.com custom domain' };
// Outlets that publish on more than one host, each polled (checked, not drift). Only the hosts named here pass, and only
// while the registry lists them in domainAliases; the primary domain stays the SERP target.
const SECONDARY_FEED_HOSTS = {
  'theater-scene': ['theaterscene.com', 'theaterscene.org'], // BRO-7435: .net, .com and .org all carry reviews
  culturesauce: ['culturesauce.com'], // BRO-9595: reviews and the live wp-json are on .com (414 of 416 corpus rows); .net 301s and its API answers 429
};
// A Google News feed (BRO-8126) is a search: the host that must match is the one in its site: term.
const host = (u) => { try { const x = new URL(u); return (x.hostname === 'news.google.com' ? (/\bsite:([^/\s]+)/.exec(x.searchParams.get('q') || '') || [])[1] || x.hostname : x.hostname).replace(/^www\./, ''); } catch { return null; } };

function sourceUrls() {
  const out = [];
  for (const [id, c] of Object.entries(poller.OUTLET_STRATEGY_CONFIG)) for (const u of poller.configFeedUrls(c)) out.push([id, u, 'poller']);
  for (const [id, c] of Object.entries(poller.WP_API_CONFIG)) if (c.apiBase) out.push([id, c.apiBase, 'poller-wp']);
  for (const f of LANE_FEEDS) out.push([f.outletId, f.url, 'lane']);
  for (const [id, c] of Object.entries({ ...census.SOURCES, ...census.LONDON_SOURCES })) {
    const u = c.url || c.apiBase;
    if (typeof u === 'string') out.push([id, u, 'census']);
  }
  return out;
}

test('every polled feed/API/census host matches the primary registry domain', () => {
  const bad = [];
  for (const [id, url, kind] of sourceUrls()) {
    const o = OUTLETS[id];
    const h = host(url);
    if (!o || !o.domain || !h || PLATFORM_HOSTS.has(h) || FEED_HOST_EXEMPT[id]) continue;
    // Primary domain only: site:<domain> SERP queries and domain lookups use it, not the aliases.
    const d = o.domain.replace(/^www\./, '');
    if ((SECONDARY_FEED_HOSTS[id] || []).includes(h) && (o.domainAliases || []).includes(h)) continue;
    if (!(h === d || h.endsWith(`.${d}`))) bad.push(`${id} (${kind}): feed host ${h}, registry primary domain ${d}`);
  }
  assert.deepEqual(bad, [], 'registry domain disagrees with the host we actually poll; site: SERP queries target the wrong host');
});

test('BRO-7401: Everything Theatre registry domain is the live host everything-theatre.co.uk', () => {
  const o = OUTLETS['everything-theatre'];
  assert.equal(o.domain, 'everything-theatre.co.uk');
  assert.ok((o.domainAliases || []).includes('everythingtheatre.co.uk'), 'old spelling stays an alias for URL resolution');
});

test('BRO-10427: a feed whose links all moved to an unregistered address is reported', () => {
  const { movedFeedHost, movedFeeds } = require('../../scripts/lib/outlet-feed-health-lists.js');
  const onWix = (u) => /theverdictnyc\.wixsite\.com/.test(u);
  const items = [{ url: 'https://www.theverdictnyc.com/post/review-wanted' }, { url: 'https://www.theverdictnyc.com/post/review-galileo' }];
  assert.equal(movedFeedHost(items, onWix), 'theverdictnyc.com');
  assert.equal(movedFeedHost(items, () => true), null);
  assert.equal(movedFeedHost([...items, { url: 'https://theverdictnyc.wixsite.com/theverdict/post/x' }], onWix), null, 'one good link means the feed still works');
  assert.equal(movedFeedHost([], onWix), null);
  assert.deepEqual(movedFeeds({ a: { movedHost: 'new.com' }, b: { movedHost: null }, c: {} }), [{ outletId: 'a', host: 'new.com' }]);
  const { validateUrlDomain } = require('../../scripts/lib/url-discovery.js');
  assert.equal(validateUrlDomain('https://www.theverdictnyc.com/post/review-wanted', 'theverdictnyc').valid, true);
});
