import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const require = createRequire(import.meta.url);
const { useShowsFixture } = require('../../scripts/lib/shows-json-fixture');
process.on('exit', useShowsFixture([{ id: 'hamlet-2026', title: 'Hamlet' }]));
const { stripStagePageTail, stripOutletTrailer } = require('../../scripts/lib/trailer-signatures');
const { storedTextForm } = require('../../scripts/lib/stored-text-form');

// Footers from the four Stage reads in collect run 52738352469; body is synthetic.
const tails = [
  'Natasha is international editor for The Stage. She co-founded Exeunt magazine and regularly writes for the Guardian and the BBC.',
  'JN Benjamin is a broadcaster, producer, and writer from south London. Follow her on twitter @reviewsandtings',
  'Mark Shenton is a theatre critic. He was a regular columnist and associate editor of The Stage until 2019.',
  'Tim Bano is an award-winning arts journalist who has also written for the Guardian and Time Out, and worked as a producer on BBC Radio 4.',
].map(bio => `${bio} Invest in The Stage today with a subscription starting at just £7.99 © Copyright Playbook Media Trading Company Limited 2026.`);
const tail = tails[0];
const body = 'The actors deliver a measured performance that holds the audience throughout the evening. '.repeat(10).trim();

test('removes multi-sentence Stage biographies from real stored footers', () => {
  const bios = [
    'Sam Marlowe is reviews editor for The Stage. She trained and worked as an actor before becoming a full-time arts writer with a special interest in theatre and performance. She has written extensively for the Times, as well as the Independent, the i paper, Time Out, Metro, theartsdesk.com and the Chicago Tribune',
    'Holly is a culture journalist and theatre critic. She is an editor for Backstage Magazine and reviews theatre regularly for The Stage and London Theatre. She has also written for Exeunt, the Guardian, the i Paper, the Standard, Stylist, Vogue, and other outlets.',
    'Rosemary is a freelance critic, specialising in theatre, dance and visual art. She has written for the TLS, New Statesman, Time Out and The i, among others. She is the current Chair of the Critics’ Circle (Drama Section).',
  ];
  for (const bio of bios) {
    const input = `${body} ${bio} Invest in The Stage today with a subscription starting at just £7.99 © Copyright Playbook Media Trading Company Limited 2026.`;
    assert.equal(stripStagePageTail(input), body, bio.slice(0, 20));
    assert.equal(storedTextForm(input, { outletId: 'thestage' }).text, body, bio.slice(0, 20));
  }
});

test('keeps the whole footer when a possible bio cannot be safely removed', () => {
  const input = `${body} Alex is a theatre critic. A separate sentence has an uncertain subject. Invest in The Stage today with a subscription starting at just £7.99 © Copyright Playbook Media Trading Company Limited 2026.`;
  assert.equal(stripStagePageTail(input), input);
  assert.equal(storedTextForm(input, { outletId: 'thestage' }).text, input);
  const prose = `${body} Scott is superb as the writer. Invest in The Stage today with a subscription starting at just £7.99 © Copyright Playbook Media Trading Company Limited 2026.`;
  assert.equal(stripStagePageTail(prose), `${body} Scott is superb as the writer.`);
});

test('removes the real Stage bio, subscription pitch and copyright', () => {
  for (const fixture of tails) assert.equal(stripStagePageTail(`${body} ${fixture}`), body);
});
test('storage and classification use the same Stage cleanup', () => {
  assert.equal(stripOutletTrailer(`${body} ${tail}`, 'thestage'), body);
  assert.equal(storedTextForm(`${body} ${tail}`, { outletId: 'thestage' }).text, body);
});
test('does not remove ordinary prose or a truncated review', () => {
  assert.equal(stripStagePageTail(body), body);
  const cut = `${body} The production ends with Dave is a playwright and critic. He was the winner of The Stage's Critic Search 2015 Invest in The Stage today with a subscription starting at just £7.99 © Copyright Playbook Media Trading Company Limited 2026.`;
  assert.equal(stripStagePageTail(cut), cut);
});

