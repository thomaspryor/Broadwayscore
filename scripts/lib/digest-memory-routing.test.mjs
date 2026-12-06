// LIVE-DATA-LANE: requires send-morning-digest.js and digest-autofix.js, which open data/audit bot ledgers at load. Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
// BRO-8840: memory conflict copies are agent work. They never render in the
// owner's email body and leftovers become a Mac-only autofix card.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { applySync } = require('./cloud-memory-merge.js');
const { readConflictDigest } = require('./cloud-memory-conflicts.js');

const PROD_NAMES = [
  'MEMORY.cloud-conflict-2026-09-29T18-45-43-335-9.md',
  'MEMORY.cloud-conflict-2026-10-12T10-51-09-599-0.md',
  'MEMORY.cloud-conflict-2026-10-19T03-04-20-322-1.md',
  'MEMORY.cloud-conflict-2026-10-22T22-26-14-556-1.md',
];

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-resettle-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const src = path.join(root, 'memory');
  const dest = path.join(root, 'cloud-memory');
  fs.mkdirSync(path.join(src, '_conflicts', '_resolved'), { recursive: true });
  fs.mkdirSync(dest);
  return { src, dest, conflicts: path.join(src, '_conflicts'), resolved: path.join(src, '_conflicts', '_resolved'),
    args: { src, dest, manifestPath: path.join(root, 'manifest.json') }, reportPath: path.join(dest, 'sync-conflicts.json') };
}

test('memory conflicts never render in the owner part of the emailed digest', async () => {
  const { buildHtmlParts } = require('../send-morning-digest.js');
  const memoryConflicts = { bannerText: 'MEMCONF-SENTINEL 1 saved memory copy',
    items: [{ title: '_conflicts/x.cloud-conflict-a.md', detail: 'Agent task' }], moreCount: 0 };
  const parts = buildHtmlParts({ sections: { memoryConflicts }, now: new Date('2026-12-06T12:00:00Z') });
  assert.equal(typeof parts.body, 'string');
  assert.doesNotMatch(parts.body, /MEMCONF-SENTINEL/, 'owner email body must not carry memory-conflict rows');
  assert.match(parts.report || '', /MEMCONF-SENTINEL/, 'the row still reaches the attached technical report');
});

test('no technical section renders in the owner email body', () => {
  const { buildHtmlParts } = require('../send-morning-digest.js');
  const TECHNICAL = ['memoryConflicts', 'providerSpend', 'guardAudit', 'coverageVerdict', 'p1RelevanceAudit',
    'predispatchQueue', 'dispatchGuardQueue', 'doneEvidence', 'syncRefused'];
  const sections = Object.fromEntries(TECHNICAL.map(k => [k,
    { bannerText: `SENTINEL-${k}`, items: [{ title: 't', detail: 'd' }], moreCount: 0 }]));
  const parts = buildHtmlParts({ sections, now: new Date('2026-12-06T12:00:00Z') });
  for (const k of TECHNICAL) {
    assert.doesNotMatch(parts.body, new RegExp(`SENTINEL-${k}\\b`), `${k} leaked into the owner body`);
    assert.match(parts.report || '', new RegExp(`SENTINEL-${k}\\b`), `${k} missing from the technical report`);
  }
});

test('a failed settle step is published and becomes an agent fix card, not owner text', t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.conflicts, PROD_NAMES[0]), 'index copy');
  fs.rmSync(f.resolved, { recursive: true, force: true });
  fs.writeFileSync(path.join(f.conflicts, '_resolved'), 'x');
  applySync(f.args);
  const report = JSON.parse(fs.readFileSync(f.reportPath, 'utf8'));
  assert.ok(report.settleError);
  const digest = readConflictDigest(f.dest);
  assert.ok(digest && digest.settleError);
  const { localRollupIssues, ROLLUP_ROW_NAMES } = require('./digest-autofix.js');
  const rows = localRollupIssues({ health: { errors: [], warns: [] }, memoryConflicts: digest });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, ROLLUP_ROW_NAMES.memory);
  assert.match(rows[0].message, /settle step failed/);
});

test('an unmerged memo copy becomes an agent fix card naming the copy', t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.src, 'topic.md'), 'live');
  fs.writeFileSync(path.join(f.conflicts, 'topic.cloud-conflict-x.md'), 'other');
  applySync(f.args);
  const { localRollupIssues } = require('./digest-autofix.js');
  const rows = localRollupIssues({ health: { errors: [], warns: [] }, memoryConflicts: readConflictDigest(f.dest) });
  assert.equal(rows.length, 1);
  assert.match(rows[0].message, /_conflicts\/topic\.cloud-conflict-x\.md/);
  assert.equal(localRollupIssues({ health: { errors: [], warns: [] }, memoryConflicts: null }).length, 0);
  
  const { classifyHealthCheck } = require('./digest-audience.js');
  assert.equal(classifyHealthCheck(rows[0].name), 'internal');
});

test('the memory fix card is Mac-only and verified by the real report, not a row-absent check', () => {
  const { localRollupIssues, buildCardNotes } = require('./digest-autofix.js');
  const [row] = localRollupIssues({ health: { errors: [], warns: [] },
    memoryConflicts: { openPaths: ['_conflicts/topic.cloud-conflict-x.md'], settleError: null } });
  const notes = buildCardNotes(row);
  assert.match(notes, /^MAC-ONLY: /);
  assert.match(notes, /`node --test scripts\/verify-memory-conflicts-cleared\.test\.mjs` passes/);
  assert.doesNotMatch(notes, /check-health-row-absent/);
  const { hasMacOnlyLine } = require('./mac-only-marker.js');
  assert.ok(hasMacOnlyLine(notes));
});
