// BRO-9783: the lifetime sweep digest rows must read this run's snapshots, not the previous run's.
// "Run health check" (health-check.js) reads data/audit/*-lifetime.json from disk, so the five sweeps
// and their commit (BRO-472: must precede every other push-with-retry.sh call) must sit above it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const text = fs.readFileSync(path.join(root, '.github/workflows/data-health-check.yml'), 'utf8');
const steps = [...text.matchAll(/^ {6}- name: (.+)$/gm)].map((m) => ({ name: m[1].trim(), index: m.index }));
const at = (name) => {
  const s = steps.filter((x) => x.name === name);
  assert.equal(s.length, 1, `exactly one step named "${name}" (found ${s.length})`);
  return s[0].index;
};
const bodyOf = (name) => {
  const i = steps.findIndex((x) => x.name === name);
  // comments (which precede the next step) are not behaviour: drop them
  return text.slice(steps[i].index, steps[i + 1] ? steps[i + 1].index : text.length)
    .split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
};

const SWEEPS = ['cv-wrongproduction', 'fulltext-mentions-show', 'slug-mismatch', 'roundup-url-mismatch', 'revival-unverified']
  .map((k) => `${k} lifetime sweep (shadow mode)`);
const HEALTH = 'Run health check';
const COMMIT = 'Commit lifetime sweep snapshots (apiFallbackSafe)';

test('every lifetime sweep runs before Run health check', () => {
  for (const s of SWEEPS) assert.ok(at(s) < at(HEALTH), `"${s}" must come before "${HEALTH}"`);
});

test('the sweep commit comes after the last sweep and before Run health check', () => {
  const lastSweep = Math.max(...SWEEPS.map(at));
  assert.ok(at(COMMIT) > lastSweep, 'commit must follow the last sweep');
  assert.ok(at(COMMIT) < at(HEALTH), 'commit must precede Run health check (BRO-472: first push of the job)');
});

test('no other push-with-retry step sits between the first sweep and the sweep commit', () => {
  const first = Math.min(...SWEEPS.map(at));
  for (const st of steps) {
    if (st.index <= first || st.index >= at(COMMIT)) continue;
    assert.ok(!/push-with-retry\.sh/.test(bodyOf(st.name)), `"${st.name}" pushes before the sweep commit`);
  }
});

test('the sweep commit stages only the five sweep files; files written later ride the bulk commit', () => {
  const body = bodyOf(COMMIT);
  for (const f of ['cv-wrongproduction', 'fulltext-mentions-show', 'slug-mismatch', 'roundup-url-mismatch', 'revival-unverified']) {
    assert.ok(body.includes(`data/audit/${f}-lifetime.json`), `${f} snapshot staged`);
  }
  const bulk = 'Commit health check audit snapshots (apiFallbackSafe)';
  for (const f of ['wrong-article-adjudicated.json']) {
    assert.ok(!body.includes(f), `${f} is written after the sweep commit, so it must not be staged there`);
    assert.ok(bodyOf(bulk).includes(f), `${f} staged by "${bulk}"`);
  }
  assert.ok(at(bulk) > at('wrong-article LLM adjudication (Opus, capped)'), 'bulk commit follows the adjudication step');
});

test('the sweep commit precedes every step that leaves uncommitted audit files, and cannot block the health check', () => {
  // A push-with-retry.sh API fallback runs `git reset --hard`, wiping dirty files (BRO-472, BRO-4521).
  // Affiliate monitor is the first step after Install dependencies that writes a file the digest commit stages later.
  assert.ok(at(COMMIT) < at('Affiliate health monitor'), 'commit must come before the first uncommitted-writer step');
  assert.ok(text.indexOf('- name: Install dependencies') < at(SWEEPS[0]), 'sweeps need installed dependencies');
  assert.match(bodyOf(COMMIT), /continue-on-error: true/, 'a failed snapshot push must not skip Run health check');
  for (const s of SWEEPS) {
    assert.match(bodyOf(s), /if: always\(\)/, `${s} keeps if: always()`);
    assert.match(bodyOf(s), /continue-on-error: true/, `${s} keeps continue-on-error`);
  }
});

// BRO-9811: four more writers ran after the health check that reads them, so a cross-outlet drift fixed on Dec 28
// was reported again on Dec 30 from the previous day's snapshot.
const DIGEST = 'Commit digest + coverage snapshots (apiFallbackSafe)';
const SNAPSHOT_WRITERS = {
  'Cross-outlet attribution drift check (shadow mode)': 'cross-outlet-attribution-drift.json',
  'Missed opening-night broadcast sweep': 'missed-broadcasts.json',
  'Stale announced shows audit (shadow mode)': 'stale-announced-shows.json',
  'Notion-schedule-coupling audit (shadow mode)': 'notion-schedule-coupling.json',
};
test('the snapshot writers run before Run health check, ride the digest commit, and cannot skip the digest', () => {
  const first = Math.min(...Object.keys(SNAPSHOT_WRITERS).map(at));
  for (const [step, file] of Object.entries(SNAPSHOT_WRITERS)) {
    assert.ok(at(step) < at(HEALTH), `"${step}" must come before "${HEALTH}"`);
    assert.match(bodyOf(step), /continue-on-error: true/, `${step}: Run health check has no if:, a failure here would skip it`);
    assert.ok(bodyOf(DIGEST).includes(`git add data/audit/${file} `), `${file} staged by the digest commit`);
  }
  for (const st of steps) {
    if (st.index <= first || st.index >= at(DIGEST)) continue;
    assert.ok(!/push-with-retry\.sh/.test(bodyOf(st.name)), `"${st.name}" pushes while the snapshots are uncommitted`);
  }
});

test('no snapshot health-check.js reads is first committed after the digest commit (it would be a day old when read)', () => {
  const LAG_OK = {
    'provider-spend-daily.jsonl': 'a 14-day median; one day of lag is noise (Spend guard audit comment)',
    'autonomous-recheck-ledger.jsonl': 'append-only history over 7 and 30 days; one day of lag is noise',
  };
  const code = fs.readFileSync(path.join(root, 'scripts/health-check.js'), 'utf8').replace(/^\s*(\/\/|\*).*$/gm, '');
  const staged = (step) => step.split('\n').filter((l) => /\bgit add\b/.test(l))
    .flatMap((l) => [...l.matchAll(/data\/audit\/([\w./-]+\.jsonl?)/g)].map((m) => m[1]));
  const bodies = steps.map((s, i) => ({ index: s.index, files: staged(text.slice(s.index, steps[i + 1] ? steps[i + 1].index : text.length).split('\n').filter((l) => !/^\s*#/.test(l)).join('\n')) }));
  const early = new Set(bodies.filter((b) => b.index <= at(DIGEST)).flatMap((b) => b.files));
  const late = new Set(bodies.filter((b) => b.index > at(DIGEST)).flatMap((b) => b.files));
  assert.ok(early.size > 10 && late.size > 5, 'the scan found the commit steps');
  const isRead = (f) => new RegExp(`['"\`/]${f.replace(/\./g, '\\.')}['"\`]`).test(code);
  assert.deepEqual([...late].filter((f) => !early.has(f) && !LAG_OK[f] && isRead(f)), [],
    'move the writer above "Run health check" and stage its file in the digest commit');
});
