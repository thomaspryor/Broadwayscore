// BRO-10468: the digest said "Nothing needs your attention" above a reply draft to send, with a chat question open for 7 hours.
// LIVE-DATA-LANE: requires send-morning-digest.js, which opens data/audit bot ledgers at load.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const W = require('./waiting-on-owner.js');
const { buildSubject, buildHtmlParts } = require('../send-morning-digest.js');
const { tilesFor } = require('./board-summary.js');

const NOW = new Date('2027-01-01T12:56:00Z');
const inbox = (over = {}) => ({ v: 1, at: '2027-01-01T08:00:00Z', checked: { reports: 3 }, problems: [], fixed: [], waiting: [], drafts: [{ url: 'https://mail.google.com/x', to: 'a reader' }], inboxChecked: true, ...over });
const asks = W.buildProjectAsks([
  { text: 'Pick a sign-in design — BRO-55 two options', url: 'https://claude.ai/code/project/p?thread=t1', since: '2027-01-01T06:04:00Z' },
  { text: 'Approve the winter poster', url: 'https://claude.ai/code/project/p?thread=t2', card: 'BRO-77' },
], new Date('2027-01-01T12:20:00Z'));
const render = (sections) => buildHtmlParts({ sections, now: NOW }).body;

test('a draft and open chat questions are counted in the headline and the subject, and linked', () => {
  const body = render({ inboxCheck: inbox(), projectAsks: asks });
  assert.doesNotMatch(body, /Nothing needs your attention/);
  assert.match(body, /3 things waiting on you/);
  assert.match(body, /1 reply draft to read and send/);
  assert.match(body, /<a href="https:\/\/claude\.ai\/code\/project\/p\?thread=t1"[^>]*>Pick a sign-in design, two options</);
  assert.match(buildSubject({ inboxCheck: inbox(), projectAsks: asks, now: NOW }), /3 things waiting on you/);
});

test('the same ask listed as a card counts once, beside the decisions', () => {
  const needsYou = { bannerText: 'x', items: [{ title: 'BRO-77 poster', url: 'https://linear.app/x' }], moreCount: 0 };
  assert.match(buildSubject({ needsYou, inboxCheck: inbox(), projectAsks: asks, now: NOW }), /3 things waiting on you/);
  assert.match(render({ needsYou, projectAsks: asks }), /Also waiting on you/);
  assert.match(buildSubject({ needsYou, now: NOW }), /1 decision for you/);
});

test('without a list from today the email never says nothing is waiting', () => {
  const yesterday = { ...asks, at: '2026-12-31T12:20:00Z', asks: [] };
  for (const projectAsks of [null, yesterday]) {
    const body = render({ projectAsks, inboxCheck: inbox({ drafts: [] }) });
    assert.doesNotMatch(body, /Nothing needs your attention/);
    assert.match(body, /project chat weren't checked/);
    assert.match(buildSubject({ projectAsks, inboxCheck: inbox({ drafts: [] }), now: NOW }), /· project chat not checked/);
  }
  const none = { ...asks, asks: [] };
  assert.match(render({ projectAsks: none, inboxCheck: inbox({ drafts: [] }) }), /Nothing needs your attention/);
  assert.match(buildSubject({ projectAsks: none, inboxCheck: inbox({ drafts: [] }), now: NOW }), /nothing needs you/);
});

test('mail nobody checked is said, not counted as none', () => {
  const none = { ...asks, asks: [] };
  for (const inboxCheck of [null, inbox({ at: '2026-12-29T08:00:00Z', drafts: [] }), inbox({ drafts: [], inboxChecked: false })]) {
    const body = render({ projectAsks: none, inboxCheck });
    assert.doesNotMatch(body, /Nothing needs your attention|no mail waiting/);
    assert.match(body, /Your mail wasn't checked this morning/);
    assert.match(buildSubject({ projectAsks: none, inboxCheck, now: NOW }), /mail not checked/);
  }
  assert.match(render({ projectAsks: null, inboxCheck: null }), /Your mail and questions asked in the project chat weren't checked/);
});

test('an inbox check too old to be shown is not counted', () => {
  assert.equal(W.otherWaiting({ inboxCheck: inbox({ at: '2026-12-29T08:00:00Z' }), projectAsks: { ...asks, asks: [] }, now: NOW }).count, 0);
});

test('the tile agrees with the headline', () => {
  const tile = (m) => tilesFor({ lanes: {}, cost: {}, stuckCards: 0, ...m }).find((t) => t[0] === 'Waiting on you');
  assert.equal(tile({ waiting: 3, waitingOther: 3 })[1], '3 things');
  assert.equal(tile({ waiting: 2, waitingOther: 0 })[1], '2 decisions');
  assert.match(tile({ waiting: 0, waitingUnchecked: 'project chat' })[2], /project chat not checked/);
});

test('the list survives the trip through the document, and a row he could not act on is refused', () => {
  assert.deepEqual(W.fromDocContent(W.toDocContent(asks)), asks);
  assert.equal(W.fromDocContent('nothing here'), null);
  assert.throws(() => W.buildProjectAsks([{ text: 'Pick a design please' }]), /thread link/);
  assert.throws(() => W.buildProjectAsks([{ text: '', url: 'https://claude.ai/x' }]), /no text/);
  assert.equal(W.buildProjectAsks([]).asks.length, 0);
});
