#!/usr/bin/env node
'use strict';
/**
 * BRO-8810: classify the two free URL_FIND archive indexes from THIS machine, with one second-IP
 * (ScrapingBee) confirmation each only when the local try fails in a way that needs one.
 *   node scripts/probe-url-find-routes.js
 * BRO-8823: Common Crawl lookups fall back to the data.commoncrawl.org index files (BRO-8822), so a
 * refused index.commoncrawl.org is only "down" when that file route fails too.
 * Prints one line per route: <route> <class> (<label>) local=<what happened>
 */
const FC = require('./lib/url-find-failure-class');
const AC = require('./lib/archive-cdx');
const ROUTES = [
  ['COMMON_CRAWL', 'https://index.commoncrawl.org/CC-MAIN-2024-10-index?url=nytimes.com/2024/02/*&output=json&limit=1'],
  ['WAYBACK_CDX', 'https://web.archive.org/cdx/search/cdx?url=nytimes.com/2024/02/*&matchType=prefix&limit=1&output=txt'],
];
async function probeRoute(name, url, { fetchImpl = fetch, ccFiles, probe } = {}) {
  let local = 'ok'; let err = null;
  try {
    const r = await fetchImpl(url, { headers: { 'User-Agent': 'Mozilla/5.0 BroadwayScorecard/1.0' }, signal: AbortSignal.timeout(45000) });
    const body = await r.text().catch(() => '');
    if (AC.isArchiveIndexUrl(url) && AC.classifyArchiveResponse(r.status, body)) err = AC.authRequiredError(url);
    else if (!r.ok) { err = new Error(`HTTP ${r.status}`); err.status = r.status; err.body = body.slice(0, 300); }
    local = `HTTP ${r.status}`;
  } catch (e) { err = e; local = `${e.message}${e.cause && e.cause.code ? ` (${e.cause.code})` : ''}`; }
  if (err && name === 'COMMON_CRAWL' && ccFiles) {
    try {
      await ccFiles(url, 90000);
      return { name, cls: 'ok', probed: false, local: `${local}; data.commoncrawl.org file route ok` };
    } catch (e) { err = e; local = `${local}; file route ${e.message}`; }
  }
  const res = err ? await FC.classifyFailure(err, { probe, url }) : { cls: 'ok', probed: false };
  return { name, cls: res.cls, probed: !!res.probed, local };
}

function formatLine(r) {
  return `${r.name.padEnd(13)} ${r.cls} (${FC.labelFor(r.cls)}${r.probed ? ', second IP tried' : ''}) local=${r.local}`;
}

module.exports = { ROUTES, probeRoute, formatLine };

if (require.main === module) {
  require('./lib/cli-help').exitOnHelp(module);
  require('./lib/load-env').loadEnv(require('path').join(__dirname, '..'));
  (async () => {
    const probe = FC.makeProxyProbe({ fetchViaProxy: require('./lib/scraper').fetchWithScrapingBee });
    const { ccViaFiles } = require('./lib/gap-url-find');
    for (const [name, url] of ROUTES) console.log(formatLine(await probeRoute(name, url, { probe, ccFiles: ccViaFiles })));
  })();
}
