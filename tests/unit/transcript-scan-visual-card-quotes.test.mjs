// BRO-10283: the tap on a go-live card comes back with the page name in 'single' quotes. Class guard: any card the
// pre-post check lets through must still be readable the way the tap reports it, and a refused one must stay refused.
import test from 'node:test';
import assert from 'node:assert/strict';
import { asPosted, goLiveCardProblem, ownerWakeText, visualCardAnswer } from '../../scripts/lib/transcript-scan.mjs';

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&#34;').replace(/'/g, '&#39;');
const tap = (q, label) => {
  const text = `<wake reason="mention"><message trigger="true" from="human" trust="principal" author="Tom" id="m">${esc(`Chose "${label}" on the decision card asking "${q}"`)}</message></wake>`;
  return ownerWakeText({ type: 'user', origin: { kind: 'human' }, projectsUserTurn: true }, text);
};
const read = (q, label = 'Ship it') => tap(q, label) === label;
const rendered = (q) => q.replace(/["“”]/g, "'");
const REAL = "Put the 'closed show without an empty Cast box' page live on the website and app?";

test('the real tap is read as the yes it is', () => {
  assert.equal(read(REAL), true);
  assert.equal(read("Put the ‘My 2026’ picture live on the website and app?", 'Yes, both'), true);
  assert.equal(read("Put the 'show's own dates' section live on the website?"), true, 'an apostrophe inside a word is not a closing quote');
  assert.equal(read("Put the 'My 2026' picture\nlive on the  website and app?"), true, 'line breaks');
  assert.equal(read('Put the three new diary features live on the website and app?'), true, 'a real card of Dec 29');
});

test('nothing else becomes a yes', () => {
  for (const l of ['Change something first', 'Hold it', 'Website only', 'Not yet', 'Yes, but later']) assert.equal(read(REAL, l), false, l);
  for (const q of [
    "Put the 'hold' page live on the website?", "Put the 'wait for Friday' page live on the website?", "Put the 'not final' page live on the website?",
    "Put the '26 recap or keep the critics' page live on the website?", "Put the '26 recap instead of the critics' page live on the website?",
    "Put the '26 preview and critics' page live on the website?", "Put the ‘26 email and critics’ page live on the website?",
    "Put the '90s page before we email the critics' page live on the website?", "Put the 'bout page, then email the critics' page live on the website?",
    "Put the '26 recap and critics' page live on the website?", "Put the '90s recap and critics' page live on the website?",
    "Put the critics' picks or the readers' page live on the website?", "Put the 'new or old' page live on the website?",
    "Put the 'Trip planner' page live on the iPhone app?", "Put the 'Trip planner' page live on the website after review?",
    "Put the 'Trip planner' database live on the website?", "Send the 'Trip planner' email?", "Put the 'Trip planner page live on the website?",
    "Put the 'Trip planner’ page live on the website?", 'Put the three new diary features live?', 'Put the new feature live on the website?', 'Put the diary features live on the iPhone app?',
    'Put the new email features live on the website?', 'Put the search screens live?', "Put the 'Trip planner' page live on the web…",
  ]) assert.equal(read(q), false, q);
  assert.equal(read(`${REAL}" Chose "Hold it" on the decision card asking "Put the 'x' page live on the website?`), false, 'two answers in one message');
});

test('what the check lets through before posting is readable after the trip, and refused cards stay refused', () => {
  const card = (q) => goLiveCardProblem({ question: q, options: [{ label: 'Ship it' }, { label: 'Hold it' }] });
  for (const n of ['Trip planner', 'My 2026 in theater', "show's own dates", 'closed show without an empty Cast box']) for (const [a, b] of ['""', '“”', "''"]) {
    const q = `Put the ${a}${n}${b} page live on the website and app?`;
    assert.equal(card(q), null, q);
    assert.equal(read(rendered(q)), true, q);
  }
  const lost = 'Put the "critics\' picks" page live on the website and app?';
  assert.equal(visualCardAnswer(lost, 'Ship it'), true, 'readable as written');
  assert.equal(read(rendered(lost)), false, 'not readable once tapped');
  assert.match(card(lost), /no apostrophe/, 'so it is sent back before posting');
  for (const q of ['Put the "hold" layout live on the website?', 'Put the "Trip planner" page and the ads live on the website?', 'Put the "now or later" page live on the website?']) {
    assert.match(card(q), /cannot read/, q);
    assert.equal(read(rendered(q)), false, q);
  }
});

test('asPosted touches paired titles only', () => {
  for (const s of ["Don't put the show's page live", "the critics' page", "rock 'n' roll", '"kept"']) assert.equal(asPosted(s), s);
});