test('recovery gate stores cleaned Stage text and compares cleaned lengths', () => {
  const { acceptRecoveredText } = require('../../scripts/lib/gap-acceptance');
  const review = `Hamlet: ${body}`;
  const existing = { showId: 'hamlet-2026', outletId: 'thestage', url: 'https://www.thestage.co.uk/reviews/hamlet', fullText: 'Hamlet review.', contentTier: 'excerpt' };
  const result = acceptRecoveredText(existing, { rawText: `${review} ${tail}` }, { showId: 'hamlet-2026' });
  assert.equal(result.accept, true, result.reason);
  assert.equal(result.cleanedText, review);
  const same = acceptRecoveredText({ ...existing, fullText: `${review} ${tail}`, contentTier: 'complete' }, { rawText: review }, { showId: 'hamlet-2026' });
  assert.equal(same.code, 'not_longer');
});

 test('recovery writes Stage review text without its footer', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stage-recovery-'));
  const oldLock = process.env.REVIEW_TEXTS_LOCK_PATH;
  try {
    process.env.REVIEW_TEXTS_LOCK_PATH = path.join(dir, 'lock');
    const showDir = path.join(dir, 'hamlet-2026');
    fs.mkdirSync(showDir);
    const filePath = path.join(showDir, 'thestage--critic.json');
    fs.writeFileSync(filePath, JSON.stringify({ showId: 'hamlet-2026', outletId: 'thestage', url: 'https://www.thestage.co.uk/reviews/hamlet', fullText: 'Hamlet review.', contentTier: 'excerpt' }));
    const review = `Hamlet: ${body}`;
    const result = require('../../scripts/lib/gap-acceptance').recoverReviewText({ filePath, rawText: `${review} ${tail}`, labels: { fetchMethod: 'test', sourceMethod: 'test' } });
    assert.equal(result.ok, true, result.reason);
    assert.equal(JSON.parse(fs.readFileSync(filePath, 'utf8')).fullText, review);
  } finally {
    if (oldLock === undefined) delete process.env.REVIEW_TEXTS_LOCK_PATH; else process.env.REVIEW_TEXTS_LOCK_PATH = oldLock;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

// BRO-10342 remainder: older copyright wording, the awards advert, and stored-row cleanup.
const { stripStageRecord } = require('../../scripts/lib/stage-tail-record');
const { preCleanForStorage } = require('../../scripts/lib/stored-text-form');
const promo = 'Invest in The Stage today with a subscription starting at just £7.99';
const advert = "Don't miss your chance to be celebrated among your peers at The Stage Awards 2027, in association with Tysers Live. Submit your entry - discover the categories & criteria and start your submission below.";

test('cuts the older copyright line and the awards advert', () => {
  assert.equal(stripOutletTrailer(`${body} © Copyright The Stage Media Company Limited 2019.`, 'thestage'), body);
  const input = `${body} ${promo} © Copyright Playbook Media Trading Company Limited 2026. All rights reserved. ${advert}`;
  assert.equal(stripStagePageTail(input), body);
});
test('the collector pre-clean applies the Stage bio rule when told the outlet', () => {
  const input = `${body}\n\nSam Marlowe is reviews editor for The Stage.\n\n${promo}\n\n© Copyright Playbook Media Trading Company Limited 2026.`;
  assert.equal(preCleanForStorage(input, 'thestage').trim(), body);
});
test('stored-row cleanup strips unlocked Stage rows only and queues no rescore', () => {
  const row = { outletId: 'thestage', fullText: `${body} ${tail}`, textWordCount: 999, assignedScore: 70 };
  const out = stripStageRecord(row, '2027-01-01T00:00:00Z');
  assert.equal(out.fullText, body);
  assert.equal(out.textWordCount, body.split(/\s+/).length);
  assert.equal(out.needsRescore, undefined);
  assert.equal(stripStageRecord({ ...row, _locked: true }), null);
  assert.equal(stripStageRecord({ ...row, outletId: 'variety' }), null);
  assert.equal(stripStageRecord(out), null);
});

test('stored-row cleanup leaves excluded rows and would-be downgrades alone', () => {
  const row = { outletId: 'thestage', fullText: `${body} ${tail}` };
  assert.equal(stripStageRecord({ ...row, wrongProduction: true }), null);
  assert.equal(stripStageRecord({ ...row, wrongShow: true }), null);
  // 270-word review that only clears the 300-word "complete" bar with the footer counted.
  const short = 'The actors deliver a measured performance that holds the audience throughout the evening. '.repeat(20).trim();
  assert.equal(stripStageRecord({ outletId: 'thestage', fullText: `${short} ${tail}` }), null);
});

test('cuts the advert that stands alone with its submissions lead-in', () => {
  const input = `${body}\n\nSubmissions to The Stage Awards 2027 close 5th November ${advert}`;
  assert.equal(stripOutletTrailer(input, 'thestage'), body);
});
