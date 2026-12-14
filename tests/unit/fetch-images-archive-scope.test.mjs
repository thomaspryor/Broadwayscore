// BRO-9320: the image workflow's archive step must stay scoped to show_id.
// Unscoped, a one-show force_redownload dispatch re-archived every show (~1h)
// and, under always(), kept running after a cancel, blocking the next run.
import test from 'node:test';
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

function archiveStep() {
  const doc = yaml.load(fs.readFileSync(WF, 'utf8'));
  for (const job of Object.values(doc.jobs)) {
    const step = (job.steps || []).find((s) => s.name === 'Archive images locally');
    if (step) return step;
  }
  throw new Error('Archive images locally step not found');
}

// Run the step's script with `node` stubbed to print one argument per line.
function archiveArgs(env) {
  const step = archiveStep();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-scope-'));
  fs.writeFileSync(path.join(dir, 'node'), '#!/bin/bash\nshift\nfor a in "$@"; do echo "ARG:$a"; done\n', { mode: 0o755 });
  const out = execFileSync('bash', ['-eo', 'pipefail', '-c', step.run], {
    env: { PATH: `${dir}:${process.env.PATH}`, INPUT_SHOW_ID: '', INPUT_BAD_IMAGES: 'false', INPUT_FORCE_REDOWNLOAD: 'false', ...env },
    encoding: 'utf8',
  });
  return out.split('\n').filter((l) => l.startsWith('ARG:')).map((l) => l.slice(4));
}

test('a show_id dispatch archives only that show, even with force', () => {
  assert.deepEqual(archiveArgs({ INPUT_SHOW_ID: 'x-2026', INPUT_FORCE_REDOWNLOAD: 'true' }), ['--force', '--show=x-2026']);
});

test('a list with spaces stays one argument', () => {
  assert.deepEqual(archiveArgs({ INPUT_SHOW_ID: 'a-2026, b-2026' }), ['--show=a-2026, b-2026']);
});

test('scheduled runs (no inputs) archive everything without force', () => {
  assert.deepEqual(archiveArgs({}), []);
});

test('the inputs reach the script through env, not inline expressions', () => {
  const step = archiveStep();
  assert.doesNotMatch(step.run, /\$\{\{/);
  assert.match(String(step.env?.INPUT_SHOW_ID), /inputs\.show_id/);
});

test('the archive step does not run after a cancel', () => {
  assert.doesNotMatch(String(archiveStep().if), /always\(\)/);
});
