// BRO-8932: every SERP ledger call site in url-discovery.js must carry the query hash,
// and discover-opening-night-reviews must attribute spend to its show.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { serpQueryHash } = require('./lib/provider-telemetry');
assert.strictEqual(serpQueryHash('Kevin  review', null, 0, false), serpQueryHash('kevin review', '', 0, false));
assert.notStrictEqual(serpQueryHash('kevin review', null, 0, false), serpQueryHash('kevin review', null, 1, false));
assert.notStrictEqual(serpQueryHash('kevin review', null, 0, false), serpQueryHash('kevin review', null, 0, true));
const src = fs.readFileSync(path.join(__dirname, 'lib/url-discovery.js'), 'utf8');
// Every billed text-search ledger line (fn serp / serp-api / serp-unlocker on a serp.* host, not the images
// host and not zero-credit cap markers) must carry the query hash.
const lines = src.split('\n').filter(l => /record(?:Sd|Sb|Bd)Call\(\{/.test(l) && /host: 'serp\.(scrapingdog|scrapingbee|brightdata)'/.test(l) && /fn: 'serp(-api|-unlocker)?'/.test(l));
assert(lines.length >= 14, 'expected SERP call sites, found ' + lines.length);
const missing = lines.filter(l => !/qh: serpQueryHash\(/.test(l));
assert.strictEqual(missing.length, 0, 'SERP ledger call sites without qh: ' + missing.map(l => l.trim().slice(0, 90)).join(' | '));
const disc = fs.readFileSync(path.join(__dirname, 'discover-opening-night-reviews.js'), 'utf8');
assert(/withSpendShow\(TARGET_SHOW, main\)/.test(disc), 'discover must run under withSpendShow');
console.log('serp qh logging: ok (' + lines.length + ' call sites)');
