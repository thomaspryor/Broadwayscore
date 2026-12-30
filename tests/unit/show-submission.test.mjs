// "Submit a show" (BRO-10282): every submission must reach the add-show router as one clean title in the right
// market, and none may end in a thank-you, whatever the sorting model makes of it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { RUN_KINDS, SHOW_SUBMISSION_FIELDS, toFeedbackFields } = require('../../src/lib/show-submission.js');
const { getFirstInvalidField } = require('../../src/lib/feedback-form-validation.js');
const { planContentRequestActions } = require('../../scripts/lib/content-request-routing.js');
const { settleItems, workPath } = require('../../scripts/lib/feedback-needs-work.js');

const SHOWS = [
  { id: 'hamilton-2015', title: 'Hamilton', category: 'broadway', status: 'open', venue: 'Richard Rodgers Theatre', openingDate: '2015-08-06' },
];
const FORM = { show: 'Zebra Lamp Opera', kind: 'regional', venue: 'Guthrie Theater, Minneapolis', when: 'Feb 3 to Mar 21, 2027', link: 'https://example.org/zebra', email: '' };
const route = (values) => {
  const f = toFeedbackFields({ ...FORM, ...values });
  return planContentRequestActions({ message: f.message, show: f.show, shows: SHOWS });
};

test('every kind of run gives one action with the bare title and the theater', () => {
  for (const [kind] of RUN_KINDS) {
    const actions = route({ kind });
    assert.equal(actions.length, 1, `${kind}: ${JSON.stringify(actions)}`);
    if (kind === 'us-tour' || kind === 'uk-tour') {
      assert.equal(actions[0].kind, 'unroutable');
      assert.match(actions[0].reason, /"Zebra Lamp Opera".*a worker does/);
      continue;
    }
    assert.equal(actions[0].kind, 'missing-show', kind);
    assert.deepEqual(actions[0].inputs, { title: 'Zebra Lamp Opera', venue_hint: 'Guthrie Theater' });
  }
});

test('a regional run of a show we have on Broadway is still a missing show', () => {
  assert.equal(route({ show: 'Hamilton' })[0].kind, 'missing-show');
  assert.equal(route({ show: 'Hamilton', kind: 'broadway', venue: 'Richard Rodgers Theatre' })[0].kind, 'unroutable');
});

test('a kind of run typed into the title is not doubled', () => {
  assert.equal(toFeedbackFields({ ...FORM, show: 'Zebra Lamp Opera (Regional)' }).show, 'Zebra Lamp Opera (Regional)');
});

test('a submission always starts work unless it is spam', () => {
  const sub = toFeedbackFields(FORM);
  for (const category of ['Praise', 'Feature Request', 'Other', 'Content Error', undefined]) {
    for (const nothingToDo of [null, 'praise', 'personal']) {
      const [item] = settleItems([{ submissionNumber: 1, category, contentRequest: false, nothingToDo }], [sub]);
      assert.equal(workPath(item), 'content', `${category}/${nothingToDo}`);
    }
  }
  assert.equal(workPath(settleItems([{ submissionNumber: 1, category: 'Praise', nothingToDo: 'praise' }], [{ category: 'praise' }, sub])[1]), 'content', 'the sorter skipped it');
  assert.equal(workPath(settleItems([{ submissionNumber: 1, category: 'Other', nothingToDo: 'spam' }], [sub])[0]), 'none');
});

test('the form checks its own fields, and what it sends passes the feedback route', () => {
  assert.equal(getFirstInvalidField(FORM, SHOW_SUBMISSION_FIELDS), null);
  for (const [name, bad] of [['show', ' '], ['kind', ''], ['kind', 'opera'], ['venue', ''], ['link', 'not a link'], ['link', 'javascript:alert(1)'], ['email', 'nope']]) {
    assert.equal(getFirstInvalidField({ ...FORM, [name]: bad }, SHOW_SUBMISSION_FIELDS)?.name, name, `${name}=${bad}`);
  }
  assert.equal(getFirstInvalidField({ ...FORM, link: 'guthrietheater.org/zebra' }, SHOW_SUBMISSION_FIELDS), null);
  assert.equal(getFirstInvalidField(toFeedbackFields(FORM)), null);
});
