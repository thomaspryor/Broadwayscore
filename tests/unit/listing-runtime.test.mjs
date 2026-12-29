// BRO-10182: stored runtimes are compared with the show's official listing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const L = require('../../scripts/lib/listing-runtime.js');
const { holdUncheckedLongRuntimes } = require('../../scripts/lib/runtime-check-guard.js');
const { candidateOf } = require('../../scripts/lib/long-runtime-settlement.js');
const today = '2026-12-29';

test('running times as the two sites write them', () => {
  const cases = {
    '1 hour and 50 minutes with no intermission': 110, '2 hours, with no intermission': 120, '90 minutes, no intermission': 90,
    '2 hours and 35 minutes, including one 15-minute intermission': 155, 'Approximately 2 hours and 30 minutes': 150, 'Two hours and a half': 150,
    '2h15 Genre Comedy': 135, '3hr 10mins Keep up to date': 190, '3h30, inc. interval': 210, '1h35, no interval': 95, '2h Keep up': 120,
    '2 hours 20 minutes': 140, '1 hour 15 minutes': 75, '2 hours 15-minute interval': 120,
  };
  for (const [t, want] of Object.entries(cases)) assert.equal(L.leadingMinutes(t), want, t);
  for (const t of ['TBC Genre Drama', '', 'Genre Musical 2h', '5 minutes']) assert.equal(L.leadingMinutes(t), null, t);
});

test('Playbill and Official London Theatre pages', () => {
  const pb = '<ul class="bsp-bio-primary-list"><li><span>Running Time:</span> 1 hour and 50&nbsp;minutes with no intermission</li><li><span>Opening:</span> 2h</li></ul>';
  assert.equal(L.playbillRuntime(pb), 110);
  assert.equal(L.playbillRuntime('<p>2 hours</p>'), null);
  const olt = '<h1>Heart &#038; Wall</h1><div>Closing <b>16/05/2026</b> Running Time</div><div>1h50 </div><div>Genre Play</div>';
  assert.deepEqual(L.oltShowPage(olt), { title: 'Heart & Wall', closing: '2026-05-16', minutes: 110, venues: [] });
});

test('a London page belongs to the run at its venue, or the one that closes the same day when it names none', () => {
  const shows = [{ id: 'a', title: 'Hamlet', venue: 'Almeida Theatre', closingDate: '2017-09-02' }, { id: 'b', title: 'Hamlet', venue: 'Dorfman', closingDate: '2025-05-10' }];
  const at = (closing, venues = []) => (L.matchLondonShow({ title: 'Hamlet', closing, venues }, shows) || {}).id;
  assert.equal(at('2025-05-17', ['dorfman-theatre']), 'b');
  assert.equal(at('2025-05-10'), 'b');
  assert.equal(at('2025-05-17'), undefined, 'no venue and another day: unsure');
  assert.equal(at('2025-05-10', ['kings-theatre']), undefined, 'another theatre playing the same title to the same day');
  assert.equal(at('2021-05-17', ['dorfman-theatre']), undefined);
  assert.equal(at(null), undefined);
  assert.equal(L.matchLondonShow({ title: 'Hamlet', closing: '2025-05-10', venues: [] }, [shows[1], { ...shows[1], id: 'c' }]), null, 'two matches: unsure');
  assert.equal(L.sameVenue("Wyndham's Theatre", ['wyndhams-theatre']), true);
  assert.equal(L.sameVenue('Noël Coward Theatre', ['noel-coward-theatre']), true);
});

test('missing is filled, close enough is left, different is held and the published value stays', () => {
  const at = { minutes: 110, url: 'https://playbill.com/production/redwood' };
  const empty = {};
  assert.equal(L.applyListingRuntime(empty, at, { today }), 'filled');
  assert.deepEqual(empty, { runtime: '1h 50m', runtimeSource: at.url });
  assert.equal(L.applyListingRuntime({ runtime: '1h 45m' }, at, { today }), 'agrees');
  const wrong = { id: 'redwood-2025', runtime: '2h 30m' };
  assert.equal(L.applyListingRuntime(wrong, at, { today }), 'held');
  assert.equal(wrong.runtime, '2h 30m');
  assert.deepEqual(wrong.runtimeHeld, { value: '1h 50m', heldAt: today, source: at.url });
  // The save guard keeps the hold, and the daily settler picks it up.
  holdUncheckedLongRuntimes([wrong], () => [{ id: 'redwood-2025', runtime: '2h 30m' }], { today, env: {} });
  assert.equal(wrong.runtimeHeld.value, '1h 50m');
  assert.deepEqual(candidateOf(wrong, { isVerifiedRuntime: () => false }), { value: '1h 50m', kind: 'held' });
  assert.equal(L.applyListingRuntime(wrong, at, { today }), 'waiting');
});

test('a value the models already ruled on is not raised again', () => {
  const at = { minutes: 150, url: 'https://playbill.com/x' };
  assert.equal(L.applyListingRuntime({ runtime: '2h 45m', runtimeCheck: { value: '2h 30m', done: true, result: 'dropped: not confirmed' } }, at, { today }), 'settled');
  assert.equal(L.applyListingRuntime({ runtime: '2h 45m', runtimeVerified: { runtime: '2h 45m', source: 'x' } }, at, { today }), 'settled');
});

test('the listing cannot confirm itself', () => {
  const urls = ['https://www.playbill.com/article/redwood', 'https://newyorktheater.me/redwood'];
  assert.deepEqual(L.independentUrls(urls, { value: '1h 50m', source: 'https://playbill.com/production/redwood' }), [urls[1]]);
  assert.deepEqual(L.independentUrls(urls, { value: '5h' }), urls);
});

test('only pages whose address names one of our shows are read', () => {
  const ok = L.londonPageFilter([{ title: "Abigail's Party" }, { title: 'The Lion King' }]);
  assert.equal(ok('https://officiallondontheatre.com/show/abigails-party-111431759/'), true);
  assert.equal(ok('https://officiallondontheatre.com/show/lion-king-12/'), true);
  assert.equal(ok('https://officiallondontheatre.com/show/10-nights-111431759/'), false);
  assert.equal(ok('https://officiallondontheatre.com/venue/x/'), false);
});

test('two listings that disagree are each ruled on once', () => {
  let show = { runtime: '2h', runtimeCheck: L.nextCheck(undefined, { value: '2h 30m', done: true }) };
  show = { runtime: '2h', runtimeCheck: L.nextCheck(show.runtimeCheck, { value: '1h 30m', done: true }) };
  for (const minutes of [150, 90]) assert.equal(L.applyListingRuntime(show, { minutes, url: 'https://x.com' }, { today }), 'settled', String(minutes));
  assert.equal(L.applyListingRuntime(show, { minutes: 180, url: 'https://x.com' }, { today }), 'held');
});

test('a ticket page does not undo a runtime confirmed after opening', () => {
  const show = { runtime: '1h 50m', openingDate: '2026-02-01', runtimeVerified: { runtime: '1h 50m', source: 'x', at: '2026-03-01T00:00:00Z' } };
  assert.equal(L.confirmedRuntimeStands(show), true);
  assert.equal(L.confirmedRuntimeStands({ ...show, openingDate: '2026-04-01' }), false, 'confirmed in previews: may still be cut');
  assert.equal(L.confirmedRuntimeStands({ ...show, runtime: '2h' }), false);
  assert.equal(L.confirmedRuntimeStands({ runtime: '2h' }), false);
});
