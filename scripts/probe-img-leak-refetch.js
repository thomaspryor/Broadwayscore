#!/usr/bin/env node
// BRO-9418: read-only probe. For each affected review (TSV: relpath, outlet, url) re-fetch + extract with the
// fixed extractor and report whether a clean body comes back. Prints no review text. Usage:
//   node scripts/probe-img-leak-refetch.js --tsv=/tmp/affected9418.tsv --root=~/broadway-review-texts [--outlet=X] [--limit=N]
'use strict';
require('./lib/cli-help').exitOnHelp(module);
const fs = require('fs'); const path = require('path'); const os = require('os');
try { require('dotenv').config(); } catch { /* env may already be loaded */ }
const arg = (k, d) => (process.argv.find((a) => a.startsWith(`--${k}=`)) || '').slice(k.length + 3) || d;
const root = arg('root', path.join(os.homedir(), 'broadway-review-texts')).replace(/^~/, os.homedir());
const outlet = arg('outlet', ''); const limit = +arg('limit', 0);
const LEAK = /srcset=|data-attachment-id|<img\b/i;
(async () => {
  const { fetchPage } = require('./lib/scraper');
  const { extractArticleTextFromUrl } = require('./lib/article-extractor');
  let rows = fs.readFileSync(arg('tsv'), 'utf8').split('\n').filter(Boolean).map((l) => l.split('\t'));
  if (outlet) rows = rows.filter((r) => r[1] === outlet);
  if (limit) rows = rows.slice(0, limit);
  for (const [rel, o, url] of rows) {
    let v;
    try {
      const old = JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8')).fullText || '';
      const r = await fetchPage(url);
      const t = r && r.content ? extractArticleTextFromUrl(r.content, url) : null;
      v = !t ? 'NO_TEXT' : LEAK.test(t) ? 'STILL_LEAKS' : t.length < 0.5 * old.replace(/<[^>]*$/, '').length && t.length < 1500 ? `SHORT(${t.length} vs ${old.length})` : `OK(${t.length} vs ${old.length})`;
    } catch (e) { v = 'ERR ' + String(e.message).slice(0, 60); }
    console.log(`${v}\t${o}\t${rel}`);
  }
})();
