import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const { SOURCE, keepsAppCast, isClosedCastGap, castConfirmedByReviews, castFileFromApp } = createRequire(import.meta.url)('./cast-from-app.js');

const m = (name, role) => ({ name, role });
const show = (extra = {}) => ({ id: 'x-regional-2026', status: 'closed', category: 'regional', cast: [m('Ann Lee', 'Audrey'), m('José Ruiz', 'Performer'), m('Bo Oak', 'Orin')], ...extra });

test('only a closed show with an app cast and nothing on its page', () => {
  assert.equal(isClosedCastGap(show(), null), true);
  assert.equal(isClosedCastGap(show(), { source: 'web-search', openingNightCast: [], currentCast: null }), true);
  assert.equal(isClosedCastGap(show({ status: 'open' }), null), false);
  assert.equal(isClosedCastGap(show({ cast: [] }), null), false);
  assert.equal(isClosedCastGap(show(), { openingNightCast: [m('Z Z')] }), false);
});

test('only names the reviews print reach the page, and placeholder roles are dropped', () => {
  assert.deepEqual(castConfirmedByReviews(show(), ['Ann Lee’s Audrey shines.', 'Jose Ruiz is a hoot']), [m('Ann Lee', 'Audrey'), { name: 'José Ruiz' }]);
});

test("another production's cast stays off", () => {
  assert.equal(castConfirmedByReviews(show(), ['Ann Lee is good; the rest are new to us.', 'Joann Leeds']), null);
  assert.equal(castConfirmedByReviews(show(), []), null);
});

test('a single name needs two reviews, and a writer with no part is not cast', () => {
  const solo = show({ cast: [m('Ann Lee', 'unknown')] });
  assert.equal(castConfirmedByReviews(solo, ['Ann Lee']), null);
  assert.deepEqual(castConfirmedByReviews(solo, ['Ann Lee', 'with Ann Lee.']), [{ name: 'Ann Lee' }]);
  assert.equal(castConfirmedByReviews({ ...solo, creativeTeam: [m('Ann Lee', 'Director')] }, ['Ann Lee', 'Ann Lee']), null);
  const own = { ...solo, cast: [m('Ann Lee', 'Performer')], creativeTeam: [m('Ann Lee', 'Playwright')] };
  assert.deepEqual(castConfirmedByReviews(own, ['Ann Lee', 'Ann Lee']), [{ name: 'Ann Lee' }], 'a writer listed as performing is cast');
  assert.deepEqual(castConfirmedByReviews({ ...own, cast: [m('Ann Lee', 'Performer/Co-Writer')] }, ['Ann Lee', 'Ann Lee']), [{ name: 'Ann Lee' }]);
  assert.equal(castConfirmedByReviews({ ...own, cast: [m('Ann Lee', 'Director and Choreographer')] }, ['Ann Lee', 'Ann Lee']), null);
});

test('a character listed as playing itself is not a performer', () => {
  const zero = show({ cast: [m('Mrs. Zero', 'Mrs. Zero'), m('Ann Lee', 'Daisy')] });
  assert.deepEqual(castConfirmedByReviews(zero, ['Ann Lee and Mrs. Zero', 'Ann Lee']), [m('Ann Lee', 'Daisy')]);
  const selves = show({ cast: [m('Ann Lee', 'Ann Lee'), m('Bo Oak', 'Bo Oak')] });
  assert.equal(castConfirmedByReviews(selves, ['Ann Lee and Bo Oak']).length, 2);
});

test('a person listed for three parts counts once', () => {
  const three = show({ cast: [m('Ann Lee', 'A'), m('Ann Lee', 'B'), m('Ann Lee', 'C'), m('Bo Oak', 'D')] });
  assert.equal(castConfirmedByReviews(three, ['Ann Lee and Bo Oak']).length, 2);
});

test('Broadway is left to IBDB, and our own file follows a corrected app cast', () => {
  assert.equal(isClosedCastGap(show({ category: 'broadway' }), null), false);
  assert.equal(isClosedCastGap(show(), { source: SOURCE, openingNightCast: [m('Z Z')] }), true);
});

test('job-type roles are blanked, as the wrong-cast gate on main requires', () => {
  const cast = castConfirmedByReviews(show({ cast: [m('Ann Lee', 'Ensemble'), m('Bo Oak', 'Swing')] }), ['Ann Lee, Bo Oak']);
  assert.equal(cast.length, 2);
  assert.equal(cast.some((c) => c.role), false);
});

test('the daily job runs it with the reviews to read, and the app keeps its fuller list', () => {
  const file = castFileFromApp(show(), [m('A B')]);
  assert.equal(file.openingNightCast.length, 1);
  const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
  const yml = read('../../.github/workflows/backfill-cast-web.yml');
  assert.ok(yml.indexOf('checkout-review-texts') > 0 && yml.indexOf('checkout-review-texts') < yml.indexOf('node scripts/fill-closed-cast-from-app.js'));
  assert.ok(yml.indexOf('node scripts/fill-closed-cast-from-app.js') < yml.indexOf('id: git-check'));
  assert.equal(keepsAppCast(file, show()), true);
  assert.equal(keepsAppCast(file, show({ cast: [] })), false);
  assert.equal(keepsAppCast({ ...file, source: 'web-search' }, show()), false);
  assert.match(read('../enrich-cast-from-files.js'), /if \(keepsAppCast\(castData, show\)\) continue;/);
});
