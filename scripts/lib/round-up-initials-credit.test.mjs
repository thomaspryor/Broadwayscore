// BRO-10226: a Sunday Times round-up item is credited to the initials that end
// it, and only that item is quotable. Text below is invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { timesRoundUpItem } = require('./times-round-up.js');
const { isolateMultiShowSection, applySectionCritic } = require('./multi-show-section-extract.js');
const { quoteOutsideTargetSection } = require('./pull-quote-guards.js');

const URL_ = 'https://www.thetimes.com/culture/article/theatre-reviews-example';
const PAGE = [
  'Lantern Harbour Donmar Warehouse, London WC2 ★★★★',
  '',
  'A first paragraph about the lantern show.',
  '',
  'Its second paragraph praises the sound design. MS',
  '',
  'A new play about a shipwreck, with no heading of its own, rewards patience. DJ',
  '',
  'Copper Orchard Savoy, London WC2 ★★★',
  '',
  'The orchard musical has a sagging middle. TWH',
  '',
  'The Glass Ferry Old Vic, London SE1 ★★',
  '',
  'The ferry drifts for three long hours. ZQ',
].join('\n');

test('an item runs from its heading to the first initials, and names that writer', () => {
  const item = timesRoundUpItem(URL_, PAGE, 'Lantern Harbour');
  assert.equal(item.criticName, 'Maxie Szalwinska');
  assert.match(item.text, /sound design\. MS$/);
  assert.doesNotMatch(item.text, /shipwreck|orchard/);
  assert.equal(timesRoundUpItem(URL_, PAGE, 'Copper Orchard').criticName, 'Thomas W Hodgkinson');
});

test('unknown initials are never credited to the page byline', () => {
  const data = { criticName: 'Patricia Nicol' };
  const iso = isolateMultiShowSection(URL_, PAGE, 'The Glass Ferry');
  assert.equal(applySectionCritic(data, URL_, iso).criticName, 'Unknown');
  assert.equal(data.criticName, 'Unknown');
});

test('a manual credit stays', () => {
  const data = { criticName: 'Someone Else', criticNameManual: true };
  applySectionCritic(data, URL_, isolateMultiShowSection(URL_, PAGE, 'Lantern Harbour'));
  assert.equal(data.criticName, 'Someone Else');
});

test('a show without its own heading row, another site or a single review keeps the page', () => {
  assert.equal(isolateMultiShowSection(URL_, PAGE, 'Shipwreck').action, 'not-multi-show');
  assert.equal(timesRoundUpItem('https://example.com/x', PAGE, 'Lantern Harbour'), null);
  assert.equal(timesRoundUpItem(URL_, 'Lantern Harbour Donmar, London ★★★★\nGood. MS', 'Lantern Harbour'), null);
});

test("another item's sentence is not this show's quote", () => {
  const data = { url: URL_, fullText: PAGE, showTitle: 'Lantern Harbour' };
  assert.equal(quoteOutsideTargetSection('The orchard musical has a sagging middle.', data), true);
  assert.equal(quoteOutsideTargetSection('Its second paragraph praises the sound design.', data), false);
});
