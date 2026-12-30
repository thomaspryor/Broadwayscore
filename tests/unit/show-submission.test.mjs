// "Submit a show" (BRO-10282): every submission must reach the add-show router as one clean title in the right
// market, and none may end in a thank-you, whatever the sorting model makes of it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { RUN_KINDS, SHOW_SUBMISSION_FIELDS, toFeedbackFields, parseShowSubmission } = require('../../src/lib/show-submission.js');
const { getFirstInvalidField } = require('../../src/lib/feedback-form-validation.js');
const { planContentRequestActions, parseRequestedTitles, sharesVenueWord } = require('../../scripts/lib/content-request-routing.js');
const { settleItems, workPath } = require('../../scripts/lib/feedback-needs-work.js');

const SHOWS = [
  { id: 'hamilton-2015', title: 'Hamilton', category: 'broadway', status: 'open', venue: 'Richard Rodgers Theatre', openingDate: '2015-08-06' },
];
const FORM = { show: 'Zebra Lamp Opera', kind: 'regional', venue: 'Guthrie Theater, Minneapolis', when: 'Feb 3 to Mar 21, 2027', link: 'https://example.org/zebra', email: '' };
const route = (values) => {
  const f = toFeedbackFields({ ...FORM, ...values });
  return planContentRequestActions({ message: f.message, show: f.show, shows: SHOWS });
};

test('every kind of run gives one action: New York and regional are looked up in that market, the rest go to a worker', () => {
  for (const [kind] of RUN_KINDS) {
    const actions = route({ kind });
    assert.equal(actions.length, 1, `${kind}: ${JSON.stringify(actions)}`);
    if (['broadway', 'off-broadway', 'regional'].includes(kind)) {
      assert.deepEqual(actions[0].inputs, { title: 'Zebra Lamp Opera', venue_hint: 'Guthrie Theater', market: kind });
    } else {
      assert.equal(actions[0].kind, 'unroutable', kind);
      assert.match(actions[0].reason, /"Zebra Lamp Opera".*a worker does/);
    }
  }
});

test('the title and theater survive whole, whatever words they hold', () => {
  const titles = ['Broadway Bound', 'Bullets Over Broadway', 'West End Girls', 'A Regional Affair', 'The Broadway Boys', 'Me, Myself and Zed',
    'Two Strangers (Carry a Cake Across New York)', 'Breakfast at Zanzibar', 'Another Zebra', 'Link: The Musical', 'Sense & Sensibility'];
  const venues = ['St. James Theatre, London', 'A.R.T., Cambridge', 'Broadway Playhouse, Chicago', 'Theatre Royal'];
  for (const show of titles) for (const venue of venues) for (const [kind] of RUN_KINDS) {
    const { message } = toFeedbackFields({ ...FORM, show, venue, kind });
    for (const text of [message, message.replace(/\n/g, ' ')]) {
      assert.deepEqual(parseShowSubmission(text), { title: show, kind, venue, when: FORM.when, link: FORM.link });
    }
    const actions = route({ show, venue, kind });
    assert.equal(actions.length, 1);
    if (actions[0].inputs) assert.deepEqual([actions[0].inputs.title, actions[0].inputs.venue_hint], [show, venue.split(',')[0]]);
  }
  assert.equal(parseShowSubmission(toFeedbackFields({ ...FORM, venue: 'Studio Link: NYC', when: '', link: '' }).message).venue, 'Studio Link: NYC');
  assert.equal(parseShowSubmission('Please add this show. Hamilton at the Rodgers'), null);
});

test('a show we have is not added twice, and another run of it is still a missing show', () => {
  assert.equal(route({ show: 'Hamilton' })[0].kind, 'missing-show', 'a regional run');
  const [live] = route({ show: 'Hamilton', kind: 'broadway', venue: 'Richard Rodgers Theatre, New York', when: '', link: '' });
  assert.equal(live.alreadyInCatalog, true);
  const [unsure] = route({ show: 'Hamilton', kind: 'broadway', venue: 'New York', when: '', link: '' });
  assert.deepEqual([unsure.kind, unsure.alreadyInCatalog], ['unroutable', false]);
});

test('a shared city is not a shared theater, and a running New York show is never looked up again', () => {
  const shows = [...SHOWS, { id: 'hamlet-guthrie', title: 'Hamlet', category: 'regional', status: 'open', venue: 'Guthrie Theater', city: 'Minneapolis' },
    { id: 'hamlet-bway', title: 'Hamlet', category: 'broadway', status: 'closed', venue: 'Broadhurst Theatre' }];
  const plan = (values) => { const f = toFeedbackFields({ ...FORM, when: '', link: '', ...values }); return planContentRequestActions({ message: f.message, show: f.show, shows })[0]; };
  assert.equal(plan({ show: 'Hamlet', venue: 'Jungle Theater, Minneapolis' }).kind, 'missing-show');
  assert.equal(plan({ show: 'Hamlet', venue: 'Guthrie Theater, Minneapolis' }).alreadyInCatalog, true);
  assert.equal(plan({ show: 'Hamlet', venue: 'Minneapolis' }).alreadyInCatalog, false);
  assert.deepEqual([plan({ show: 'Hamilton', kind: 'broadway', venue: 'Times Square' })].map((a) => [a.kind, a.alreadyInCatalog]), [['unroutable', false]]);
  assert.equal(sharesVenueWord('Guthrie Theater', 'The Guthrie'), true);
  assert.equal(sharesVenueWord('New York City Center', 'New York City Center'), true);
  assert.equal(sharesVenueWord('Guthrie Theater', 'La Jolla Playhouse'), false);
});

test('a kind of run typed into the title is not doubled, and a title of nothing else is kept', () => {
  assert.equal(toFeedbackFields({ ...FORM, show: 'Zebra Lamp Opera (Regional)' }).show, 'Zebra Lamp Opera (Regional)');
  assert.equal(parseShowSubmission(toFeedbackFields({ ...FORM, show: '(Broadway)' }).message).title, '(Broadway)');
});

test('the free-text field no longer cuts a title at a market word inside it', () => {
  assert.deepEqual(parseRequestedTitles('Broadway Bound (Regional)'), [{ title: 'Broadway Bound', market: 'regional' }]);
  assert.deepEqual(parseRequestedTitles('Bullets Over Broadway (Regional)'), [{ title: 'Bullets Over Broadway', market: 'regional' }]);
  assert.deepEqual(parseRequestedTitles('Zebra (Off-West End)'), [{ title: 'Zebra', market: 'off-west-end' }]);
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

test('?title= is read once, by one reader that outlives the form, or the thank-you turns back into the form', () => {
  const src = readFileSync(new URL('../../src/components/SubmitShowForm.tsx', import.meta.url), 'utf8');
  assert.equal(src.match(/<TitleFromUrl /g).length, 1);
  assert.equal(src.match(/^ {2,4}return withTitle\(/gm).length, 2, 'the thank-you and the form share it');
});
