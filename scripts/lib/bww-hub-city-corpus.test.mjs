// LIVE-DATA-LANE: scans every review file in data/review-texts for BroadwayWorld hub segments; a new hub
// arriving in the corpus is exactly what it exists to catch, so it runs in check-corpus-drift.yml.
// BRO-8643: /new-hampshire/ had no HUB_REGIONS row, so a Seacoast Rep (Portsmouth, NH) review got "unknown"
// and scored on two San Diego-area pages. Every hub in the corpus must have a verdict.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { HUB_REGIONS, TOPICAL_HUBS } = require('./bww-hub-city.js');

test('every BWW hub in the review corpus has a HUB_REGIONS row or is topical', (t) => {
  const fs = require('fs');
  const path = require('path');
  const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '..', 'data', 'review-texts');
  if (!fs.existsSync(root)) { t.skip('review-texts not present (worktree / CI without private data)'); return; }
  const hubs = new Set();
  for (const d of fs.readdirSync(root)) {
    let files; try { files = fs.readdirSync(path.join(root, d)); } catch { continue; }
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      let txt; try { txt = fs.readFileSync(path.join(root, d, f), 'utf8'); } catch { continue; }
      for (const m of txt.matchAll(/broadwayworld\.com\/([a-z0-9-]+)\/article\//gi)) hubs.add(m[1].toLowerCase());
    }
  }
  const missing = [...hubs].filter((h) => !HUB_REGIONS[h] && !TOPICAL_HUBS.has(h)).sort();
  assert.deepEqual(missing, [], `BWW hubs with no region row (add to HUB_REGIONS or TOPICAL_HUBS): ${missing.join(', ')}`);
});
