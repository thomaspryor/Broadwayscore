// BRO-10460 / RULE21: serialization must not turn an extension into a final closing.
// All show inputs are fixtures; source reads below check that callers preserve the field.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const { require: tsxRequire } = require('tsx/cjs/api');
const { pickWantShows, welcomeClosesLabel } = tsxRequire('../../src/lib/welcome-onboarding.ts', import.meta.url);
const { hasFinalClosingDate } = require('../../scripts/lib/closing-line');
const { newsFor } = require('../../scripts/send-welcome-series');
const { getClosingExtensionCount } = require('../../src/lib/closing-extensions');
const read = (file) => readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
const end = '2027-02-28';
const extension = { announcedAt: '2026-12-01', from: '2027-01-24', to: end, source: 'press' };
const fixtures = [
  { id: 'ordinary', closingDate: end },
  { id: 'first-extension', closingDate: end, closingExtensions: [extension] },
  { id: 'repeated', closingDate: end, closingExtensionCount: 2 },
  { id: 'final-extension', closingDate: end, closingExtensions: [{ ...extension, isFinal: true }] },
  { id: 'cut-short', closingDate: '2027-02-21', closingExtensions: [extension] },
];

test('welcome picker and poster label retain effective counts, including final and shortened runs', () => {
  const rows = pickWantShows(fixtures.map(s => ({
    ...s, title: s.id, slug: s.id, status: 'open', category: 'broadway',
    images: { poster: '/fixture.png' }, reviewCount: 20, score: 80,
    closingExtensionCount: getClosingExtensionCount(s),
  })), '2027-02-01');
  assert.equal(rows.length, fixtures.length);
  for (const s of rows) {
    const count = getClosingExtensionCount(fixtures.find(f => f.id === s.id));
    assert.equal(s.closingExtensionCount, count);
    assert.match(welcomeClosesLabel(s.closingDate, s.closingExtensionCount), count ? /^Extended through / : /^Closes /);
  }
});

test('closing notifications exclude extensions but retain genuine final dates', () => {
  assert.equal(hasFinalClosingDate({}), false);
  assert.deepEqual(fixtures.filter(hasFinalClosingDate).map(s => s.id), ['ordinary', 'final-extension', 'cut-short']);
  const catalog = { byId: Object.fromEntries(fixtures.map(s => [s.id, {
    id: s.id, title: s.id, closing: s.closingDate, closingExtensionCount: getClosingExtensionCount(s),
  }])) };
  const news = newsFor(fixtures.map(s => s.id), catalog, '2026-01-01', new Date('2027-02-01T12:00:00Z'));
  assert.deepEqual(news.map(n => n.show.id), ['ordinary', 'final-extension', 'cut-short']);
});

test('welcome route, UI and email catalog carry the count to their actual readers', () => {
  assert.ok(/closingExtensionCount:\s*s\.closingExtensionCount/.test(read('src/app/welcome-shows.json/route.ts')));
  assert.ok(/welcomeClosesLabel\(show\.closingDate, show\.closingExtensionCount\)/.test(read('src/components/onboarding/WelcomeSheet.tsx')));
  assert.ok(/closingExtensionCount:\s*s\.closingExtensionCount/.test(read('scripts/send-welcome-series.js')));
});

test('weekly roundup closing sections and writer facts use the final-date rule', () => {
  const source = read('scripts/newsletter/generate.mjs');
  for (const name of ['announcedClosingsSection', 'closingSection', 'buildSubjectFacts']) {
    const start = source.indexOf(`function ${name}(`);
    assert.ok(start >= 0, name);
    const end = source.indexOf('\nfunction ', start + 1);
    const body = source.slice(start, end < 0 ? undefined : end);
    assert.ok(body.includes('hasFinalClosingDate('), `${name} must not call an extension a final performance`);
  }
});

test('BRO-10460: the welcome poster label wraps, so the extension date is never cut off', () => {
  assert.match(welcomeClosesLabel('2027-02-28', 2), /^Extended through Feb 28 \(2nd ext\.\)$/);
  assert.doesNotMatch(read('src/components/onboarding/WelcomeSheet.tsx'), /truncate">\{closes\}/);
});
