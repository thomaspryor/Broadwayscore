// BRO-9157: the land-time run-proof verdict reaches the landings ledger and is counted; land-run-proof.mjs shares
// live-run-stop.mjs's NO-LIVE-RUN line and bypass rules instead of copying them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { tallyRunProof, formatTally } from './land-run-proof-telemetry.mjs';
import * as proof from './land-run-proof.mjs';
import * as stop from './live-run-stop.mjs';

const require = createRequire(import.meta.url);
const { appendLanding, parseLandings, RUN_PROOF_VALUES } = require('./landings-ledger.js');
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');

test('tallyRunProof counts by verdict inside the window, unrecorded rows apart', () => {
  const rows = [
    { ts: '2026-12-01T00:00:00Z', sha: 'a', runProof: 'ok' },
    { ts: '2026-12-02T00:00:00Z', sha: 'b', runProof: 'missing' },
    { ts: '2026-12-03T00:00:00Z', sha: 'c', runProof: 'missing' },
    { ts: '2026-12-04T00:00:00Z', sha: 'd', runProof: 'none' },
    { ts: '2026-12-05T00:00:00Z', sha: 'e', runProof: 'unknown' },
    { ts: '2026-12-06T00:00:00Z', sha: 'f' },
    { ts: '2026-12-06T00:00:00Z', sha: 'g', runProof: 'bogus' },
    { ts: '2026-11-01T00:00:00Z', sha: 'old', runProof: 'missing' },
    { ts: 'not a date', sha: 'h', runProof: 'ok' },
  ];
  const t = tallyRunProof(rows, { sinceMs: Date.parse('2026-11-30T00:00:00Z'), untilMs: Date.parse('2026-12-10T00:00:00Z') });
  assert.deepEqual(t.byStatus, { none: 1, ok: 1, missing: 2, unknown: 1 });
  assert.equal(t.lands, 7);
  assert.equal(t.unrecorded, 2);
  assert.equal(t.judged, 3);
  assert.equal(t.missingShare, 2 / 3);
  assert.match(formatTally(t, { days: 7 })[0], /ok 1, missing 2 \(67% of 3 judged\).*unrecorded 2/);
  const empty = tallyRunProof([]);
  assert.equal(empty.missingShare, null);
  assert.match(formatTally(empty, { days: 7 })[0], /n\/a of 0 judged/);
});

test('appendLanding records runProof (only the four real verdicts) and parseLandings reads it back', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro9157-'));
  try {
    for (const v of RUN_PROOF_VALUES) appendLanding({ repoDir: dir, branch: `land/${v}`, sha: `s-${v}`, runProof: v });
    appendLanding({ repoDir: dir, branch: 'land/empty', sha: 's-empty', runProof: '' });
    appendLanding({ repoDir: dir, branch: 'land/junk', sha: 's-junk', runProof: 'yes' });
    appendLanding({ repoDir: dir, branch: 'land/old', sha: 's-old' });
    const rows = parseLandings(fs.readFileSync(path.join(dir, 'data', 'audit', 'landings.jsonl'), 'utf8'));
    assert.deepEqual(rows.map((r) => r.runProof), ['none', 'ok', 'missing', 'unknown', undefined, undefined, undefined]);
    assert.ok(!('runProof' in rows[6]));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('land.yml hands the Checks run_proof output to the landings ledger row', () => {
  const y = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'land.yml'), 'utf8');
  assert.match(y, /run_proof: \$\{\{ steps\.runproof\.outputs\.run_proof \}\}/, 'Checks job must still expose run_proof');
  assert.match(y, /LAND_RUN_PROOF="\$\{\{ needs\.checks\.outputs\.run_proof \}\}"/, 'ledger step must pass run_proof in through env');
  assert.match(y, /appendLanding\(\{[^}\n]*runProof: e\.LAND_RUN_PROOF/, 'appendLanding must receive runProof');
});

test('data-health-check.yml runs the weekly telemetry, advisory', () => {
  const y = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'data-health-check.yml'), 'utf8');
  const i = y.indexOf('node scripts/lib/land-run-proof-telemetry.mjs --days=7');
  assert.ok(i > 0, 'telemetry step missing');
  const step = y.slice(y.lastIndexOf('- name:', i), i);
  assert.match(step, /continue-on-error: true/);
});

