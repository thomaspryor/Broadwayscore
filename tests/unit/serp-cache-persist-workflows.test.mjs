// BRO-8932: workflows that run SERP-heavy scripts must carry /tmp/bd-serp-cache across runs.
// Ledger evidence (scripts/lib/scraper-spend-audit.js): 89% of collect-review-texts.js and 58% of
// audit-show-review-gap.js SD searches were same show+query repeats inside the 24h TTL from a cold cache.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const wf = (n) => fs.readFileSync(new URL(`../../.github/workflows/${n}.yml`, import.meta.url), 'utf8');
const count = (s, re) => (s.match(re) || []).length;

const CASES = [
  { file: 'collect-review-texts', script: 'collect-review-texts.js', jobs: 2 },
  { file: 'audit-aggregator-gap', script: 'audit-show-review-gap.js', jobs: 1 },
];

for (const c of CASES) {
  test(`${c.file}: restores and saves the SERP cache around ${c.script}`, () => {
    const y = wf(c.file);
    assert.equal(count(y, /node scripts\/[\w.-]*/g) >= c.jobs, true);
    assert.equal(count(y, /actions\/cache\/restore@[0-9a-f]{40}[\s\S]{0,200}?path: \/tmp\/bd-serp-cache/g), c.jobs, 'restore step per job');
    assert.equal(count(y, /if: always\(\)\n(?:\s*#.*\n)*\s*uses: actions\/cache\/save@[0-9a-f]{40}[\s\S]{0,200}?path: \/tmp\/bd-serp-cache/g), c.jobs, 'save step per job runs even when the script fails');
    assert.equal(count(y, /find \/tmp\/bd-serp-cache -type f -mmin \+1440 -delete/g), c.jobs, 'expired files pruned before save');
    assert.equal(count(y, /hygiene-cache-runid-ok/g) >= c.jobs * 2, true, 'run-id keys carry the hygiene exemption');
  });
}

test('parallel collect shards and the single job use separate cache chains', () => {
  const y = wf('collect-review-texts');
  assert.match(y, /key: serp-cache-collect-single-\$\{\{ github\.run_id \}\}/);
  assert.match(y, /key: serp-cache-collect-parallel-\$\{\{ matrix\.outlet_tier \}\}-\$\{\{ github\.run_id \}\}/);
});

test('opening-night-reviews stays uncached on purpose (opening night needs fresh results)', () => {
  assert.equal(/bd-serp-cache/.test(wf('opening-night-reviews')), false);
});
