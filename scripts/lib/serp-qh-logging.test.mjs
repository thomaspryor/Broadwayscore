// BRO-8932: every SERP ledger call site in url-discovery.js must carry the query hash,
// and discover-opening-night-reviews must attribute spend to its show.
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { serpQueryHash } = require('./provider-telemetry');
assert.strictEqual(serpQueryHash('Kevin  review', null, 0, false), serpQueryHash('kevin review', '', 0, false));
assert.notStrictEqual(serpQueryHash('kevin review', null, 0, false), serpQueryHash('kevin review', null, 1, false));
assert.notStrictEqual(serpQueryHash('kevin review', null, 0, false), serpQueryHash('kevin review', null, 0, true));
const src = fs.readFileSync(path.join(__dirname, 'url-discovery.js'), 'utf8');
// Every billed text-search ledger line (fn serp / serp-api / serp-unlocker on a serp.* host, not the images
// host and not zero-credit cap markers) must carry the query hash.
const lines = src.split('\n').filter(l => /record(?:Sd|Sb|Bd)Call\(\{/.test(l) && /host: ['`]serp\.(scrapingdog|scrapingbee|brightdata)/.test(l) && /fn: 'serp(-api|-unlocker)?'/.test(l));
assert(lines.length >= 14, 'expected SERP call sites, found ' + lines.length);
const missing = lines.filter(l => !/qh: serpQueryHash\(/.test(l));
assert.strictEqual(missing.length, 0, 'SERP ledger call sites without qh: ' + missing.map(l => l.trim().slice(0, 90)).join(' | '));
// Scope check: identifiers used inside qh: must be declared in the enclosing function (the BD fns have no dateRange).
const fnStarts = [...src.matchAll(/^(?:async )?function (\w+)\(([^)]*)\)/gm)].map(m => ({ i: m.index, name: m.groupIndex, params: m[2] }));
for (const m of src.matchAll(/qh: serpQueryHash\(([^\n]*?)\), (?:host|fn)/g)) {
  const ids = (m[1].match(/\b(dateRange|page|query)\b/g) || []);
  const owner = fnStarts.filter(f => f.i < m.index).pop();
  for (const id of new Set(ids)) {
    const declared = new RegExp('\\b' + id + '\\b').test(owner.params) || new RegExp('(?:let|const|var) ' + id + '\\b').test(src.slice(owner.i, m.index));
    assert(declared, id + ' used in qh but not declared in the enclosing function near offset ' + m.index);
  }
}
const disc = fs.readFileSync(path.join(__dirname, '..', 'discover-opening-night-reviews.js'), 'utf8');
assert(/withSpendShow\(TARGET_SHOW, main\)/.test(disc), 'discover must run under withSpendShow');
console.log('serp qh logging: ok (' + lines.length + ' call sites)');