test('land-run-proof.mjs shares the NO-LIVE-RUN line and bypass rules with live-run-stop.mjs, no copies', () => {
  const src = fs.readFileSync(path.join(HERE, 'land-run-proof.mjs'), 'utf8');
  for (const name of ['REAL_COST_REASON_RE', 'SCHEDULE_ONLY_REASON_RE']) assert.doesNotMatch(src, new RegExp(`const ${name}\\s*=`), `${name} copied`);
  assert.doesNotMatch(src, /NO-LIVE-RUN\(\?:/, 'NO-LIVE-RUN regex literal copied');
  assert.doesNotMatch(src, /bypassAccepted\s*=/, 'bypassAccepted re-implemented');
  assert.equal(proof.bypassAccepted, stop.bypassAccepted);
  for (const re of [stop.NO_LIVE_RUN_RE, stop.REAL_COST_REASON_RE, stop.SCHEDULE_ONLY_REASON_RE]) assert.ok(re instanceof RegExp && !re.global, 'exported regexes must be non-global (no lastIndex state)');
});

test('bypass behaviour unchanged: bold/underscore markers, schedule-only refused, cost reasons accepted', () => {
  const ev = (b) => proof.evidenceIn(b).bypass;
  assert.deepEqual(ev('**NO-LIVE-RUN:** scripts/x.js: sends the weekly email to subscribers'), [{ file: 'scripts/x.js', reason: 'sends the weekly email to subscribers' }]);
  assert.deepEqual(ev('__NO-LIVE-RUN__: running it spends ScrapingBee credits'), [{ file: null, reason: 'running it spends ScrapingBee credits' }]);
  assert.deepEqual(ev('NO-LIVE-RUN: scripts/x.js: it only runs on the nightly cron'), []);
  assert.deepEqual(ev('NO-LIVE-RUN: too short'), []);
  assert.equal(stop.bypassAccepted('runs at 3am on cron'), false);
  assert.equal(stop.bypassAccepted('nightly cron, but every run costs $2 in API credits'), true);
  // Two lines in one body: the shared global matcher must not leak lastIndex between calls.
  const two = 'NO-LIVE-RUN: scripts/a.js: sends email to subscribers\nNO-LIVE-RUN: scripts/b.js: spends paid API credits';
  assert.equal(ev(two).length, 2);
  assert.equal(ev(two).length, 2);
});

test('CLI prints the weekly count from a ledger file and exits 0', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro9157-cli-'));
  try {
    const now = Date.now();
    const f = path.join(dir, 'landings.jsonl');
    fs.writeFileSync(f, [
      { ts: new Date(now - 86400000).toISOString(), sha: 'a', runProof: 'missing' },
      { ts: new Date(now - 2 * 86400000).toISOString(), sha: 'b', runProof: 'ok' },
      { ts: new Date(now - 30 * 86400000).toISOString(), sha: 'c', runProof: 'missing' },
    ].map((r) => JSON.stringify(r)).join('\n') + '\n');
    const env = { ...process.env, GITHUB_STEP_SUMMARY: '' };
    const out = execFileSync('node', [path.join(HERE, 'land-run-proof-telemetry.mjs'), '--days=7', `--file=${f}`], { encoding: 'utf8', env });
    assert.match(out, /2 land\(s\); run proof ok 1, missing 1 \(50% of 2 judged\)/);
    const j = JSON.parse(execFileSync('node', [path.join(HERE, 'land-run-proof-telemetry.mjs'), '--days=7', '--json', `--file=${f}`], { encoding: 'utf8', env }));
    assert.equal(j.byStatus.missing, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
