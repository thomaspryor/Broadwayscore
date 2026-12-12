// LIVE-DATA-LANE: reads the CI fetch ledger data/audit/scraper-spend-ledger.jsonl, which bots append to; runs in check-corpus-drift.yml, not test.yml's blocking batch.
// BRO-9001 (c): every workflow the committed CI fetch ledger shows fetching an
// outlet with a saved login in the last 30 days must wire COOKIES_BUNDLE_*,
// unless its file says `# cookie-bundles-ok: <reason>`. The static half (the
// MUST_WIRE list) is cookie-bundle-wiring.test.mjs. Advisory: prints a
// ::warning:: naming what to add to MUST_WIRE; COOKIE_WIRING_STRICT=1 fails.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { ROOT, bundlesWired, cookieHost, loadWorkflows, maxBundle } = require('./cookie-bundle-wiring.js');
const workflows = loadWorkflows();
const LEDGER = path.join(ROOT, 'data', 'audit', 'scraper-spend-ledger.jsonl');
const N_MAX = maxBundle(workflows);

test('ledger: workflows that fetched a login outlet in the last 30 days (advisory)', () => {
  if (!fs.existsSync(LEDGER)) return; // ledger not checked out in this job
  const byName = new Map(workflows.map((w) => [w.name, w]));
  const since = Date.now() - 30 * 864e5;
  const hits = new Map();
  for (const line of fs.readFileSync(LEDGER, 'utf8').split('\n')) {
    if (!line) continue;
    let r; try { r = JSON.parse(line); } catch { continue; }
    if (!r.workflow || !(Date.parse(r.ts) >= since)) continue;
    const d = cookieHost(r.host);
    if (!d) continue;
    if (!hits.has(r.workflow)) hits.set(r.workflow, new Set());
    hits.get(r.workflow).add(d);
  }
  const gaps = [];
  for (const [name, domains] of hits) {
    const wf = byName.get(name);
    if (!wf) continue; // renamed or deleted workflow
    if (/#\s*cookie-bundles-ok:\s*\S/.test(wf.raw)) continue;
    if (!bundlesWired(wf.raw).size) gaps.push(`${wf.file} ("${name}") fetched ${[...domains].join(', ')} with no COOKIES_BUNDLE_* wired`);
  }
  if (gaps.length && process.env.COOKIE_WIRING_STRICT !== '1') {
    console.warn(`::warning::cookie-bundle-wiring: ${gaps.length} workflow(s) fetched login outlets without the saved logins:\n${gaps.join('\n')}`);
    return;
  }
  assert.deepEqual(gaps, [], `Copy the COOKIES_BUNDLE_1..${N_MAX} env lines from gather-reviews.yml into the fetching step, or add "# cookie-bundles-ok: <reason>":\n${gaps.join('\n')}`);
});

