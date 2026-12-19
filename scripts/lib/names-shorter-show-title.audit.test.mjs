// LIVE-DATA-LANE: requires scripts/audit-show-review-gap.js, whose require graph reads data/shows.json directly (not via SHOWS_JSON_PATH); the assertions themselves run on the fixture below.
// BRO-9123: the gap audit's article slug gate must not take another same-category show's roundup.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { titleTokens } = require('./show-title-tokens.js');
const DRUNK = { id: 'drunk-christmas-carol-nyc-off-broadway-2026', title: 'Drunk Christmas Carol NYC', category: 'off-broadway', venue: 'The Ruby Theatre', previewsStartDate: '2026-11-12', openingDate: '2026-11-12', closingDate: '2027-01-03' };
const CAROL = { id: 'a-christmas-carol-off-broadway-2026', title: 'A Christmas Carol', category: 'off-broadway', venue: 'Perelman Performing Arts Center', openingDate: '2026-11-20', closingDate: '2026-12-31' };
process.on('exit', require('./shows-json-fixture.js').useShowsFixture([DRUNK, CAROL]));

test('end to end: the gap audit slug gate rejects the other show\'s roundup for Drunk Christmas Carol', () => {
  const audit = require('../audit-show-review-gap.js');
  const show = { id: 'drunk-christmas-carol-nyc-off-broadway-2026', title: 'Drunk Christmas Carol NYC', category: 'off-broadway', venue: 'The Ruby Theatre', openingDate: '2026-11-12' };
  const shows = [show, { id: 'a-christmas-carol-off-broadway-2026', title: 'A Christmas Carol', category: 'off-broadway', openingDate: '2026-11-20' }];
  const u = 'https://playbill.com/article/what-are-the-reviews-for-andy-karl-in-a-christmas-carol-off-broadway';
  assert.equal(audit.namesShorterShowTitleHref(u, show, titleTokens(show.title), shows), 'a-christmas-carol-off-broadway-2026');
});

test('fixture: urlMatchesShowTitle no longer takes the Andy Karl roundup for Drunk Christmas Carol', () => {
  const show = DRUNK;
  {
    const audit = require('../audit-show-review-gap.js');
    assert.equal(audit.urlMatchesShowTitle('https://playbill.com/article/what-are-the-reviews-for-andy-karl-in-a-christmas-carol-off-broadway', show, { context: 'article' }), false);
    // its own reviews still match, including a slug that names only its venue beside the shared words
    assert.equal(audit.urlMatchesShowTitle('https://example.com/drunk-christmas-carol-review/', show, { context: 'article' }), true);
    assert.equal(audit.urlMatchesShowTitle('https://example.com/christmas-carol-ruby-theatre-review/', show, { context: 'article' }), true);
    // a link inside a roundup already accepted for this show, and census hits, keep their own evidence paths
    const other = 'https://example.com/a-christmas-carol-review/';
    assert.equal(audit.urlMatchesShowTitle(other, show, { context: 'article' }), false);
    assert.equal(audit.urlMatchesShowTitle(other, show, { context: 'article-link' }), true);
    assert.equal(audit.urlMatchesShowTitle(other, show, { context: 'census' }), true);
  }
});
