// LIVE-DATA-LANE: reads data/city-hubs.json (every registry finder.key must exist in FINDERS). Runs in check-corpus-drift.yml, not test.yml blocking batch.
// BRO-9052 class guard: every finder needs defaultCity (emit/city-season used to fall back to "San Diego" for any city),
// and the daily workflow must only enroll launched hubs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const { FINDERS } = require('./city-finder-config.js');

test('every finder config names its defaultCity and state', () => {
  for (const [key, f] of Object.entries(FINDERS)) {
    assert.ok(f.defaultCity, `${key}: defaultCity missing`);
    assert.match(f.state, /^[A-Z]{2}$/, `${key}: state`);
  }
});

test('every registry finder key has a FINDERS entry', () => {
  const hubs = JSON.parse(fs.readFileSync(path.join(root, 'data/city-hubs.json'), 'utf8')).hubs;
  for (const [slug, h] of Object.entries(hubs)) if (h.finder) assert.ok(FINDERS[h.finder.key], `${slug}: no FINDERS['${h.finder.key}']`);
});

test('city-finder-daily.yml enrolls only launched hubs', () => {
  const wf = fs.readFileSync(path.join(root, '.github/workflows/city-finder-daily.yml'), 'utf8');
  assert.match(wf, /x\.finder&&x\.finder\.key&&x\.launched===true/);
});

test('the workflow city filter, executed, enrolls launched finder hubs only', async () => {
  const { execFileSync } = await import('node:child_process');
  const m = fs.readFileSync(path.join(root, '.github/workflows/city-finder-daily.yml'), 'utf8').match(/node -e "([^"]*launched===true[^"]*)"/s);
  assert.ok(m, 'workflow node -e filter not found');
  const out = execFileSync('node', ['-e', m[1]], { cwd: root, encoding: 'utf8' }).trim();
  assert.ok(!/san-francisco|sf-bay-area/.test(out) || JSON.parse(fs.readFileSync(path.join(root, 'data/city-hubs.json'), 'utf8')).hubs['san-francisco-ca'].launched === true, `staged hub enrolled: ${out}`);
});
