// BRO-10282: none of our 47 running North American tours had a cast. The cast job never covered
// tours, and refused every tour page because a tour has no theater to match. Their Tours To You page
// (stored on each tour) prints the company; these tests hold the reader and the daily pass to that.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
const require = createRequire(import.meta.url);
const { tourCastFromHtml, tourCastUrl, tourCastDue, tourCastChanged, isOtherCompany, cleanTourRole } = require('../../scripts/lib/tour-cast.js');
const { castFromKnownPages, processShow } = require('../../scripts/backfill-cast-web.js');
const { validateCastPageContext } = require('../../scripts/lib/cast-extraction-guards.js');

const NOW = new Date('2026-12-29T00:00:00Z');
const page = (body, { season = '2026-2027', fold } = {}) => `
  <div class="elementor-tab-title">${season}</div><div class="elementor-tab-title">Past Seasons</div>
  ${fold ? `<div class="elementor-toggle-item"><div class="elementor-tab-title">${fold}</div>` : ''}
  <div class="elementor-tab-content"><p>Mary Bond (Producer note)</p>
  <p>While we make every effort to keep an accurate listing of personnel, changes can be made.</p>${body}</div>${fold ? '</div>' : ''}`;
const names = (html) => tourCastFromHtml(html, { now: NOW }).map((m) => (m.role ? `${m.name}=${m.role}` : m.name));

test('reads biographies, whatever tag and pronoun style the page uses', () => {
  assert.deepEqual(names(page(`
    <p><strong>JESSIE DAVIDSON</strong> (<em>Elphaba</em>) is excited. Regional: <b>Someone Else</b> (Nobody).</p>
    <p><strong>GABBY SAMONE (Dorothy) (she/her)</strong> is a vocalist.</p>
    <div><b>ZACHARY KELLER </b>(<i>Jacob Jankowski</i>)<b> </b>is honored.</div>
    <p><b>DREW</b> <b>McVETY *</b> (Doctor Dillamond) Broadway: Newsies.</p>
    <p><b>TJ LAMANDO</b> (Mr. Green) is happy.</p>`)),
  ['Jessie Davidson=Elphaba', 'Gabby Samone=Dorothy', 'Zachary Keller=Jacob Jankowski', 'Drew McVety=Doctor Dillamond', 'TJ Lamando=Mr. Green']);
});

test('reads a one-paragraph principal cast and leaves out standbys', () => {
  assert.deepEqual(names(page('<p><strong>Principal Cast:</strong> <b>Peter Hargrave</b> (Scar), <b>Nick Cordileone</b> (Timon) and <b>Wiliam John Austin</b> (Standby Scar, &amp; Pumbaa).</p>')),
    ['Peter Hargrave=Scar', 'Nick Cordileone=Timon']);
});

test('ensemble stays, swings and the creative team go, dates in a role go', () => {
  assert.deepEqual(names(page(`<p><b>ANNA LEEDS</b> (Ensemble, u/s Elphaba) x</p><p><b>BORIS RAE</b> (Swing, Dance Captain) x</p>
    <p><b>CYRIL FOX</b> (Director) x</p><p><b>DEBRA KAYE</b> (Mary’s Husband: 11/3/26 – 1/17/27) x</p>`)),
  ['Anna Leeds', 'Debra Kaye=Mary’s Husband']);
  assert.equal(cleanTourRole('Peanut, Dance Captain'), 'Peanut');
  assert.equal(cleanTourRole('Asst. Stage Manager'), null);
});

test('a past season, or a page still on last season, gives nothing', () => {
  const body = '<p><strong>DON STEPHENSON</strong> (<em>Doc Brown</em>). Broadway.</p>';
  assert.deepEqual(names(page(body, { fold: '2024-2025' })), []);
  assert.deepEqual(names(page(body, { season: '2024-2025' })), []);
  assert.deepEqual(names(page('<p><em>Coming Soon</em></p>')), []);
  assert.deepEqual(names(''), []);
});

