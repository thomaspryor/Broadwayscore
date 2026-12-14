// BRO-9313: reader email audit (Dec 14 2026) found corporate copy in the
// critic-submission replies, a Profitability welcome with no link back,
// reversed welcome tracking tags and untagged show-follow emails. These pin
// the class: every reader email reads in Tom's voice and every link we own is
// tagged utm_medium=email.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const sub = require('./submission-decision.js');
const money = require('./money-welcome.js');
const welcome = require('./welcome-email.js');

const CORPORATE = [/™/, /Great news/i, /our database/i, /\bwe\b/i, /\bus\b/i, /—/];

function readerTexts() {
  const out = {
    approved: sub.approvedEmailText('https://x.com/r'),
    alreadyListed: sub.alreadyListedEmailText('https://x.com/r', 'https://broadwayscorecard.com/show/x'),
    alreadyListedNoLink: sub.alreadyListedEmailText('https://x.com/r', ''),
    money: money.buildWelcomeEmail({ email: 'a@example.org' }).text,
  };
  for (const kind of ['no-url', 'social-post', 'not-a-review-page', 'outside-market', 'untracked-outlet', 'other']) {
    out[`reject:${kind}`] = sub.rejectEmailText(kind, 'https://x.com/r');
  }
  return out;
}

test('reader emails use Tom\'s voice: first person, no ™, no "Great news", no "our database", no em dashes', () => {
  for (const [name, text] of Object.entries(readerTexts())) {
    for (const re of CORPORATE) assert.doesNotMatch(text, re, `${name} matches ${re}`);
  }
});

test('Profitability welcome links back to the scorecard, tagged, and names the product in the subject', () => {
  const m = money.buildWelcomeEmail({ email: 'a@example.org' });
  assert.match(m.text, /https:\/\/broadwayscorecard\.com\/biz\?[^\s]*utm_medium=email/);
  assert.match(m.subject, /Profitability Scorecard/);
});

test('account welcome tags its link with utm_medium=email (not reversed)', () => {
  const { html, text } = welcome.buildWelcomeEmail({ displayName: 'Sam Smith', email: 'a@example.org' });
  for (const body of [html, text]) {
    assert.match(body, /utm_medium=email/);
    assert.doesNotMatch(body, /utm_medium=welcome|utm_source=email/);
  }
});

test('show-follow emails run through applyUtm', async () => {
  // The weekly show updates email (BRO-9318) is built in show-updates-email.js;
  // check the built links, not the source text.
  const { buildShowUpdatesEmail } = (await import('./show-updates-email.js')).default;
  const show = { id: 'x-2026', title: 'X', slug: 'x-2026', category: 'broadway', status: 'open' };
  const { html } = buildShowUpdatesEmail([{ show, changes: [{ type: 'new-reviews', count: 1, message: '1 new critic review' }], source: 'follow', score: 80 }],
    { email: 'reader@example.com', settingsUrl: 'https://broadwayscorecard.com/email-settings', unfollowUrlFor: () => 'https://broadwayscorecard.com/unfollow' });
  const showLinks = [...html.matchAll(/href="(https:\/\/broadwayscorecard\.com\/show\/[^"]+)"/g)].map(m => m[1]);
  assert.ok(showLinks.length > 0, 'the email links to the show page');
  for (const u of showLinks) assert.match(u, /utm_source=show_updates/);
});

test('sign-in code subject starts with the code', async () => {
  const { SUBJECT } = await import('../apply-supabase-email-auth.mjs');
  assert.match(SUBJECT, /^\{\{ \.Token \}\}/);
});
