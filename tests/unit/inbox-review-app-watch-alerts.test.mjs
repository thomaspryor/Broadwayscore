// BRO-9852 / BRO-9612: the inbox reviewer filed second cards from the app watcher's own
// alert emails. The watcher files and resolves a card for each, so they are not reports.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const R = require('../../scripts/lib/inbox-review.js');
const W = require('../../scripts/lib/app-health-watch.js');

test('app watcher alert emails are not re-read as reports', () => {
  for (const subject of [
    'App watch: App probably crashed 1x (1 person)',
    'App watch: what we found (1 possible crash)',
    'Re: App watch: App probably crashed 1x (1 person)',
  ]) {
    assert.equal(R.generatorFor({ subject }).key, 'app-watch-alert', subject);
    assert.equal(R.isReport({ subject }), false, subject);
  }
});

test('other app mail is still reviewed', () => {
  assert.equal(R.isReport({ subject: 'iPhone app downloads this week' }), true);
});

test('sign-in page with a fix already started is skipped, without one it is reviewed', () => {
  const workflow = require('node:fs').readFileSync(new URL('../../.github/workflows/test-ugc-roundtrip.yml', import.meta.url), 'utf8');
  const subject = 'Urgent: signed-in users may be unable to save, or may see data that is not theirs';
  assert.ok(workflow.includes(subject));
  assert.ok(workflow.includes('A fix has already been started automatically ('));
  assert.equal(R.isReport({ subject, body: 'Failing checks: x. A fix has already been started\nautomatically (BRO-1234). Nothing is needed.' }), false);
  assert.equal(R.isReport({ subject, body: 'The automation could not start a fix this time.' }), true);
});

test('crash warning is skipped only when a card is handling it', () => {
  // Every sentence the email can carry: only these two mean no card exists.
  const noCard = ['off', 'failed'];
  assert.ok(Object.keys(W.EMERGENCY_DOING).length >= 6);
  for (const status of Object.keys(W.EMERGENCY_DOING)) {
    const reviewed = noCard.includes(status);
    const { subject, html } = W.buildEmergencyEmail({ people: 4, status });
    assert.equal(R.isReport({ subject, body: R.htmlToLines(html) }), reviewed, status);
  }
});
