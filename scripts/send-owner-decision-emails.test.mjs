// BRO-9392: the daily inbox reviewer found card ids, file paths, script names and internal system
// names ("lane", "Codex", "GitHub Actions") in owner decision emails. The owner is not technical.
// Synthetic fixture only. Every email kind the sender builds is checked on its visible text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { buildDecisionEmail, buildRoundupEmail, buildBacklogEmail, scrubJargon } = require('./lib/owner-decision-email.js');

const secret = 'test-secret';
const QUESTION = 'Should we slow down how fast changes reach the site (BRO-1234) to cut GitHub Actions volume?';
const DESC = [
  `DECISION NEEDED: ${QUESTION}`,
  'In plain words: The Codex lane reruns CI on every PR. See [BRO-1234](https://linear.app/example/issue/BRO-1234/x) and scripts/fake-widget-sync.js for details.',
  'Why this is your call: It trades speed for cost, see card BRO-1235 and `fake-config.yml`.',
  'Option A: Batch deploys. Upside: fewer runs (run `node scripts/fake-widget-sync.js`). Downside: slower, per BRO-1236.',
  'Option B: Keep as is. Upside: fastest. Downside: costs more.',
  'My recommendation: A because the worker lane is idle most hours.',
  'Default: Option B stays.',
].join('\n');
const decision = { identifier: 'BRO-9999', title: 'Cut everyday GitHub Actions volume (BRO-1234)', url: 'https://linear.app/example/issue/BRO-9999/x', question: QUESTION };

// What the owner reads: tags and link addresses removed.
const visible = (html) => html.replace(/<style[\s\S]*?<\/style>/g, ' ').replace(/<[^>]*>/g, ' ').replace(/&amp;/g, '&');
const JARGON = [/\bBRO-\d+/i, /\b[\w-]+\.(?:js|mjs|ts|yml|json|md)\b/i, /\bscripts\//i, /\bCodex\b/, /GitHub Actions/i, /`/, /\bnode --/];
const clean = (label, text) => { for (const re of JARGON) assert.doesNotMatch(text, re, `${label} shows jargon ${re}: ${text.match(re)}`); };

test('decision email body shows no card ids, paths, script names or system names', () => {
  const { subject, html } = buildDecisionEmail({ decision, description: DESC, secret, now: 0 });
  clean('subject', subject);
  clean('body', visible(html));
  assert.match(html, /\/api\/owner-decision\?t=/, 'answer buttons are still there');
});

test('roundup and backlog emails show no jargon either', () => {
  const d = [{ ...decision }, { ...decision, identifier: 'BRO-9998' }, { ...decision, identifier: 'BRO-9997' }];
  clean('roundup', visible(buildRoundupEmail({ decisions: d, secret, now: 0 }).html));
  clean('backlog', visible(buildBacklogEmail({ decisions: d, secret, now: 0 }).html));
});

test('a task email shows no jargon', () => {
  const task = DESC.replace(/Option A:.*\nOption B:.*\n/, '') + '\nOwner step 1: Open scripts/fake-widget-sync.js in the Codex lane (BRO-1237).\nOwner step 2: Tap Done.';
  clean('task', visible(buildDecisionEmail({ decision, description: task, secret, now: 0 }).html));
});

test('scrubJargon keeps the plain sentence readable', () => {
  assert.equal(scrubJargon('Recommendation: A for BRO-6213.'), 'Recommendation: A.');
  assert.equal(scrubJargon('Do the two rounds (BRO-6213 compact tab order, BRO-6176 ideas) built?'), 'Do the two rounds (compact tab order, ideas) built?');
  assert.equal(scrubJargon('Ordinary text with no jargon stays put.'), 'Ordinary text with no jargon stays put.');
});

test('scrubJargon leaves product names, domains and ordinary sentences alone', () => {
  for (const t of ['Use node 20 or later for the show', 'Next.js or Node.js?', 'See broadwayscorecard.com/shows.json', 'Lanes Hotel is booked', 'Hire a PR firm; is the CI green? Pick the lane. Turn it on.']) assert.equal(scrubJargon(t), t);
  assert.equal(scrubJargon('BRO-5'), 'A related item', 'a text that was only an id keeps a stand-in');
  assert.equal(scrubJargon('the Codex runner (see BRO-12) runs `node scripts/x.js --a`'), 'the automated helper runner runs');
  assert.equal(scrubJargon('Open scripts/fake-widget-sync.js and remove it'), 'Open the file and remove it');
});
