// BRO-9400: zero-result search finds for New York shows go to the automatic add, not a parked card.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { missingShowRoute, addRequestInputs, atMissingShowCap, MISSING_SHOW_CAPS } = require('../../scripts/lib/missing-show-route.js');

test('New York markets dispatch; West End, unknown and titleless finds keep the card', () => {
  assert.equal(missingShowRoute({ canonical_title: 'Seven Guitars', market: 'broadway' }), 'dispatch');
  assert.equal(missingShowRoute({ canonical_title: 'Fairview', market: 'Off-Broadway' }), 'dispatch');
  assert.equal(missingShowRoute({ canonical_title: 'Love Never Dies', market: 'west-end' }), 'card');
  assert.equal(missingShowRoute({ canonical_title: 'X', market: 'unknown' }), 'card');
  assert.equal(missingShowRoute({ canonical_title: ' ', market: 'broadway' }), 'card');
  assert.deepEqual(addRequestInputs({ canonical_title: ' Fairview ', market: 'Off-Broadway' }), { title: 'Fairview', venue_hint: '', origin: 'friction', market: 'off-broadway' });
});

test('the analyzer dispatches before filing, and its job may dispatch', () => {
  const src = fs.readFileSync(new URL('../../scripts/posthog-friction-analyzer.js', import.meta.url), 'utf8');
  assert.match(src, /const route = missingShowRoute\(show\);\s*if \(atMissingShowCap\(route, counts\)\)[\s\S]*?if \(route === 'dispatch'\) \{[\s\S]*?dispatchWorkflow\(\{ workflow: 'add-requested-show\.yml', inputs: addRequestInputs\(show\)/);
  const wf = fs.readFileSync(new URL('../../.github/workflows/posthog-monday.yml', import.meta.url), 'utf8');
  const job = wf.split(/\n  friction-analyzer:\n/)[1].split(/\n  [a-z-]+:\n/)[0];
  assert.match(job, /actions: write/);
  assert.match(job, /GITHUB_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}/);
});

test('automatic adds do not use up the card slots: a week of New York finds still leaves West End cards', () => {
  const finds = [...Array(8).fill({ canonical_title: 'NY', market: 'broadway' }), { canonical_title: 'WE1', market: 'west-end' }, { canonical_title: 'WE2', market: 'west-end' }];
  const counts = { card: 0, dispatch: 0 };
  const out = [];
  for (const f of finds) {
    const route = missingShowRoute(f);
    if (atMissingShowCap(route, counts)) { out.push('cap'); continue; }
    counts[route]++;
    out.push(route);
  }
  assert.equal(out.filter((r) => r === 'dispatch').length, MISSING_SHOW_CAPS.dispatch);
  assert.deepEqual(out.slice(-2), ['card', 'card']);
});
