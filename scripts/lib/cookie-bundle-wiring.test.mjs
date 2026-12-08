// BRO-9001: every workflow that fetches a paywalled outlet must get the saved
// logins (COOKIES_BUNDLE_* secrets). cookie-loader.js reads the bundles by
// scanning process.env for the prefix, which the secret-gap audit
// (audit-workflow-secret-gaps.js) cannot see, so 11 workflows fetched
// nytimes/thetimes/telegraph/thestage/... pages for months without them.
//
// (a) static: a workflow that wires any bundle wires all of them (1..N, N taken
//     from gather-reviews.yml, the canonical block).
// (b) a committed list of workflows that read paywalled outlets wires them.
// (c) advisory, real data: every workflow the committed CI fetch ledger shows fetching a
//     COOKIE_DOMAIN_MAP host in the last 30 days wires the bundles, unless the
//     workflow file says `# cookie-bundles-ok: <reason>`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WF_DIR = path.join(ROOT, '.github', 'workflows');
const LEDGER = path.join(ROOT, 'data', 'audit', 'scraper-spend-ledger.jsonl');
const { COOKIE_DOMAIN_MAP } = require('./cookie-loader.js');

export function bundlesWired(raw) {
  const set = new Set();
  for (const m of raw.matchAll(/^\s*COOKIES_BUNDLE_(\d+):\s*\$\{\{\s*secrets\.COOKIES_BUNDLE_\1\s*\}\}/gm)) set.add(Number(m[1]));
  return set;
}

// Outlets with a live saved login (non-.stale jar in data/cookies on the Mac).
// COOKIE_DOMAIN_MAP also lists lapsed outlets whose jars are .stale; fetching
// those without cookies loses nothing. The Mac-only test below keeps this list
// in step with the real jars.
export const LOGIN_FILE_KEYS = [
  'backstage', 'bloomberg', 'ew', 'ft', 'independent', 'newyorker', 'northjersey',
  'nytimes', 'standard', 'talkinbroadway', 'telegraph', 'thestage', 'thetimes',
  'usatoday', 'vulture', 'wapo', 'wsj',
];
const LOGIN_DOMAINS = Object.entries(COOKIE_DOMAIN_MAP)
  .filter(([, c]) => LOGIN_FILE_KEYS.includes(c.fileKey)).map(([d]) => d);

export function cookieHost(host, domains = LOGIN_DOMAINS) {
  if (!host) return null;
  const h = String(host).toLowerCase().replace(/^www\./, '');
  return domains.find((d) => h === d || h.endsWith('.' + d)) || null;
}

