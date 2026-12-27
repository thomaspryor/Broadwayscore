// BRO-8932: workflows that run SERP-heavy scripts must carry /tmp/bd-serp-cache across runs.
// Ledger evidence (scripts/lib/scraper-spend-audit.js): the majority of collect-review-texts.js and
// audit-show-review-gap.js SD searches were same show+query repeats inside the 24h TTL from a cold cache.
// Checked per job: restore before the script, prune then save after it, same key family, no opening-night use.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (n) => fs.readFileSync(new URL(`../../.github/workflows/${n}.yml`, import.meta.url), 'utf8');

function jobsOf(y) {
  const m = y.split('\njobs:\n')[1];
  const parts = m.split(/\n  (?=[A-Za-z0-9_-]+:\n)/);
  return parts.map((p) => ({ name: p.split(':')[0].trim(), body: p }));
}

const CASES = [
  { file: 'collect-review-texts', script: 'collect-review-texts.js', jobs: { 'collect-reviews-single': 'collect-single-', 'collect-reviews-parallel': 'collect-parallel-${{ matrix.outlet_tier }}-' }, openingNightGuard: true },
  { file: 'audit-aggregator-gap', script: 'audit-show-review-gap.js', jobs: { audit: 'audit-gap-' }, openingNightGuard: false },
];

for (const c of CASES) {
  const jobs = jobsOf(read(c.file));
  for (const [job, family] of Object.entries(c.jobs)) {
    test(`${c.file}/${job}: restore -> ${c.script} -> prune -> save, one key family`, () => {
      const j = jobs.find((x) => x.name === job);
      assert.ok(j, `job ${job} exists`);
      const b = j.body;
      const iRestore = b.indexOf('actions/cache/restore@');
      const iRun = b.indexOf(`node scripts/${c.script}`);
      const iPrune = b.indexOf('find /tmp/bd-serp-cache -type f -mmin +1440 -delete');
      const iSave = b.indexOf('actions/cache/save@');
      assert.ok(iRestore > 0 && iRun > iRestore, 'restore comes before the script');
      assert.ok(iPrune > iRun && iSave > iPrune, 'prune after the script, save after prune');
      const key = `serp-cache-${family}\${{ github.run_id }}-\${{ github.run_attempt }}`;
      assert.equal(b.split(`key: ${key}`).length - 1, 2, 'restore and save use the same run-id key');
      assert.ok(b.includes(`restore-keys: |\n            serp-cache-${family}\n`), 'restore-keys prefix matches the key family');
      if (job === 'audit') assert.equal(b.split("vars.AGGREGATOR_GAP_AUDIT_DISABLED != 'true'").length - 1 >= 4, true, 'audit kill switch also gates the cache steps');
      assert.equal(b.split('path: /tmp/bd-serp-cache').length - 1, 2, 'both steps use the SERP cache path only');
      assert.match(b.slice(iSave - 200, iSave), /if: always\(\)/, 'save runs even when the script fails');
      assert.equal((b.match(/hygiene-cache-runid-ok/g) || []).length >= 2, true);
      if (c.openingNightGuard) assert.equal(b.split('!inputs.opening_night').length - 1, 3, 'restore, prune and save skip opening-night chain runs');
    });
  }
}

test('opening-night-reviews stays uncached on purpose (opening night needs fresh results)', () => {
  assert.equal(/bd-serp-cache/.test(read('opening-night-reviews')), false);
});
