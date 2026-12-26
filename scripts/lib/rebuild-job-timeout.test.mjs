// BRO-9509 class guard: a job that runs `node scripts/rebuild-all-reviews.js` needs room for the rebuild.
//
// scrape-new-aggregators.yml's `rebuild` job had timeout-minutes: 15. Checkout + review-texts + npm ci take
// ~4.5 min and the rebuild step itself grew from 5-7 min (2026-12-08..12) to 11+ min (2026-12-13..17;
// rebuild-reviews.yml's own rebuild step took 17 min on 2026-12-18), so every run from 12-13 on was cancelled
// at the job cap. Cancelled runs skip failure notification, so nobody saw it until the fire-rate row.
// Seven sibling jobs had the same 15-min cap.
//
// Floors: a job running the rebuild gets >= 30 min (setup + 17 min rebuild + push); a rebuild step with its own
// cap gets >= 20 min (the rebuild alone).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const yaml = require('js-yaml');
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WF_DIR = path.join(ROOT, '.github', 'workflows');

const MIN_JOB_TIMEOUT_MIN = 30;
const MIN_STEP_TIMEOUT_MIN = 20;
const GITHUB_DEFAULT_JOB_TIMEOUT_MIN = 360;
// An invocation, not a comment that names the script.
const REBUILD_RUN_RE = /^(?!\s*#).*\bnode\s+scripts\/rebuild-all-reviews\.js(?![\w.-])/m;

export function rebuildBudgetViolations(doc, file) {
  const out = [];
  for (const [jobId, job] of Object.entries(doc?.jobs || {})) {
    const steps = (job && job.steps) || [];
    const rebuildSteps = steps.filter((s) => typeof s?.run === 'string' && REBUILD_RUN_RE.test(s.run));
    if (!rebuildSteps.length) continue;
    const jobCap = job['timeout-minutes'] ?? GITHUB_DEFAULT_JOB_TIMEOUT_MIN;
    if (typeof jobCap === 'number' && jobCap < MIN_JOB_TIMEOUT_MIN) {
      out.push(`${file} job ${jobId}: timeout-minutes ${jobCap} < ${MIN_JOB_TIMEOUT_MIN}`);
    }
    for (const s of rebuildSteps) {
      const cap = s['timeout-minutes'];
      if (typeof cap === 'number' && cap < MIN_STEP_TIMEOUT_MIN) {
        out.push(`${file} job ${jobId} step "${s.name || s.id || '?'}": timeout-minutes ${cap} < ${MIN_STEP_TIMEOUT_MIN}`);
      }
    }
  }
  return out;
}

test('rebuildBudgetViolations flags a 15-min rebuild job and a 10-min rebuild step, ignores comments', () => {
  const doc = yaml.load(`
jobs:
  rebuild:
    timeout-minutes: 15
    steps:
      - run: node scripts/rebuild-all-reviews.js
  poll:
    timeout-minutes: 120
    steps:
      - name: readiness
        timeout-minutes: 10
        run: node scripts/rebuild-all-reviews.js
  lint:
    timeout-minutes: 5
    steps:
      - run: |
          # writes like scripts/rebuild-all-reviews.js are allowed here
          node scripts/rebuild-all-reviews.js-not-really --x
          echo node scripts/rebuild-all-reviews.jsx
  ok:
    timeout-minutes: 35
    steps:
      - run: node scripts/rebuild-all-reviews.js --force
  default-cap:
    steps:
      - run: node scripts/rebuild-all-reviews.js
`);
  const v = rebuildBudgetViolations(doc, 'x.yml');
  assert.equal(v.length, 2, v.join('\n'));
  assert.match(v[0], /job rebuild: timeout-minutes 15/);
  assert.match(v[1], /step "readiness": timeout-minutes 10/);
});

test('every workflow job running rebuild-all-reviews.js has room for the rebuild', () => {
  const files = fs.readdirSync(WF_DIR).filter((f) => /\.ya?ml$/.test(f));
  let jobsSeen = 0;
  const violations = [];
  for (const f of files) {
    const doc = yaml.load(fs.readFileSync(path.join(WF_DIR, f), 'utf8'));
    for (const job of Object.values(doc?.jobs || {})) {
      if ((job?.steps || []).some((s) => typeof s?.run === 'string' && REBUILD_RUN_RE.test(s.run))) jobsSeen++;
    }
    violations.push(...rebuildBudgetViolations(doc, f));
  }
  assert.ok(jobsSeen >= 15, `expected 15+ rebuild jobs, found ${jobsSeen}: the matcher is probably broken`);
  assert.deepEqual(violations, [], 'raise these caps (the rebuild alone takes up to ~17 min, setup ~5):\n' + violations.join('\n'));
});
