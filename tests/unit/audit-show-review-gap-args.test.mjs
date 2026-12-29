import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const { gapAuditArgError, SWITCHES, VALUED } = require('../../scripts/lib/audit-gap-args.js');

test('BRO-10159: the space form of --show is refused, not treated as "audit everything"', () => {
  assert.match(gapAuditArgError(['--show', 'a-wonderful-life-regional-2026']), /--show=VALUE/);
  assert.match(gapAuditArgError(['--show=']), /--show=VALUE/);
  assert.match(gapAuditArgError(['--show==x']), /--show=VALUE/);
  assert.match(gapAuditArgError(['a-wonderful-life-regional-2026']), /unrecognised/);
  assert.match(gapAuditArgError(['--dryrun']), /unrecognised/);
});

test('every form the workflow and runners pass is accepted', () => {
  assert.equal(gapAuditArgError(['--show=a,b', '--checkpoint', '--ingest-missing', '--time-budget-min=20', '--include-closed', '--dispatch-gather', '--fail-on-gap']), null);
  assert.equal(gapAuditArgError(['--window=14', '--census-window=60', '--ingest-cap=3', '--freshness-hours=6', '--dry-run', '--verbose']), null);
});

test('the allow-list covers every flag the audit reads', () => {
  const src = readFileSync(new URL('../../scripts/audit-show-review-gap.js', import.meta.url), 'utf8');
  const switches = [...src.matchAll(/\bargs\.includes\('(--[a-z-]+)'\)/g)].map((m) => m[1]);
  const valued = [...src.matchAll(/\bargs\.find\(a => a\.startsWith\('(--[a-z-]+)='\)/g)].map((m) => m[1]);
  assert.ok(switches.length && valued.length);
  for (const f of switches) assert.ok(SWITCHES.includes(f), f);
  for (const f of valued) assert.ok(VALUED.includes(f), f);
});

test('the CLI exits 2 on the space form before auditing anything', () => {
  const r = spawnSync(process.execPath, ['scripts/audit-show-review-gap.js', '--show', 'x', '--dry-run'], { cwd: new URL('../..', import.meta.url), encoding: 'utf8', timeout: 60000, env: { PATH: process.env.PATH, HOME: process.env.HOME } });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /--show=VALUE/);
});
