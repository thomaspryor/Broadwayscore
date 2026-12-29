// BRO-10182: on Dec 28 2026 one award's refusal ended the weekly awards job before its push, so ten awards that had been
// read were thrown away. This runs the workflow's own shell with a fake `node` in which one scraper fails.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const yaml = require('js-yaml');
const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');
const ROOT = path.resolve(import.meta.dirname, '../..');
const { steps } = yaml.load(fs.readFileSync(path.join(ROOT, '.github/workflows/update-precursor-awards.yml'), 'utf8')).jobs['update-precursors'];

test('one award that cannot be read does not stop the others, and is reported', (t) => {
  const dir = makeTmpDir(t, 'precursor-');
  const calls = path.join(dir, 'calls');
  const output = path.join(dir, 'output');
  fs.writeFileSync(path.join(dir, 'node'), `#!/bin/bash\necho "$*" >> "${calls}"\n[[ "$1" != *off-broadway-alliance* ]]\n`, { mode: 0o755 });
  const run = steps.find((s) => s.id === 'scrape').run;
  const r = spawnSync('bash', ['-e', '-c', run], { env: { PATH: `${dir}:/usr/bin:/bin`, CEREMONY: 'all', MIN_YEAR: '2014', FORCE_FLAG: '', GITHUB_OUTPUT: output }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const ran = fs.readFileSync(calls, 'utf8');
  assert.match(ran, /scrape-drama-desk\.js --write --min-year=2014/);
  assert.match(ran, /scrape-off-broadway-alliance\.js --write\n/, 'its own default years bound its paid searches');
  assert.match(ran, /scrape-whatsonstage\.js/, 'the awards after the failing one still ran');
  assert.match(fs.readFileSync(output, 'utf8'), /^failed=.*off-broadway-alliance/m);
});

test('the job still ends red, after the push', () => {
  const at = (find) => steps.findIndex(find);
  const fail = at((s) => String(s.if || '').includes('steps.scrape.outputs.failed'));
  assert.ok(fail > at((s) => s.name === 'Push core data to private repo'));
  assert.ok(fail < at((s) => s.name === 'Notify on failure'));
});
