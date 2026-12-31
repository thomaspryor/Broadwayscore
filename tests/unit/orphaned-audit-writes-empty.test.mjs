// BRO-10310: no scheduled job may write a data/audit report and throw it away.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { run, keyOf, loadBaseline } = require('../../scripts/audit-orphaned-audit-writes.js');
const { workflowStages } = require('../../scripts/lib/orphaned-audit-writes.js');
const { shouldCacheSkipReason, unexpiredRejections } = require('../../scripts/outlet-listing-poller.js');

const read = (p) => fs.readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');

test('the baseline is empty and the repo has no orphaned audit write', () => {
  assert.deepEqual([...loadBaseline()], []);
  assert.deepEqual(run().map(keyOf), []);
});

// The detector is satisfied by any one workflow and skips EXEMPT pairs, so pin each host.
const HOSTS = {
  'audit-closing-dates': ['closing-date-discrepancies.json'],
  'audit-we-closing-dates': ['we-closing-date-discrepancies.json'],
  'audit-opening-dates': ['opening-date-discrepancies.json'],
  'outlet-registry-baseline-maintenance': ['outlet-registry-gaps.json'],
  'card-verifiability-audit': ['card-enrichment-log.jsonl'],
  'opening-night-checklist': ['score-history.jsonl'],
  'outlet-listing-poller': ['outlet-poller-rejected-urls.json'],
  'outlet-listing-poller-window': ['outlet-poller-rejected-urls.json'],
  'sweep-we-aggregators': ['url-guess-hits.json'],
};

test('each writing workflow commits its own report', () => {
  for (const [wf, files] of Object.entries(HOSTS)) {
    const src = read(`.github/workflows/${wf}.yml`);
    for (const f of files) assert.ok(workflowStages(src, `data/audit/${f}`), `${wf}.yml must stage ${f}`);
  }
});

test('the sweep never writes the scoring audit queue', () => {
  assert.doesNotMatch(read('scripts/sweep-we-aggregators.js'), /['"]needs-human-review\.json['"]/);
});

test('a persisted URL rejection ages out, and a domain mismatch is never persisted', () => {
  const now = Date.parse('2026-12-30T00:00:00Z');
  const rows = [{ url: 'new', rejectedAt: '2026-12-29T00:00:00Z' }, { url: 'old', rejectedAt: '2026-12-01T00:00:00Z' }];
  assert.deepEqual(unexpiredRejections(rows, now).map((r) => r.url), ['new']);
  assert.equal(shouldCacheSkipReason('domain-mismatch: x'), false);
  assert.equal(shouldCacheSkipReason('cross-market'), true);
});

test('two overlapping pollers keep each other\'s rejected URLs, and expired rows stay gone', () => {
  const { mergeRejectedUrlCache } = require('../../scripts/lib/merge-state-files.js');
  const { activeEntriesFor } = require('../../scripts/lib/core-data-merge-registry.js');
  const e = (url, at) => ({ url, showId: 's', rejectedAt: `2026-12-${at}T00:00:00Z` });
  const { merged } = mergeRejectedUrlCache([e('ours', 20), e('theyDropped', 2)], [e('expired', 1), e('theirs', 19)], [e('expired', 1), e('theyDropped', 2)]);
  assert.deepEqual(merged.map((r) => r.url), ['theirs', 'ours']);
  assert.ok(activeEntriesFor('public-repo').some((x) => x.file === 'audit/outlet-poller-rejected-urls.json' && x.apiFallbackMerge));
  for (const wf of ['outlet-listing-poller', 'outlet-listing-poller-window']) {
    const step = read(`.github/workflows/${wf}.yml`).split('- name: ').find((s) => s.includes('git add data/audit/outlet-poller-rejected-urls.json'));
    assert.match(step, /PUSH_RECONCILE_MERGED_JSON: '1'/);
  }
});

test('the committed enrichment log holds no card text, and rearm still recognises its own draft', (t) => {
  const { logEnrichmentWrite, ENRICHMENT_LOG_PATH } = require('../../scripts/enrich-card-acceptance.js');
  const { refuseRearmWrite } = require('../../scripts/lib/card-rearm.js');
  const os = require('node:os');
  const dir = fs.mkdtempSync(`${os.tmpdir()}/enrich-`);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const logPath = `${dir}/log.jsonl`;
  // No later heading, so the acceptance section runs into the decision block.
  const notes = 'private body\n\n## Acceptance criteria\n`npx tsc --noEmit`\n\nDECISION NEEDED: private question';
  // The default (tracked) path, with the append captured so the real log is untouched.
  const append = t.mock.method(fs, 'appendFileSync', () => {});
  logEnrichmentWrite({ id: 'a', name: 'private title', notes: 'private body' }, 'llm-enriched', notes, undefined, { demotedSpans: ['private'] });
  append.mock.restore();
  assert.equal(append.mock.calls[0].arguments[0], ENRICHMENT_LOG_PATH);
  fs.writeFileSync(logPath, append.mock.calls[0].arguments[1]);
  assert.doesNotMatch(fs.readFileSync(logPath, 'utf8'), /private|tsc/);
  assert.equal(refuseRearmWrite({ id: 'a', notes }, { logPath }), null);
  assert.notEqual(refuseRearmWrite({ id: 'a', notes: notes.replace('tsc', 'other') }, { logPath }), null);
});
