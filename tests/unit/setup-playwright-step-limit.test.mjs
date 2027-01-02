// BRO-10452: a step timeout on a setup-playwright caller shorter than the action's own
// retry budget kills attempt 2 and refuses an unrelated landing (land run 53079253023).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const yaml = createRequire(import.meta.url)('js-yaml');
const DIR = new URL('../../.github/workflows/', import.meta.url);
// 2 x (220s + 15s kill grace) + 30s dpkg recovery + 60s launch probe (.github/actions/setup-playwright).
const CEILING_SEC = 560;

test('no step limit on a setup-playwright step is shorter than its retry budget', () => {
  const limited = [];
  for (const file of fs.readdirSync(DIR).filter(f => /\.ya?ml$/.test(f))) {
    const doc = yaml.load(fs.readFileSync(new URL(file, DIR), 'utf8'));
    for (const [jobId, job] of Object.entries(doc?.jobs || {})) {
      for (const step of job.steps || []) {
        if (step.uses !== './.github/actions/setup-playwright' || step['timeout-minutes'] === undefined) continue;
        limited.push({ where: `${file} ${jobId}`, sec: step['timeout-minutes'] * 60 });
      }
    }
  }
  assert.ok(limited.length > 0, 'expected land.yml ugc-local to set a step limit');
  assert.deepEqual(limited.filter(l => !(l.sec >= CEILING_SEC)), []);
});
