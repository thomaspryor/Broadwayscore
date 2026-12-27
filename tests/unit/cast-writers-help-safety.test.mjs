/**
 * --help must never run a data/cast writer (BRO-9791: `backfill-cast-web.js
 * --help` started a live backfill and stamped 18 cast files). Sibling of
 * commercial-writers-help-safety.test.mjs.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const SCRIPTS = path.join(process.cwd(), 'scripts');
const NAMES_CAST_DIR = /['"]data['"],\s*['"]cast['"]|data\/cast\/\$\{/;
const WRITES = /writeFileSync|unlinkSync|writeJson|atomicWrite/;
const CHECKS_HELP = /exitOnHelp|hasHelpFlag/;

const writers = fs.readdirSync(SCRIPTS).filter((f) => f.endsWith('.js')).filter((f) => {
  const s = fs.readFileSync(path.join(SCRIPTS, f), 'utf8');
  return NAMES_CAST_DIR.test(s) && WRITES.test(s);
});

test('every data/cast writer checks --help before running', () => {
  assert.ok(writers.includes('backfill-cast-web.js'));
  const missing = writers.filter((f) => !CHECKS_HELP.test(fs.readFileSync(path.join(SCRIPTS, f), 'utf8')));
  assert.deepEqual(missing, [], `add require('./lib/cli-help').exitOnHelp(module); as the first statement of: ${missing.join(', ')}`);
});

test('backfill-cast-web --help prints usage and starts no run', () => {
  const out = execFileSync('node', [path.join(SCRIPTS, 'backfill-cast-web.js'), '--help'], { encoding: 'utf8', timeout: 20_000 });
  assert.match(out, /Usage/);
  assert.doesNotMatch(out, /Total shows/);
});
