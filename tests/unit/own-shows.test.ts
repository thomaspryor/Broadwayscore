import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanOwnShow, findSameOwnShow, isOwnShowId, searchOwnShows, ownShowToDetail, ownShowToLookup, OWN_CATEGORY } from '../../src/lib/own-shows';
import { toSharedDiaryEntries } from '../../src/lib/shared-diary/select';
import { toSharedEntries } from '../../src/lib/shared-plans/select';
import { marketLabel } from '../../src/lib/diary-show-types';
import { bookabilityLabel } from '../../src/components/user/upcoming-cards';
import { isBroadwayHouseCandidate, seasonOpenings } from '../../src/lib/stats';

const ID = 'own-1b4e28ba-2fa1-41d2-883f-0016d3cca427';
const own = { id: ID, title: 'Our Town', venue: 'Northwood High', city: 'Chicago' };

test('only the exact own-<uuid> shape counts as a hand-added show', () => {
  assert.equal(isOwnShowId(ID), true);
  for (const id of ['own-shakespeare-2019', 'wicked-2003', `${ID}-x`, `x${ID}`, 'own-', ID.toUpperCase()]) {
    assert.equal(isOwnShowId(id), false, id);
  }
});

test('typed text is tidied, and a name is required', () => {
  assert.deepEqual(cleanOwnShow({ title: '  Our   Town ', venue: ' ', city: undefined }), { title: 'Our Town', venue: null, city: null });
  assert.equal(cleanOwnShow({ title: '   ', venue: 'X' }), null);
  assert.equal(cleanOwnShow({ title: 'x'.repeat(300) })?.title.length, 200);
});

test('the same name at the same place is one show; a different place is another', () => {
  assert.equal(findSameOwnShow([own], { title: 'our town', venue: 'Northwood high', city: 'chicago' }), own);
  assert.equal(findSameOwnShow([own], { title: 'Our Town', venue: null, city: null }), null);
});

test('share counts leave hand-added shows out, as the database does', () => {
  const diary = [{ show_id: ID, date_seen: '2026-01-01', rating: 5, review_text: 'secret' }, { show_id: 'wicked-2003', date_seen: '2026-01-02', rating: 4 }];
  assert.deepEqual(toSharedDiaryEntries(diary).map((e) => e.show_id), ['wicked-2003']);
  const plans = [{ show_id: ID, planned_date: '2027-01-01' }, { show_id: 'wicked-2003', planned_date: null }];
  assert.deepEqual(toSharedEntries(plans, []).map((e) => e.show_id), ['wicked-2003']);
});

test('no market, status or theater is claimed for a hand-added show', () => {
  const look = ownShowToLookup({ ...own, venue: 'Gershwin Theatre' });
  assert.equal(look.category, OWN_CATEGORY);
  assert.equal(marketLabel(ownShowToDetail(own).category, own.venue), '');
  assert.equal(bookabilityLabel(look), null, 'no Open or Closed badge');
  assert.equal(seasonOpenings([], [look], { seasonStart: '2026-05-25', today: '2026-12-29' }).total, 0);
  assert.equal(isBroadwayHouseCandidate(look.category), false, 'a typed "Gershwin Theatre" never ticks off the real one');
});

test('a hand-added show is found again by part of its name', () => {
  assert.deepEqual(searchOwnShows([own], ' our t').map((s) => s.id), [ID]);
  assert.deepEqual(searchOwnShows([own], 'o'), []);
  assert.deepEqual(searchOwnShows([own], 'Hamilton'), []);
});
