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

// BRO-9440: country-code outlet domains on US regional shows.
const h = require('./bww-hub-city.js');
const fsC = require('fs');
test('corpus: the six confirmed wrong productions (BRO-9440 dry run) trip the country-domain guard', () => {
  const R = (() => { try { return JSON.parse(fsC.readFileSync(new URL('../../data/reviews.json', import.meta.url), 'utf8')); } catch { return null; } })();
  const S = (() => { try { return JSON.parse(fsC.readFileSync(new URL('../../data/shows.json', import.meta.url), 'utf8')); } catch { return null; } })();
  if (!R || !S) return; // data repo absent (fresh CI checkout)
  const byId = new Map((S.shows || S).map((s) => [s.id, s]));
  const KNOWN = new Set(['the-cottage-regional-2026', 'a-wonderful-life-regional-2026', 'alice-in-wonderland-regional-2026', 'julius-caesar-regional-2026', 'dear-evan-hansen-la-regional-2026', 'the-complete-works-of-jane-austen-abridged-regional-2026']);
  // Each confirmed wrong production still trips the guard (new hits are expected and are not a test failure).
  const hit = new Set((R.reviews || R).filter((r) => h.urlCountryTld(r.url) && h.hubCityMatchesShow(r.url, byId.get(r.showId)).verdict === 'mismatch').map((r) => r.showId));
  for (const id of KNOWN) if (byId.has(id) && (R.reviews || R).some((r) => r.showId === id && h.urlCountryTld(r.url))) assert.ok(hit.has(id), `${id} no longer flagged`);
});
