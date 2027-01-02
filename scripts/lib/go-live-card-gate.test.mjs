// BRO-10228: the go-live cards of Dec 29 2026, word for word. Three of the owner's four yeses were not readable.
import test from 'node:test';
import assert from 'node:assert/strict';
import { visualCardAnswer, goLiveCardProblem } from './transcript-scan.mjs';
import { cardRefusal } from './go-live-card-gate.mjs';

const card = (question, ...labels) => ({ question, options: labels.map((label) => ({ label })) });
const RECAP = card('Put the "My 2026 in theater" picture live on the website and app?', 'Yes, both', 'Website only', 'Change something first');
const TRIP = card('Put the trip planner live on the website and iPhone app?', 'Yes, put it live', 'Change something first', 'Drop it');
const LONDON = card('Put West End theaters in the Stats tracker live on site and app?', 'Make both live', 'Website only for now', 'Change something first');
const SCREENS = card('Put these screens live?', 'Ship it', 'Hold it', 'Leave them out');

test('"Yes, both" on a card naming website and app is a yes; every other option on that card is not', () => {
  assert.equal(visualCardAnswer(RECAP.question, 'Yes, both'), true);
  for (const l of ['Website only', 'Website only for now', 'App only', 'Change something first', 'Hold it', 'Not yet', 'Drop it', 'Yes, but later', 'Yes, both after Friday', 'No', 'Both', 'Leave them out']) {
    for (const c of [RECAP, SCREENS]) assert.equal(visualCardAnswer(c.question, l), false, `${c.question} / ${l}`);
  }
});

test('naming the website adds no new subjects, and an app-only card never releases a website change', () => {
  for (const q of ['Put these screens live on the website?', 'Put the new header live on the website and the app?', 'Put the "Trip planner" page live on the website and app?', 'Ship the “Trip planner” screen live on our site?', 'Put the "Email settings" page live on the website?', 'Put these screens live on the app and website?']) {
    assert.equal(visualCardAnswer(q, 'Ship it'), true, q);
  }
  for (const q of [
    'Put these screens live on the iPhone app?', 'Put the new ticket partner live on the site?', 'Put the push notification live on the website?',
    'Put Wicked live on the site?', 'Put the "hold" layout live on the website?',
    'Put the new pricing page live on the website?', 'Put the page live on the website after review?', 'Put the page live on the website or wait?',
    'Do not put the page live on the website?', 'Put the old design live on the website instead?', 'Put the database backfill live on the website?',
    'Put the page live on the website and send the newsletter?', 'Keep the page live on the website?', 'Is the page live on the website?',
    'Put the "Trip planner" page and the ads live on the website?',
  ]) for (const l of ['Ship it', 'Yes', 'Yes, both', 'Yes, ship both']) assert.equal(visualCardAnswer(q, l), false, `${q} / ${l}`);
  assert.equal(visualCardAnswer('Put these screens live on the website?', 'Yes, both'), false, 'only one place was named');
});

test('a card whose yes could not be read is refused with a form that can be', () => {
  for (const c of [TRIP, LONDON]) assert.match(goLiveCardProblem(c), /cannot read a yes/, c.question);
  for (const c of [RECAP, SCREENS, card('Put the "Trip planner" page live on the website and app?', 'Ship it', 'Hold it')]) assert.equal(goLiveCardProblem(c), null, c.question);
  assert.match(goLiveCardProblem(card('Put these screens live?', 'Sounds good', 'Hold it')), /cannot read a yes/);
});

test('cards about anything else are left alone', () => {
  for (const q of ['Put the app update live on the iPhone app?', 'Put the new app screens live?', 'Put the iPhone screens live?', 'Ship the new screens to TestFlight?', 'Run the database backfill?', 'Spend $400 on the ad test?', 'Which color for the button?', 'Send the newsletter?', 'Put the migration live on the site?']) {
    assert.equal(goLiveCardProblem(card(q, 'Yes', 'No')), null, q);
  }
});

const shot = { kind: 'assistant_tool_use', id: 'p', name: 'mcp__hearthbot__post_message', input: { attached_outputs: [{ kind: 'file', ref: '/mnt/project-files/x/a.png' }] } };
test('a card is checked without a picture, and the same card again goes through', () => {
  assert.match(cardRefusal({ toolInput: TRIP, events: [] }), /BRO-10228/);
  const why = cardRefusal({ toolInput: TRIP, events: [shot] });
  assert.match(why, /BRO-10228/);
  const asked = [shot, { kind: 'assistant_tool_use', id: 'c', name: 'mcp__hearthbot__request_decision', input: TRIP }, { kind: 'tool_result', tool_use_id: 'c', isError: true, content: why }];
  assert.equal(cardRefusal({ toolInput: TRIP, events: asked }), null);
  assert.match(cardRefusal({ toolInput: LONDON, events: asked }), /BRO-10228/, 'a different card gets its own check');
});
