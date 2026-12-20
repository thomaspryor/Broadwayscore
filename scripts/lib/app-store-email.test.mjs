import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
const A = require('./app-store-email.js');
const T = require('./email-templates.js');
const W = require('./welcome-email.js');
const oc = { score: 77, reviewCount: 33, newReviewCount: 2, tier: 'Recommended', breakdown: { positive: 24, mixed: 7, negative: 2 } };
const show = (id, t) => ({ showTitle: t, score: 77, reviewCount: 33, newReviewCount: 0, breakdown: { positive: 24, mixed: 7, negative: 2 }, showUrl: `https://broadwayscorecard.com/show/${id}`, showId: id, imageUrl: null });

test('badge links to the App Store id in src/config/app-store.ts with UTMs, via a hosted PNG', () => {
  const id = /APP_STORE_ID = '(\d+)'/.exec(fs.readFileSync('src/config/app-store.ts', 'utf8'))[1];
  const html = A.buildAppStoreBadgeHtml('newsletter');
  assert.ok(html.includes(`apps.apple.com/us/app/broadway-scorecard/id${id}?utm_source=newsletter&amp;utm_medium=email&amp;utm_campaign=app_promo`));
  assert.ok(html.includes('https://broadwayscorecard.com/images/app/app-store-badge-email.png'));
  assert.ok(!/\.svg/.test(html), 'mail clients block SVG');
  assert.ok(fs.existsSync('public/images/app/app-store-badge-email.png'), 'hosted PNG must be committed');
});

test('every reader email template carries the App Store badge (class guard)', () => {
  const emails = {
    'follow update': T.buildOpeningNightHtml('Cloud 9', oc, [], 'https://broadwayscorecard.com/show/c', 'c', 'a@b.com', null, 'broadway'),
    'follow update (WE)': T.buildOpeningNightHtml('Cloud 9', oc, [], 'https://westendscorecard.com/show/c', 'c', 'a@b.com', null, 'west-end'),
    'opening-night broadcast': T.buildBroadcastOpeningNightHtml([show('a', 'Cloud 9')], null, 'broadway'),
    welcome: W.buildWelcomeEmailHtml({ displayName: 'Alex', email: 'a@b.com' }),
  };
  for (const [name, html] of Object.entries(emails)) assert.ok(html.includes('app-store-badge-email.png'), `${name} lost the badge`);
  for (const f of ['scripts/newsletter/generate.mjs', 'scripts/fantasy-weekly-email.js', 'scripts/money-monthly/render.js', 'scripts/lib/show-updates-email.js']) {
    assert.ok(fs.readFileSync(f, 'utf8').includes('buildAppStoreBadgeHtml('), `${f} lost the badge`);
  }
});

// Scan guard: any script that builds a full HTML email (DOCTYPE) with an unsubscribe/prefs footer must carry
// the badge or be listed here with the reason it is left out. A new reader template fails this until decided.
const NO_BADGE = {
  'scripts/lib/list-welcome.js': 'one-to-one note in Tom\'s voice (BRO-9313)',
  'scripts/lib/welcome-series-templates.js': 'getting-started notes in Tom\'s voice (BRO-9316)',
  'scripts/email/profitability-launch.mjs': 'one-off launch email, already sent',
  'scripts/send-btc-results.js': 'Beat the Critics results, one-off past event',
  'scripts/send-opening-digest.js': 'owner-only digest',
  'scripts/lib/email-templates.js': 'covered through its footer helpers (checked above)',
  'scripts/lib/app-store-email.js': 'the helper itself',
};
test('no reader email builder is left undecided', () => {
  const out = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = `${d}/${e.name}`;
    if (e.isDirectory()) { if (!['node_modules', 'fixtures'].includes(e.name)) walk(p); }
    else if (/\.(js|mjs)$/.test(e.name) && !/\.test\./.test(e.name)) out.push(p);
  } };
  walk('scripts');
  const undecided = out.filter((f) => {
    const s = fs.readFileSync(f, 'utf8');
    return /<!DOCTYPE html/i.test(s) && /unsubscribe|unfollow|Choose which emails/i.test(s)
      && !s.includes('buildAppStore') && !NO_BADGE[f];
  });
  assert.deepEqual(undecided, [], 'add the App Store badge or list the file in NO_BADGE with a reason');
});
