// BRO-9400: zero-result search finds for New York shows go to the automatic add, not a parked card.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { missingShowRoute, addRequestInputs } = require('../../scripts/lib/missing-show-route.js');

test('New York markets dispatch; West End, unknown and titleless finds keep the card', () => {
  assert.equal(missingShowRoute({ canonical_title: 'Seven Guitars', market: 'broadway' }), 'dispatch');
  assert.equal(missingShowRoute({ canonical_title: 'Fairview', market: 'Off-Broadway' }), 'dispatch');
  assert.equal(missingShowRoute({ canonical_title: 'Love Never Dies', market: 'west-end' }), 'card');
  assert.equal(missingShowRoute({ canonical_title: 'X', market: 'unknown' }), 'card');
  assert.equal(missingShowRoute({ canonical_title: ' ', market: 'broadway' }), 'card');
  assert.deepEqual(addRequestInputs({ canonical_title: ' Fairview ' }), { title: 'Fairview', venue_hint: '', origin: 'friction' });
});

test('the analyzer dispatches before filing, and its job may dispatch', () => {
  const src = fs.readFileSync(new URL('../../scripts/posthog-friction-analyzer.js', import.meta.url), 'utf8');
  assert.match(src, /if \(missingShowRoute\(show\) === 'dispatch'\) \{[\s\S]*?dispatchWorkflow\(\{ workflow: 'add-requested-show\.yml', inputs: addRequestInputs\(show\)/);
  const wf = fs.readFileSync(new URL('../../.github/workflows/posthog-monday.yml', import.meta.url), 'utf8');
  const job = wf.split(/\n  friction-analyzer:\n/)[1].split(/\n  [a-z-]+:\n/)[0];
  assert.match(job, /actions: write/);
  assert.match(job, /GITHUB_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}/);
});
