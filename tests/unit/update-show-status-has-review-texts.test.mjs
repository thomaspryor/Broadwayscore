// BRO-10381: update-show-status.js reads data/review-texts. A job that runs it
// without checking the private repo out silently skips every review-based check.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const yaml = require('js-yaml');
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '.github', 'workflows');

test('every job that runs update-show-status.js has review texts checked out first', () => {
  let runs = 0;
  for (const file of fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f))) {
    const doc = yaml.load(fs.readFileSync(path.join(dir, file), 'utf8'));
    for (const [jobName, job] of Object.entries(doc?.jobs || {})) {
      let haveTexts = false;
      for (const step of job.steps || []) {
        // A checkout gated by `if:` can be skipped on the scheduled run, which is the original bug again.
        if (String(step.uses || '').endsWith('/checkout-review-texts') && !step.if) haveTexts = true;
        if (/rm -rf data\/review-texts(\s|$)/.test(String(step.run || ''))) haveTexts = false;
        if (/^[^#\n]*\bnode\s+scripts\/update-show-status\.js/m.test(String(step.run || ''))) {
          runs++;
          assert.ok(haveTexts, `${file} job ${jobName}: add ./.github/actions/checkout-review-texts before update-show-status.js`);
        }
      }
    }
  }
  assert.ok(runs > 0, 'no workflow runs update-show-status.js: this guard is checking nothing');
});
