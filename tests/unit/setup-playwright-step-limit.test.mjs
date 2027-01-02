// BRO-10452: a step timeout on a setup-playwright caller shorter than the action's own
// retry budget kills attempt 2 and refuses an unrelated landing (land run 53079253023).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const yaml = createRequire(import.meta.url)('js-yaml');
const DIR = new URL('../../.github/workflows/', import.meta.url);
// Worst case read from the action itself, so a longer install timeout or a third attempt moves the bar.
const ACTION = fs.readFileSync(new URL('../../.github/actions/setup-playwright/action.yml', import.meta.url), 'utf8');
const grab = (re) => { const m = re.exec(ACTION); assert.ok(m, `setup-playwright no longer matches ${re}`); return m.slice(1); };
const [grace, attempt] = grab(/timeout -k (\d+) (\d+) "\$\{cmd\[@\]\}"/).map(Number);
const attempts = grab(/for attempt in ([\d ]+); do/)[0].trim().split(/\s+/).length;
const recovery = Number(grab(/timeout (\d+) sudo dpkg --configure/)[0]);
const probe = Number(grab(/timeout (\d+) node -e/)[0]);
const CEILING_SEC = attempts * (attempt + grace) + (attempts - 1) * recovery + probe;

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
