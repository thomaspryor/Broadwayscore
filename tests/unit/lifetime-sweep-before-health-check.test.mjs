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
  for (const f of ['wrong-article-adjudicated.json', 'cross-outlet-attribution-drift.json']) {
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
