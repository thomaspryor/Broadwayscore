// BRO-9516: a paywall phrase used as prose, or an inline newsletter box, inside a
// real review must not get the review called garbage; a real wall still does.
// Fixtures are synthetic (invented prose): review text is copyrighted.
// Run: node --test scripts/lib/content-quality-embedded-promo.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { isGarbageContent } = require('./content-quality.js');

const PARA = 'The production at the theatre is brisk and the cast give the play real warmth on stage. '
  + 'The director keeps the second act moving, and the performance of the lead actor anchors the evening. '
  + 'The set design is handsome, the lighting is sharp, and the audience laughed often at the dialogue. '
  + 'It is a mixed but watchable night, with a few scenes that land hard before the final curtain. ';
const LONG = PARA.repeat(4);

test('a paywall phrase used as prose (a "Members Only jacket") is not a wall', () => {
  const text = LONG + 'He wears plaid pants, a lavender shirt and Members Only jacket, and leans into the role. ' + LONG;
  assert.equal(isGarbageContent(text).isGarbage, false);
});

test('a real sign-in wall in the middle is still garbage', () => {
  const text = LONG.slice(0, 900) + ' This is not a paywall. Sign in below or create a free account to read 5 free articles. Remember me Login Register ' + LONG;
  assert.equal(isGarbageContent(text).isGarbage, true);
});

test('a "paying subscribers only" teaser is still garbage', () => {
  const text = LONG.slice(0, 1200) + ' This post is for paying subscribers only Subscribe now Already have an account? Sign in ' + LONG;
  assert.equal(isGarbageContent(text).isGarbage, true);
});

test('an inline newsletter box with the review continuing after it is not garbage', () => {
  const text = LONG + ' Your weekly dose Subscribe to our newsletter for your front-row seat to all things theatre. ' + LONG;
  assert.equal(isGarbageContent(text).isGarbage, false);
});

test('a newsletter box followed by related links is still garbage', () => {
  const text = LONG + ' Subscribe to our newsletter for the latest. More from this author Related articles Show one review Show two review Show three review theatre stage play cast ' + 'Link text about another show at the theatre. '.repeat(30);
  assert.equal(isGarbageContent(text).isGarbage, true);
});

test('a prose paywall phrase does not hide a real wall elsewhere in the text', () => {
  const text = LONG + 'He wears a Members Only jacket and grins at the crowd. ' + LONG.slice(0, 600)
    + ' Already a subscriber? Log in. ' + LONG;
  assert.equal(isGarbageContent(text).isGarbage, true);
});

test('wall text written mid-sentence ("then sign in to read more") is still garbage', () => {
  const text = LONG + 'Premium content is lovely here and then sign in to read more of it. ' + LONG;
  assert.equal(isGarbageContent(text).isGarbage, true);
});

test('"become a member to continue reading" mid-sentence is still garbage', () => {
  const text = LONG + 'Please consider that you become a member to continue reading this review today. ' + LONG;
  assert.equal(isGarbageContent(text).isGarbage, true);
});

test('a long whole-page dump gets no prose exemption', () => {
  const text = LONG + 'She hopes to become a member of the club, he says. ' + LONG.repeat(14);
  assert.ok(text.length > 20000);
  assert.equal(isGarbageContent(text).isGarbage, true);
});

test('an inline newsletter box followed by a share bar is still garbage', () => {
  const text = LONG + ' Subscribe to our newsletter for the latest. Share this: Facebook X Email ' + LONG;
  assert.equal(isGarbageContent(text).isGarbage, true);
});

test('mid-text subscription pitches in sentence form are still garbage', () => {
  for (const pitch of [
    'and you can become a subscriber today for unlimited digital access, and more.',
    'so start your free trial today for full access, and enjoy.',
    'so enjoy our premium content with a digital subscription, and more.',
  ]) {
    const text = LONG + 'The show ends ' + pitch + ' ' + LONG;
    assert.equal(isGarbageContent(text).isGarbage, true, pitch);
  }
});

test('a brand subscription mentioned mid-sentence is prose, a reading wall is not', () => {
  const prose = LONG + 'The comic jokes that anyone with a Netflix subscription has seen the bit before, and moves on. ' + LONG;
  assert.equal(isGarbageContent(prose).isGarbage, false);
  const wall = LONG + 'To keep going, continue reading with a Times subscription and more. ' + LONG;
  assert.equal(isGarbageContent(wall).isGarbage, true);
});