function loadWorkflows() {
  return fs.readdirSync(WF_DIR).filter((f) => /\.ya?ml$/.test(f)).map((file) => {
    const raw = fs.readFileSync(path.join(WF_DIR, file), 'utf8');
    const name = (raw.match(/^name:\s*['"]?(.+?)['"]?\s*$/m) || [])[1] || file;
    return { file, raw, name };
  });
}

const workflows = loadWorkflows();
// Highest bundle number wired anywhere; gather-reviews.yml (canonical) must match.
const N_MAX = Math.max(0, ...workflows.flatMap((w) => [...bundlesWired(w.raw)]));

// Workflows known to fetch outlets with a saved login (seeded 2026-12-08 from
// the CI fetch ledger, plus the dispatch-only collectors that leave no ledger
// rows between runs). Each must wire the bundles. Add a workflow here when it
// starts reading paywalled review pages.
export const MUST_WIRE = [
  'audit-aggregator-gap', 'audit-we-closing-dates', 'backfill-meta-evidence', 'backfill-review-dates', 'check-cookie-health', 'close-coverage-gaps',
  'collect-hard-paywall', 'collect-outlet-reviews', 'collect-review-texts', 'collect-soft-paywall',
  'collect-talkinbroadway-index', 'collect-we-ob-reviews', 'commercial-pending-daily', 'enrich-reviews',
  'gather-reviews', 'opening-night-express', 'opening-night-lane-live', 'opening-night-poller',
  'opening-night-reviews', 'outlet-listing-poller', 'outlet-listing-poller-window', 'overnight-collect',
  'recollect-for-scores', 'recover-explicit-ratings', 'weekly-integrity', 'weekly-nyt-critics-picks',
];

test('canonical bundle count is sane', () => {
  assert.ok(N_MAX >= 6, `highest wired bundle is ${N_MAX}; the push writes at least 6`);
  assert.equal(Math.max(...bundlesWired(fs.readFileSync(path.join(WF_DIR, 'gather-reviews.yml'), 'utf8'))), N_MAX);
});

test('every workflow that reads paywalled outlets wires the saved logins', () => {
  const byFile = new Map(workflows.map((w) => [w.file.replace(/\.ya?ml$/, ''), w]));
  const bad = [];
  for (const name of MUST_WIRE) {
    const wf = byFile.get(name);
    if (!wf) { bad.push(`${name}.yml: listed in MUST_WIRE but not found (renamed? update the list)`); continue; }
    if (!bundlesWired(wf.raw).size) bad.push(`${name}.yml: no COOKIES_BUNDLE_* wired`);
  }
  assert.deepEqual(bad, [], bad.join('\n'));
});

test('test.yml runs this guard when any MUST_WIRE workflow changes', () => {
  // test.yml's push trigger lists workflow files by name; a workflow-only edit
  // that drops the logins must still run this test (ship-check BRO-9001).
  const raw = fs.readFileSync(path.join(WF_DIR, 'test.yml'), 'utf8');
  const paths = raw.split(/^jobs:/m)[0];
  const unlisted = MUST_WIRE.filter((n) => !paths.includes(`- '.github/workflows/${n}.yml'`));
  assert.deepEqual(unlisted, [], `add these to test.yml on.push.paths: ${unlisted.join(', ')}`);
});

test('a workflow that wires any COOKIES_BUNDLE wires all of them', () => {
  const partial = [];
  for (const { file, raw } of workflows) {
    const got = bundlesWired(raw);
    if (!got.size) continue;
    const missing = [];
    for (let i = 1; i <= N_MAX; i++) if (!got.has(i)) missing.push(i);
    if (missing.length) partial.push(`${file}: missing COOKIES_BUNDLE_${missing.join(', _')}`);
  }
  assert.deepEqual(partial, [], `Bundles are bin-packed by size, so any outlet can land in any bundle:\n${partial.join('\n')}`);
});

// Advisory (CLAUDE.md section 19, new gates land advisory): the ledger is CI-written
// data, so a red here would fail unrelated pushes. It prints what to add to
// MUST_WIRE; COOKIE_WIRING_STRICT=1 makes it fail.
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

test('login outlet list matches the live jars (Mac only)', () => {
  const dir = path.join(ROOT, 'data', 'cookies');
  if (!fs.existsSync(dir)) return; // CI and cloud have no jars
  const live = fs.readdirSync(dir)
    .filter((f) => f.endsWith('.json') && !f.startsWith('_'))
    .map((f) => f.replace(/\.json$/, ''))
    .filter((k) => Object.values(COOKIE_DOMAIN_MAP).some((c) => c.fileKey === k))
    .sort();
  assert.deepEqual(live, [...LOGIN_FILE_KEYS].sort(), 'update LOGIN_FILE_KEYS to the outlets with a live jar');
});

test('helpers: host matching and wiring parse', () => {
  assert.equal(cookieHost('www.thetimes.com'), 'thetimes.com');
  assert.equal(cookieHost('static.nytimes.com'), 'nytimes.com');
  assert.equal(cookieHost('notnytimes.com'), null);
  assert.equal(cookieHost('broadwaynews.com'), null);
  assert.equal(cookieHost('www.timeout.com'), null); // lapsed login
  assert.deepEqual([...bundlesWired('  COOKIES_BUNDLE_1: ${{ secrets.COOKIES_BUNDLE_1 }}\n  COOKIES_BUNDLE_2: ${{ secrets.COOKIES_BUNDLE_2 }}')], [1, 2]);
});
