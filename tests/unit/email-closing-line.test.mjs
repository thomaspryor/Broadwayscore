// BRO-9928: every reader email that shows a newly opened show prints its closing date.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(import.meta.url);
const read = (p) => fs.readFileSync(path.join(REPO, p), 'utf8');
const { closingLine, closingLineHtml, CLOSING_COLOR } = require(path.join(REPO, 'scripts/lib/closing-line.js'));
const { buildBroadcastOpeningNightHtml } = require(path.join(REPO, 'scripts/lib/email-templates.js'));

const row = (extra) => ({ showTitle: 'Test Show', score: 80, reviewCount: 12, rave: 6, positive: 4, mixed: 2, negative: 0, showType: 'Play', venue: 'Test Theatre', category: 'off-broadway', showUrl: 'https://broadwayscorecard.com/show/x', ...extra });

test('closing line keeps the date on one line and is HTML safe', () => {
  assert.equal(closingLineHtml('Closes Jan 10, 2099'), 'Closes Jan&nbsp;10,&nbsp;2099');
});

test('opening-night email prints each show its own closing date, and nothing when unknown', () => {
  const html = buildBroadcastOpeningNightHtml([
    row({ closingDate: '2099-01-10' }),
    row({ closingDate: '2099-03-01', closingExtensions: [{ from: '2099-02-01', to: '2099-03-01' }] }),
    row({ closingDate: '2099-01-20', closingExtensions: [{ from: '2099-02-01', to: '2099-03-01' }] }),
    row({ closingDate: null }),
  ], null, 'broadway');
  assert.ok(html.includes('>Closes Jan&nbsp;10,&nbsp;2099<'));
  assert.ok(html.includes('>Extended through Mar&nbsp;1,&nbsp;2099<'));
  assert.ok(html.includes('>Closes Jan&nbsp;20,&nbsp;2099<'), 'a run cut short reads Closes');
  assert.equal(html.split(`color:${CLOSING_COLOR}`).length - 1, 3, 'no line for the show with no date');
  assert.ok(!/undefined|NaN|Invalid/.test(html));
});

test('opening-night email shows the date when type and venue are missing', () => {
  const html = buildBroadcastOpeningNightHtml([row({ showType: '', venue: '', closingDate: '2099-01-10' })], null, 'west-end');
  assert.ok(html.includes('>Closes Jan&nbsp;10,&nbsp;2099<'));
});

test('the opening-night sender hands the template the closing fields', () => {
  const src = read('scripts/send-opening-night-broadcast.js');
  for (const f of ['category', 'closingDate', 'closingExtensions', 'closingExtensionCount']) {
    assert.match(src, new RegExp(`\\n\\s+${f}: show\\.${f}`), f);
  }
});

// Class guard: a reader email that draws show cards must use the shared line.
test('every reader email with show cards uses the shared closing line', () => {
  for (const f of ['scripts/lib/show-updates-email.js', 'scripts/lib/email-templates.js', 'scripts/newsletter/generate.mjs']) {
    assert.match(read(f), /\bclosingLine\(/, `${f} must print the closing date through scripts/lib/closing-line.js`);
  }
});

test('closing line follows the date it is judged on (a past roundup re-renders the same)', () => {
  const show = { category: 'broadway', closingDate: '2026-12-27' };
  assert.equal(closingLine(show, [], new Date('2026-12-27T17:00:00Z')), 'Closes Dec 27, 2026');
  assert.equal(closingLine(show, [], new Date('2027-01-03T17:00:00Z')), 'Closed Dec 27, 2026');
});

test('roundup form drops the year only when the date is unmistakable', () => {
  const at = new Date('2026-12-27T17:00:00Z');
  const line = (closingDate) => closingLine({ category: 'broadway', closingDate }, [], at, { dropNearbyYear: true });
  assert.equal(line('2027-01-10'), 'Closes Jan 10');
  assert.equal(line('2028-01-10'), 'Closes Jan 10, 2028');
  assert.equal(line('2026-12-20'), 'Closed Dec 20');
});

test('a changed closing date refreshes an unsent draft, an unknown one does not', () => {
  const r = require(path.join(REPO, 'scripts/lib/broadcast-refresh.js'));
  const nums = (extra) => r.numbersFromEmailRows([{ showId: 'x', score: 60, reviewCount: 20, ...extra }]);
  assert.equal(r.numbersDiffer(nums({ closingDate: '2027-01-10' }), nums({ closingDate: '2027-02-14' })), true, 'extended');
  assert.equal(r.numbersDiffer(nums({ closingDate: null }), nums({ closingDate: '2027-02-14' })), true, 'announced');
  assert.equal(r.numbersDiffer(nums({ closingDate: '2027-01-10' }), nums({ closingDate: '2027-01-10' })), false);
  assert.equal(r.numbersDiffer(nums({}), nums({ closingDate: '2027-01-10' })), false, 'a draft stamped before this change');
  assert.match(r.draftUpdateSubject('Broadway', [{ showId: 'x', showTitle: 'X' }], nums({ closingDate: '2027-02-14' })), /X \(now 60\/100, 20 reviews, closes Feb 14, 2027\)/);
});
