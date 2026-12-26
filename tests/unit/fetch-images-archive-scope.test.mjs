// BRO-9320: the image workflow's archive step must stay scoped to show_id.
// Unscoped, a one-show force_redownload dispatch re-archived every show (~1h)
// and, under always(), kept running after a cancel, blocking the next run.
// Fetch and archive must scope to the same normalized list.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const yaml = require('js-yaml');
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const WF = path.join(ROOT, '.github/workflows/fetch-all-image-formats.yml');

function findStep(pred, label) {
  const doc = yaml.load(fs.readFileSync(WF, 'utf8'));
  for (const job of Object.values(doc.jobs)) {
    const step = (job.steps || []).find(pred);
    if (step) return step;
  }
  throw new Error(`${label} step not found`);
}
const archiveStep = () => findStep((s) => s.name === 'Archive images locally', 'archive');
const fetchStep = () => findStep((s) => /fetch-show-images-auto\.js/.test(s.run || ''), 'fetch');
const showListLine = (run) => (run.match(/^\s*SHOW_LIST=.*$/m) || [''])[0].trim();

// Run the step's script with `node` stubbed to print one argument per line.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-scope-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
fs.writeFileSync(path.join(dir, 'node'), '#!/bin/bash\nshift\nfor a in "$@"; do echo "ARG:$a"; done\n', { mode: 0o755 });
function archiveArgs(env) {
  const step = archiveStep();
  const out = execFileSync('bash', ['-eo', 'pipefail', '-c', step.run], {
    env: { PATH: `${dir}:${process.env.PATH}`, INPUT_SHOW_ID: '', INPUT_BAD_IMAGES: 'false', INPUT_FORCE_REDOWNLOAD: 'false', ...env },
    encoding: 'utf8',
  });
  return out.split('\n').filter((l) => l.startsWith('ARG:')).map((l) => l.slice(4));
}

test('a show_id dispatch archives only that show, even with force', () => {
  assert.deepEqual(archiveArgs({ INPUT_SHOW_ID: 'x-2026', INPUT_FORCE_REDOWNLOAD: 'true' }), ['--force', '--show=x-2026']);
});

test('a list with spaces or quotes is normalized to one argument', () => {
  assert.deepEqual(archiveArgs({ INPUT_SHOW_ID: ' a-2026, "b-2026" ,' }), ['--show=a-2026,b-2026']);
});

test('a blank or comma-only show_id archives everything instead of failing', () => {
  assert.deepEqual(archiveArgs({ INPUT_SHOW_ID: ' ' }), []);
  assert.deepEqual(archiveArgs({ INPUT_SHOW_ID: ' , ,' }), []);
});

test('the fetch step scopes with the same normalized list', () => {
  const a = showListLine(archiveStep().run);
  assert.ok(a, 'archive step has no SHOW_LIST line');
  assert.equal(showListLine(fetchStep().run), a);
  assert.match(fetchStep().run, /ARGS="--show=\$\{SHOW_LIST\}"/);
});

test('scheduled runs (no inputs) archive everything without force', () => {
  assert.deepEqual(archiveArgs({}), []);
});

test('the inputs reach the script through env, not inline expressions', () => {
  const step = archiveStep();
  assert.doesNotMatch(step.run, /\$\{\{/);
  assert.match(String(step.env?.INPUT_SHOW_ID), /inputs\.show_id/);
});

// The commit/push steps run under always(); if the archive step skipped on a
// cancel they would publish raw CDN URLs. Scoping keeps a cancelled run short.
test('the archive step still runs after a cancel, like the commit steps', () => {
  assert.match(String(archiveStep().if), /always\(\)/);
});
