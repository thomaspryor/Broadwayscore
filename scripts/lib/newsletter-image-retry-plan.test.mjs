import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { planImageRetries, parseAttempt } = require('./newsletter-image-retry-plan.js');
const { buildNewsletterPreSendReport } = require('./newsletter-retry-hard-fail.js');
const { missingImageViolations } = require('./newsletter-preflight.js');

const opening = { id: 'cirque-alice-west-end-2026', title: 'Cirque Alice', image: null };
function report(edition = 'west-end', now = '2026-12-20T17:10:00Z') {
  const meta = { weekStart: '2026-12-14', edition, openingShows: [opening], sections: [] };
  return buildNewsletterPreSendReport({ meta, weekStart: meta.weekStart, expectedEdition: edition,
    hardFailures: missingImageViolations(meta.openingShows), now });
}
const now = '2026-12-20T17:15:00Z';

test('a Dec 20 style missing poster plans one poster fetch and one refresh for that edition', () => {
  assert.deepEqual(planImageRetries({ reports: [report()], attempt: '', now }), [{
    edition: 'west-end', weekStart: '2026-12-14', showIds: opening.id, nextAttempt: '1',
    stopBefore: '2026-12-21T04:00:00.000Z',
  }]);
});

test('both editions failing plan both; a duplicate edition is planned once', () => {
  const plans = planImageRetries({ reports: [report('broadway'), report(), report()], attempt: '1', now });
  assert.deepEqual(plans.map((p) => [p.edition, p.nextAttempt]), [['broadway', '2'], ['west-end', '2']]);
});

test('attempt cap, deadline, missing or malformed reports and bad attempt input plan nothing', () => {
  assert.deepEqual(planImageRetries({ reports: [report()], attempt: '4', now }), []);
  assert.equal(planImageRetries({ reports: [report()], attempt: '3', now }).length, 1);
  assert.deepEqual(planImageRetries({ reports: [report()], attempt: '', now: '2026-12-21T04:00:00Z' }), []);
  assert.deepEqual(planImageRetries({ reports: [null, {}, { imageRetry: null }], attempt: '', now }), []);
  assert.deepEqual(planImageRetries({ reports: [report()], attempt: '1; rm -rf /', now }), []);
  const bad = report();
  bad.imageRetry.imageFetch.inputs.show_id = 'a,b c';
  assert.deepEqual(planImageRetries({ reports: [bad], attempt: '', now }), []);
  const other = report();
  other.edition = 'broadway';
  assert.deepEqual(planImageRetries({ reports: [other], attempt: '', now }), []);
});

test('a plan just before the deadline still carries it', () => {
  const [p] = planImageRetries({ reports: [report()], attempt: '', now: '2026-12-21T03:30:00Z' });
  assert.equal(p.stopBefore, '2026-12-21T04:00:00.000Z');
});

test('parseAttempt treats empty as 0 and refuses anything but digits', () => {
  assert.equal(parseAttempt(''), 0);
  assert.equal(parseAttempt(undefined), 0);
  assert.equal(parseAttempt('2'), 2);
  assert.equal(parseAttempt('x'), null);
});

test('one edition retries while the other (no poster gap) does not', () => {
  const quiet = report('broadway');
  quiet.imageRetry = null;
  const plans = planImageRetries({ reports: [quiet, report()], attempt: '', now });
  assert.deepEqual(plans.map((p) => p.edition), ['west-end']);
});
