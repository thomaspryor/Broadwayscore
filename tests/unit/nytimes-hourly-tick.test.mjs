// BRO-8125: NYT publishes reviews at any hour (A Kidman Carol, 2026-12-01 16:00 UTC, 13h after press night).
// The 3h window-poller tick lost the race to the hourly sweeps three-plus times, each graded a first-pass miss.
// Rule: the window poller has an hourly tick that reads only nytimes' free feed (no paid fetches).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const yaml = fs.readFileSync(path.join(ROOT, '.github/workflows/outlet-listing-poller-window.yml'), 'utf8');
const crons = [...yaml.matchAll(/^\s*-\s*cron:\s*['"]([^'"]+)['"]/gm)].map((m) => m[1]);

test('window poller has an hourly cron tick besides the 3h one', () => {
  const hourly = crons.filter((c) => /^\d+ \* \* \* \*$/.test(c));
  assert.equal(hourly.length, 1, `crons: ${crons}`);
  assert.ok(crons.includes('17 */3 * * *'));
});

test('the hourly tick runs nytimes only with zero paid fetches', () => {
  const hourly = crons.find((c) => /^\d+ \* \* \* \*$/.test(c));
  assert.ok(hourly);
  const re = new RegExp(`"\\$\\{EVENT_SCHEDULE\\}" = "${hourly.replace(/[*]/g, '\\*')}"\\s*\\]; then\\s*ARGS="([^"]+)"`);
  const m = yaml.match(re);
  assert.ok(m, 'no EVENT_SCHEDULE branch for the hourly cron');
  assert.match(m[1], /--outlets nytimes\b/);
  assert.match(m[1], /--max-paid 0\b/);
  assert.match(m[1], /--opening-window/);
  assert.ok(/EVENT_SCHEDULE:\s*\$\{\{\s*github\.event\.schedule\s*\}\}/.test(yaml));
});

test('nytimes is a free rss outlet in the poller (hourly tick costs nothing)', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts/outlet-listing-poller.js'), 'utf8');
  assert.match(src, /nytimes:\s*\{\s*strategy:\s*'rss'/);
});

test('the collect step is gated so the hourly tick only collects when it created a stub', () => {
  const m = yaml.match(/name: Collect and score in-window shows[^\n]*\n(?:\s*#[^\n]*\n)*\s*if: ([^\n]+)/);
  assert.ok(m, 'collect step not found');
  assert.match(m[1], /github\.event\.schedule != '47 \* \* \* \*'/);
  assert.match(m[1], /steps\.poll\.outputs\.new_stubs != '0'/);
});
