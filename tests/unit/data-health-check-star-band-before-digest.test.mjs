/**
 * BRO-8793: the "Published score star-band audit" step wrote data/audit/star-band-drift.json AFTER
 * "Run health check" had already read it, so the digest row "published scores outside the critic's
 * rating" always showed the previous day's counts (2026-12-05: CI audit reported 0 of 53333 at
 * 10:43Z, snapshot taken 10:40Z still listed the row). The audit must run first and stay advisory.
 * Reads the real workflow text.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const text = fs.readFileSync(path.join(REPO, '.github', 'workflows', 'data-health-check.yml'), 'utf8');
const lines = text.split('\n');

const stepLine = (name) => lines.findIndex((l) => new RegExp(`^ {6}- name:\\s*${name}\\s*$`).test(l));
const stepBody = (start) => {
  let end = start + 1;
  while (end < lines.length && !/^ {6}- (name|uses):/.test(lines[end]) && !/^\S/.test(lines[end])) end++;
  return lines.slice(start, end).join('\n');
};

test('star-band audit runs before the health check that reads its counts', () => {
  const audit = stepLine('Published score star-band audit');
  const health = stepLine('Run health check');
  assert.ok(audit > 0, 'audit step exists');
  assert.ok(health > 0, 'health check step exists');
  assert.ok(audit < health, `audit (line ${audit + 1}) must precede "Run health check" (line ${health + 1})`);
  assert.equal(
    (text.match(/audit-star-band-drift\.js/g) || []).length,
    1,
    'audit must not be run twice (the digest reads one file)'
  );
});

test('star-band audit stays advisory and writes the file health-check.js reads', () => {
  const body = stepBody(stepLine('Published score star-band audit'));
  assert.match(body, /continue-on-error:\s*true/);
  assert.match(body, /if:\s*always\(\)/);
  assert.match(body, /--counts=data\/audit\/star-band-drift\.json/);
});

test('digest commit step stages star-band-drift.json (never left dirty across its push)', () => {
  const body = stepBody(stepLine('Commit digest \\+ coverage snapshots \\(apiFallbackSafe\\)'));
  assert.match(body, /git add data\/audit\/star-band-drift\.json/);
});