const tour = { id: 'wicked-tour-2021', title: 'Wicked', category: 'tour', status: 'open', venue: 'North American Tour', openingDate: '2021-08-03', tourScheduleSlug: 'wicked' };

test('the daily pass reads every running tour, again each day, but never over a hand-made list', () => {
  const ours = { source: 'web-search', sourceUrl: tourCastUrl(tour), currentCast: [{ name: 'A B' }] };
  assert.equal(tourCastDue(tour, null), true);
  assert.equal(tourCastDue({ ...tour, status: 'upcoming' }, null), true);
  assert.equal(tourCastDue(tour, ours), true);
  assert.equal(tourCastDue(tour, { ...ours, source: 'manual-verified' }), false);
  assert.equal(tourCastDue(tour, { ...ours, sourceUrl: 'https://hamiltonmusical.com/us-tour/cast/' }), false);
  assert.equal(tourCastDue({ ...tour, status: 'closed' }, null), false);
  assert.equal(tourCastDue({ ...tour, category: 'broadway' }, null), false);
  assert.match(readFileSync(new URL('../../scripts/backfill-cast-web.js', import.meta.url), 'utf8'), /shows\.filter\(s => \(?tourCastDue\(s, readCastFile\(s\.id\)\)/);
});

test('a refresh is written only when the company moved, never when most of it vanished', () => {
  const file = { currentCast: ['A', 'B', 'C', 'D'].map((name) => ({ name, role: name })) };
  const cast = (...n) => n.map((name) => ({ name, role: name }));
  assert.equal(tourCastChanged(file, cast('D', 'C', 'B', 'A')), false);
  assert.equal(tourCastChanged(file, cast('A', 'B', 'C', 'E')), true);
  assert.equal(tourCastChanged(file, cast('A')), false);
  assert.equal(tourCastChanged(null, cast('A')), true);
});

test("the Broadway company is never written as the tour's", () => {
  const bway = { id: 'wicked-2003', title: 'Wicked', category: 'broadway' };
  const files = { 'wicked-2003': { openingNightCast: [{ name: 'Idina Menzel' }], currentCast: ['X Y', 'Z W', 'Q R'].map((name) => ({ name })) } };
  const list = (...n) => n.map((name) => ({ name }));
  assert.equal(isOtherCompany(tour, list('X Y', 'Z W', 'New One'), [tour, bway], (id) => files[id]), true);
  assert.equal(isOtherCompany(tour, list('X Y', 'New Two', 'New One'), [tour, bway], (id) => files[id]), false);
});

test('an on-sale tour with no cast is read from its stored page without asking a model', async () => {
  const season = `${new Date().getUTCFullYear() - (new Date().getUTCMonth() < 5 ? 1 : 0)}`;
  const html = page('<p><b>JESSIE DAVIDSON</b> (Elphaba) x</p>', { season: `${season}-${Number(season) + 1}` });
  const services = { fetchHtml: async (u) => (u === tourCastUrl(tour) ? html : null), askForCast: async () => assert.fail('no model needed') };
  const r = await processShow({ ...tour, status: 'upcoming' }, [tour], { directOnly: true, castFromKnownPages: (s, all) => castFromKnownPages(s, all, services) });
  assert.deepEqual(r.cast.map((m) => m.name), ['Jessie Davidson']);
  assert.equal(r.sourceUrl, tourCastUrl(tour));
});

test('the web search accepts a tour page and refuses a UK tour or an undated one', () => {
  const ok = (t, url) => validateCastPageContext(t, tour, [], { url }).ok;
  assert.equal(ok('Wicked North American tour cast 2026', 'https://playbill.com/x'), true);
  assert.equal(ok('Wicked UK tour cast 2026', 'https://whatsonstage.com/x'), false);
  assert.equal(ok('Wicked national tour cast', 'https://playbill.com/x'), false);
  assert.equal(ok('Wicked on Broadway cast 2026', 'https://playbill.com/x'), false);
});
