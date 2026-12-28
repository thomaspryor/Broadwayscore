// BRO-4398: the retire-show plan action. Requires the real module and the
// real retireId against a scratch registry (CLAUDE.md §15).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { applyRetireShow, remainingReviewCount } = require('./retire-show-action.js');
const { retireId, unretireId, loadRetiredIds, matchesRetired } = require('./retired-show-ids.js');
const { mergeRetiredRecords } = require('./merge-retired-ids.js');

const none = () => 0;
const row = (id, title, extra = {}) => ({ id, title, venue: 'Kiln Theatre', category: 'off-west-end', status: 'announced', provisional: true, ...extra });

function scratch() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'retire-show-'));
  const paths = { listPath: path.join(dir, 'retired-show-ids.json'), archivePath: path.join(dir, 'deleted-shows.json') };
  return { paths, retire: (id, opts) => retireId(id, { ...opts, ...paths }) };
}

test('retires a provisional row: registry + archive written, row removed, title+venue blocked on request', () => {
  const { paths, retire } = scratch();
  const shows = [row('sense-and-sensibility-off-west-end-2026', 'Sense And Sensibility'), row('nine-night-off-west-end-2026', 'Nine Night')];
  const r = applyRetireShow(shows, { id: 'sense-and-sensibility-off-west-end-2026', expectTitle: 'Sense And Sensibility', reason: 'Kiln cinema screening, not a production', blockTitleVenue: true }, { retire, reviewCount: none });
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual(shows.map(s => s.id), ['nine-night-off-west-end-2026']);
  const entries = loadRetiredIds({ listPath: paths.listPath });
  assert.equal(entries.length, 1);
  assert.ok(matchesRetired({ id: 'other-id', title: 'Sense And Sensibility', venue: 'Kiln Theatre' }, entries), 'title+venue block fires under another id');
  assert.equal(JSON.parse(fs.readFileSync(paths.archivePath, 'utf8'))[0].title, 'Sense And Sensibility');
});

test('refuses: wrong title, non-provisional row, missing reason, unknown id, already retired — nothing removed', () => {
  const { retire } = scratch();
  const shows = [row('a-off-west-end-2026', 'A'), row('b-off-west-end-2026', 'B', { provisional: false })];
  const cases = [
    [{ id: 'a-off-west-end-2026', expectTitle: 'Not A', reason: 'x' }, /plan expected/],
    [{ id: 'b-off-west-end-2026', expectTitle: 'B', reason: 'x' }, /only provisional/],
    [{ id: 'a-off-west-end-2026', expectTitle: 'A', reason: ' ' }, /reason is required/],
    [{ id: 'zzz', expectTitle: 'A', reason: 'x' }, /no show with id/],
    [{ id: 'a-off-west-end-2026', reason: 'x' }, /expectTitle is required/],
  ];
  for (const [action, re] of cases) {
    const r = applyRetireShow(shows, action, { retire, reviewCount: none });
    assert.equal(r.ok, false);
    assert.match(r.reason, re);
  }
  assert.equal(shows.length, 2);
  assert.equal(applyRetireShow(shows, { id: 'a-off-west-end-2026', expectTitle: 'A', reason: 'x' }, { retire, reviewCount: none }).ok, true);
  shows.push(row('a-off-west-end-2026', 'A'));
  const again = applyRetireShow(shows, { id: 'a-off-west-end-2026', expectTitle: 'A', reason: 'x' }, { retire, reviewCount: none });
  assert.equal(again.ok, false);
  assert.match(again.reason, /already retired/);
  assert.equal(shows.length, 2, 'the row stays when the registry refuses');
});

test('unretireId reverts a retirement in both files (the save-failure rollback)', () => {
  const { paths, retire } = scratch();
  retire('x-off-west-end-2026', { reason: 'r', archivedRow: row('x-off-west-end-2026', 'X') });
  retire('y-off-west-end-2026', { reason: 'r', archivedRow: row('y-off-west-end-2026', 'Y') });
  assert.equal(unretireId('x-off-west-end-2026', paths), true);
  assert.deepEqual(loadRetiredIds({ listPath: paths.listPath }).map(e => e.id), ['y-off-west-end-2026']);
  assert.deepEqual(JSON.parse(fs.readFileSync(paths.archivePath, 'utf8')).map(e => e.id), ['y-off-west-end-2026']);
  assert.equal(unretireId('x-off-west-end-2026', paths), false);
});

test('mergeRetiredRecords: union by id, ours first, nothing dropped on a push race', () => {
  const { merged, stats } = mergeRetiredRecords([{ id: 'a' }, { id: 'b', reason: 'ours' }], [{ id: 'b', reason: 'remote' }, { id: 'c' }]);
  assert.deepEqual(merged.map(e => e.id), ['a', 'b', 'c']);
  assert.equal(merged[1].reason, 'ours');
  assert.equal(stats.added, 1);
});

test('duplicateOf: a non-provisional duplicate with no reviews at the same house retires id-only; anything else refuses', () => {
  const { retire, paths } = scratch();
  const kept = { id: 'death-note-the-musical-west-end-2026', title: 'Death Note: The Musical', venue: 'Barbican Centre', market: 'west-end', previewsStartDate: '2026-07-30', openingDate: '2026-08-11', closingDate: '2027-05-15' };
  const dup = { id: 'death-note-the-musical-west-end-2027', title: 'Death Note The Musical', venue: 'Barbican Theatre', market: 'west-end', previewsStartDate: '2027-03-23', closingDate: '2027-05-15' };
  const base = { id: dup.id, expectTitle: dup.title, reason: 'duplicate of the 2026 row', duplicateOf: kept.id };
  const cases = [
    [{ ...base, blockTitleVenue: true }, none, /id-only/],
    [{ ...base, duplicateOf: 'nope' }, none, /not in shows.json/],
    [{ ...base, duplicateOf: dup.id }, none, /another show id/],
    [base, () => 3, /3 review/],
    [base, undefined, /review count unavailable/],
  ];
  for (const [action, reviewCount, re] of cases) {
    const shows = [{ ...kept }, { ...dup }];
    const r = applyRetireShow(shows, action, { retire, reviewCount });
    assert.equal(r.ok, false, String(re));
    assert.match(r.reason, re);
    assert.equal(shows.length, 2);
  }
  const otherHouse = [{ ...kept, venue: 'Almeida Theatre' }, { ...dup }];
  assert.match(applyRetireShow(otherHouse, base, { retire, reviewCount: none }).reason, /same house/);
  const prefixHouse = [{ ...kept, venue: 'Lyric Theatre' }, { ...dup, venue: 'Lyric Hammersmith' }];
  assert.match(applyRetireShow(prefixHouse, base, { retire, reviewCount: none }).reason, /same house/, 'Lyric Theatre is not Lyric Hammersmith');
  const revival = [{ ...kept, closingDate: '2026-12-01' }, { ...dup }];
  assert.match(applyRetireShow(revival, base, { retire, reviewCount: none }).reason, /revival or return run/);
  const otherMarket = [{ ...kept, market: 'broadway' }, { ...dup }];
  assert.match(applyRetireShow(otherMarket, base, { retire, reviewCount: none }).reason, /market/);
  const shows = [{ ...kept }, { ...dup }];
  const ok = applyRetireShow(shows, base, { retire, reviewCount: none });
  assert.equal(ok.ok, true, ok.reason);
  assert.deepEqual(shows.map(s => s.id), [kept.id]);
  const entry = loadRetiredIds({ listPath: paths.listPath }).find(e => e.id === dup.id);
  assert.deepEqual([entry.title, entry.venue], [null, null]);
  // A strict title subset at the same house passes ("860" in "Billy Crystal 860",
  // BRO-5014); an unrelated title at the same house still refuses.
  const bc = { id: 'billy-crystal-860-2026', title: 'Billy Crystal 860', venue: 'Imperial Theatre', market: 'broadway', previewsStartDate: '2026-10-01', openingDate: '2026-10-21', closingDate: '2027-01-03' };
  const t860 = { id: '860-2026', title: '860', venue: 'Imperial Theatre', market: 'broadway', previewsStartDate: '2026-10-21' };
  const retire860 = { id: t860.id, expectTitle: '860', reason: 'duplicate', duplicateOf: bc.id };
  const unrelated = [{ ...bc, title: 'Moulin Rouge!' }, { ...t860 }];
  assert.match(applyRetireShow(unrelated, retire860, { retire, reviewCount: none }).reason, /does not match/);
  const subsetShows = [{ ...bc }, { ...t860 }];
  const sub = applyRetireShow(subsetShows, retire860, { retire, reviewCount: none });
  assert.equal(sub.ok, true, sub.reason);
  assert.deepEqual(subsetShows.map(s => s.id), [bc.id]);
  // Without duplicateOf, a non-provisional row still refuses.
  assert.match(applyRetireShow([{ ...dup }], { id: dup.id, expectTitle: dup.title, reason: 'x' }, { retire, reviewCount: none }).reason, /only provisional/);
});

test('nonProduction: a non-provisional announced row with no reviews retires with an evidence URL; anything else refuses (BRO-4449/BRO-4505)', () => {
  const { retire, paths } = scratch();
  const film = row('the-stranger-2-off-west-end-2026', 'The Stranger 2', { provisional: undefined });
  const base = { id: film.id, expectTitle: film.title, reason: 'Kiln cinema screening, not a stage production', nonProduction: true, evidenceUrl: 'https://kilntheatre.com/whats-on/the-stranger-2/', blockTitleVenue: true };
  const cases = [
    [{ ...base, evidenceUrl: undefined }, {}, none, /evidenceUrl/],
    [{ ...base, evidenceUrl: 'http://kilntheatre.com/x' }, {}, none, /evidenceUrl/],
    [{ ...base, nonProduction: 'yes' }, {}, none, /must be true/],
    [{ ...base, duplicateOf: 'other-show' }, {}, none, /exclusive/],
    [base, { status: 'open' }, none, /announced\/upcoming/],
    [base, { status: 'previews', openingDate: '2026-10-01' }, none, /announced\/upcoming|real run/],
    [base, { status: 'previews', previewsStartDate: '2021-05-31' }, () => 1, /1 review/],
    // A real show in its first weeks of previews has no opening date and no reviews yet.
    [base, { status: 'previews', previewsStartDate: new Date(Date.now() - 5 * 864e5).toISOString().slice(0, 10) }, none, /days ago/],
    [base, { status: 'previews', previewsStartDate: undefined }, none, /no previewsStartDate/],
    [base, { status: 'previews', openingDate: '', previewsStartDate: '2021-05-31' }, () => 3, /3 review/],
    [base, { status: 'closed' }, none, /announced\/upcoming/],
    [base, { openingDate: '2026-10-01' }, none, /real run/],
    [base, { openingDate: '2099-01-01' }, none, /real run/],
    [{ ...base, outOfTier: true }, { openingDate: '2026-10-01' }, none, /real run/],
    [{ ...base, outOfTier: 'yes' }, { openingDate: '2099-01-01' }, none, /outOfTier must be true/],
    [{ ...base, outOfTier: true }, { openingDate: '2099-01-01', previewsStartDate: '2026-01-01' }, none, /previews started/],
    [base, {}, () => 2, /2 review/],
    [base, {}, undefined, /review count unavailable/],
  ];
  for (const [action, extra, reviewCount, re] of cases) {
    const shows = [{ ...film, ...extra }];
    const r = applyRetireShow(shows, action, { retire, reviewCount });
    assert.equal(r.ok, false, String(re));
    assert.match(r.reason, re);
    assert.equal(shows.length, 1);
  }
  // Without nonProduction a non-provisional row still refuses.
  const plain = applyRetireShow([{ ...film }], { id: film.id, expectTitle: film.title, reason: 'x' }, { retire, reviewCount: none });
  assert.match(plain.reason, /only provisional/);
  const shows = [{ ...film }, row('keep-me-2026', 'Keep Me')];
  const ok = applyRetireShow(shows, base, { retire, reviewCount: none });
  assert.equal(ok.ok, true, ok.reason);
  assert.deepEqual(shows.map(s => s.id), ['keep-me-2026']);
  const entry = loadRetiredIds({ listPath: paths.listPath }).find(e => e.id === film.id);
  assert.match(entry.reason, /evidence: https:\/\/kilntheatre\.com/);
  assert.ok(matchesRetired({ id: 'the-stranger-2-off-west-end-2027', title: 'The Stranger 2', venue: 'Kiln Theatre' }, loadRetiredIds({ listPath: paths.listPath })), 'title+venue block keeps it from returning');
});

// BRO-5557: the Il Cimento duplicate was retired 2026-10-13 and re-minted under the same id;
// retire-show refuses a second retirement, so reMinted removes just the row.
test('reMinted removes a re-added row whose id the registry already holds, and nothing else', () => {
  const { paths, retire } = scratch();
  const base = row('x-off-west-end-2026', 'X');
  const held = (id) => loadRetiredIds({ listPath: paths.listPath }).some((e) => e.id === id);
  assert.equal(applyRetireShow([structuredClone(base)], { id: base.id, expectTitle: 'X', reason: 'first retirement' }, { retire, reviewCount: none }).ok, true);
  const shows = [structuredClone(base), row('keep-off-west-end-2026', 'Keep')];
  const plain = applyRetireShow(shows, { id: base.id, expectTitle: 'X', reason: 'again' }, { retire, reviewCount: none });
  assert.equal(plain.ok, false);
  assert.match(plain.reason, /already retired/);
  const r = applyRetireShow(shows, { id: base.id, expectTitle: 'X', reason: 'row came back', reMinted: true }, { retire, isRetired: held, reviewCount: none });
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual(shows.map((s) => s.id), ['keep-off-west-end-2026']);
  assert.equal(loadRetiredIds({ listPath: paths.listPath }).length, 1, 'the registry is not written twice');
});

test('reMinted refuses an id the registry does not hold, a non-provisional row, or a non-true flag', () => {
  const { paths } = scratch();
  const held = (id) => loadRetiredIds({ listPath: paths.listPath }).some((e) => e.id === id);
  const shows = [row('y-off-west-end-2026', 'Y'), row('z-off-west-end-2026', 'Z', { provisional: false })];
  assert.match(applyRetireShow(shows, { id: 'y-off-west-end-2026', expectTitle: 'Y', reason: 'r', reMinted: true }, { isRetired: held, reviewCount: none }).reason, /does not hold/);
  assert.match(applyRetireShow(shows, { id: 'z-off-west-end-2026', expectTitle: 'Z', reason: 'r', reMinted: true }, { isRetired: () => true, reviewCount: none }).reason, /only provisional/);
  assert.match(applyRetireShow(shows, { id: 'y-off-west-end-2026', expectTitle: 'Y', reason: 'r', reMinted: 'yes' }, { isRetired: () => true, reviewCount: none }).reason, /reMinted must be true/);
  assert.equal(shows.length, 2);
});

test('reMinted with blockTitleVenue is refused: a re-minted row needs no new title+venue block', () => {
  const shows = [row('q-off-west-end-2026', 'Q')];
  const r = applyRetireShow(shows, { id: 'q-off-west-end-2026', expectTitle: 'Q', reason: 'r', reMinted: true, blockTitleVenue: true }, { isRetired: () => true, reviewCount: none });
  assert.equal(r.ok, false);
  assert.match(r.reason, /blockTitleVenue/);
  assert.equal(shows.length, 1);
});

test('duplicateOf: an undated stub sharing the kept row\'s ticket listing retires and its old slug/id become aliases (BRO-5797)', () => {
  const { retire } = scratch();
  const tt = 'https://www.todaytix.com/nyc/shows/44453-amaze-magic';
  const kept = { id: 'amaze-magic-off-broadway-2025', slug: 'amaze-magic-off-broadway', title: 'AMAZE Magic', venue: 'New World Stages', market: 'broadway', openingDate: '2025-08-13', previewsStartDate: '2025-07-20', closingDate: '2027-01-31', todaytixId: 44453, ticketLinks: [{ platform: 'TodayTix', url: tt }] };
  const stub = { id: 'amaze-off-broadway-2026', slug: 'amaze-off-broadway', title: 'AMAZE', venue: 'New World Stages', market: 'broadway', openingDate: null, previewsStartDate: null, closingDate: '2027-01-31', ticketLinks: [{ platform: 'TodayTix', url: tt }] };
  const action = { id: stub.id, expectTitle: 'AMAZE', reason: 'duplicate stub', duplicateOf: kept.id };
  // No shared listing: an undated single-word title is still refused.
  const noTicket = [{ ...kept }, { ...stub, ticketLinks: [] }];
  assert.equal(applyRetireShow(noTicket, action, { retire, reviewCount: none }).ok, false);
  // A recycled listing id under an unrelated title is not a duplicate.
  const recycled = [{ ...kept }, { ...stub, title: 'Something Else' }];
  assert.match(applyRetireShow(recycled, { ...action, expectTitle: 'Something Else' }, { retire, reviewCount: none }).reason, /does not match/);
  // An undated stub with no closing date, a closed kept run, or an announced stub is not proven the same run.
  for (const [k, st] of [[{}, { closingDate: null }], [{ status: 'closed' }, {}], [{}, { status: 'announced' }]]) {
    const sh = [{ ...kept, ...k }, { ...stub, ...st }];
    assert.equal(applyRetireShow(sh, action, { retire, reviewCount: none }).ok, false);
    assert.equal(sh.length, 2);
    assert.equal(sh[0].aliases, undefined);
  }
  // Stub outlasting the kept run is a different run.
  const longer = [{ ...kept }, { ...stub, closingDate: '2027-06-01' }];
  assert.match(applyRetireShow(longer, action, { retire, reviewCount: none }).reason, /revival or return run/);
  const shows = [{ ...kept }, { ...stub }];
  const r = applyRetireShow(shows, action, { retire, reviewCount: none });
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual(shows.map(s => s.id), [kept.id]);
  assert.deepEqual(shows[0].aliases, ['amaze-off-broadway-2026', 'amaze-off-broadway']);
  const withAlias = [{ ...kept, aliases: ['old-slug'] }, { ...stub }];
  assert.equal(applyRetireShow(withAlias, action, { retire: scratch().retire, reviewCount: none }).ok, true);
  assert.deepEqual(withAlias[0].aliases, ['old-slug', 'amaze-off-broadway-2026', 'amaze-off-broadway']);
});

test('duplicateOf + evidenceUrl: a differently-titled undated stray of the same open run retires; anything weaker refuses (BRO-5706)', () => {
  const kept = { id: 'angels-bone-west-end-2026', slug: 'angels-bone-west-end', title: "Angel's Bone", venue: 'London Coliseum', market: 'west-end', status: 'open', openingDate: '2026-10-17', previewsStartDate: '2026-10-16', closingDate: '2026-10-31' };
  const stray = { id: 'angel-bones-english-national-opera-west-end-2026', title: 'Angel Bones - English National Opera', venue: 'London Coliseum', market: 'west-end', status: 'announced', openingDate: null, previewsStartDate: null, closingDate: '2026-10-31', type: 'special' };
  const ev = 'https://www.eno.org/whats-on/angels-bone/';
  const action = { id: stray.id, expectTitle: stray.title, reason: 'stray ENO listing of the same run', duplicateOf: kept.id, evidenceUrl: ev };
  const refused = (sh, a = action, rc = none) => { const r = applyRetireShow(sh, a, { retire: scratch().retire, reviewCount: rc }); assert.equal(r.ok, false); assert.equal(sh.length, 2); return r.reason; };
  assert.match(refused([{ ...kept }, { ...stray }], { ...action, evidenceUrl: undefined }), /does not match/);
  assert.match(refused([{ ...kept }, { ...stray }], { ...action, evidenceUrl: 'http://x.org/a' }), /does not match/);
  assert.match(refused([{ ...kept }, { ...stray, closingDate: '2026-11-07' }]), /does not match/);
  assert.match(refused([{ ...kept }, { ...stray, openingDate: '2026-10-17' }]), /does not match/);
  assert.match(refused([{ ...kept }, { ...stray, status: 'open' }]), /does not match/);
  assert.match(refused([{ ...kept, status: 'announced' }, { ...stray }]), /does not match/);
  assert.match(refused([{ ...kept }, { ...stray, venue: 'Sadler\'s Wells' }]), /not the same house/);
  assert.match(refused([{ ...kept }, { ...stray }], action, () => 2), /review/);
  // Rep house: another opera closing the same day shares no title word, so it refuses.
  assert.match(refused([{ ...kept }, { ...stray, title: 'The Magic Flute' }], { ...action, expectTitle: 'The Magic Flute' }), /does not match/);
  // A shared house/company word alone is not a shared title word.
  assert.match(refused([{ ...kept, title: 'Threepenny Opera' }, { ...stray, title: 'Gala - English National Opera' }], { ...action, expectTitle: 'Gala - English National Opera' }), /does not match/);
  const shows = [{ ...kept }, { ...stray }];
  const r = applyRetireShow(shows, action, { retire: scratch().retire, reviewCount: none });
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual(shows.map(s => s.id), [kept.id]);
  assert.deepEqual(shows[0].aliases, [stray.id]);
});

// BRO-5897: a provisional row with collected reviews is refused like a duplicate (ANON's NYT + Vulture
// were stranded in the retired folder because this path skipped the check).
test('provisional retire refuses a row that still has reviews, or when the count is unavailable', () => {
  const { paths, retire } = scratch();
  const shows = [row('anon-off-broadway-2026', 'Anon')];
  const action = { id: 'anon-off-broadway-2026', expectTitle: 'Anon', reason: 'duplicate' };
  const stranded = applyRetireShow(shows, action, { retire, reviewCount: () => 2 });
  assert.equal(stranded.ok, false);
  assert.match(stranded.reason, /has 2 review\(s\): move or delete/);
  assert.match(applyRetireShow(shows, action, { retire }).reason, /review count unavailable/);
  assert.equal(shows.length, 1);
  assert.equal(loadRetiredIds({ listPath: paths.listPath }).length, 0, 'registry untouched on refusal');
  assert.equal(applyRetireShow(shows, action, { retire, reviewCount: none }).ok, true);
});

test('reMinted on a provisional row that still has reviews is refused (removing the row would strand them again)', () => {
  const { paths, retire } = scratch();
  const shows = [row('r-off-west-end-2026', 'R')];
  retire('r-off-west-end-2026', { reason: 'first', archivedRow: shows[0] });
  const r = applyRetireShow(shows, { id: 'r-off-west-end-2026', expectTitle: 'R', reason: 'again', reMinted: true }, { retire, isRetired: () => true, reviewCount: () => 1 });
  assert.equal(r.ok, false);
  assert.match(r.reason, /has 1 review/);
  assert.equal(shows.length, 1);
  assert.equal(loadRetiredIds({ listPath: paths.listPath }).length, 1);
});

test('BRO-6481: an "@ building" venue tail and a single-letter room tail are the same house', () => {
  const row = (id, title, venue) => ({ id, title, venue, status: 'closed', previewsStartDate: '2026-01-08', openingDate: '2026-01-12', closingDate: '2026-02-22' });
  const opts = { retire: () => ({ ok: true }), now: '2026-10-28', reviewCount: () => 0, isRetired: () => false };
  const gb = [row('gb-full', 'Going Bacharach: The Songs of an Icon', 'The Marjorie S. Deane Little Theater'),
    row('gb', 'GOING BACHARACH', 'Marjorie S. Deane Little Theater @ The West Side Y')];
  assert.equal(applyRetireShow(gb, { type: 'retire-show', id: 'gb', expectTitle: 'GOING BACHARACH', duplicateOf: 'gb-full', reason: 'test dup' }, opts).ok, true);
  const clara = [row('clara-full', 'Clara: Sex, Love and Classical Music', '59E59 Theaters Theater B'),
    row('clara', 'Clara: Sex, Love and Classical', '59E59 Theaters')];
  assert.equal(applyRetireShow(clara, { type: 'retire-show', id: 'clara', expectTitle: 'Clara: Sex, Love and Classical', duplicateOf: 'clara-full', reason: 'test dup' }, opts).ok, true);
  // A different house that merely starts the same is still refused.
  const park = [row('p1', 'Hamlet: The Play', 'Park Avenue Armory'), row('p2', 'Hamlet', 'Park')];
  assert.equal(applyRetireShow(park, { type: 'retire-show', id: 'p2', expectTitle: 'Hamlet', duplicateOf: 'p1', reason: 'test dup' }, opts).ok, false);
});

test('outOfTier: an upcoming row with a future scheduled opening date retires (BRO-6531)', () => {
  const { retire } = scratch();
  const r0 = row('peter-panto-off-broadway-2026', 'Peter Panto', { provisional: undefined, status: 'upcoming', openingDate: '2026-11-21' });
  const shows = [r0];
  const action = { id: r0.id, expectTitle: r0.title, reason: 'Off-Off-Broadway, no such tier', nonProduction: true, outOfTier: true, evidenceUrl: 'https://www.tdf.org/shows/23550/peter-panto/' };
  const r = applyRetireShow(shows, action, { retire, reviewCount: none, now: new Date('2026-10-31T00:00:00Z') });
  assert.equal(r.ok, true, r.reason);
  assert.equal(shows.length, 0);
});

test('BRO-7080: a parenthesised stage name is a room of the same house (Begin Again replay)', () => {
  const row = (id, venue, extra = {}) => ({ id, title: 'Begin Again', venue, category: 'regional', status: 'closed', ...extra });
  const opts = { retire: () => ({ ok: true }), now: '2026-11-07', reviewCount: () => 0, isRetired: () => false };
  const shows = [
    row('ba', 'The Old Globe (Donald and Darlene Shiley Stage), San Diego, CA', { previewsStartDate: '2026-09-06', closingDate: '2026-10-18', provisional: true }),
    row('ba-old', 'The Old Globe, San Diego, CA', { openingDate: '2026-09-18' }),
  ];
  assert.equal(applyRetireShow(shows, { type: 'retire-show', id: 'ba-old', expectTitle: 'Begin Again', duplicateOf: 'ba', reason: 'test dup' }, opts).ok, true);
  // A different house in another parenthetical-free name still refuses.
  const other = [row('a', 'The Old Globe (Donald and Darlene Shiley Stage), San Diego, CA', { previewsStartDate: '2026-09-06', closingDate: '2026-10-18' }),
    row('b', 'La Jolla Playhouse, San Diego, CA', { openingDate: '2026-09-18' })];
  assert.equal(applyRetireShow(other, { type: 'retire-show', id: 'b', expectTitle: 'Begin Again', duplicateOf: 'a', reason: 'test dup' }, opts).ok, false);
});

test('BRO-7080: rows whose file this plan moved away do not block the duplicate retire; anything left does', () => {
  const rows = [{ showId: 'old', outletId: 'a' }, { showId: 'old', outletId: 'b' }, { showId: 'kept', outletId: 'a' }];
  const moved = ['old/a--x.json', 'old/b--unknown.json'];
  assert.equal(remainingReviewCount({ showId: 'old', scoredRows: rows, textFiles: [], removedPaths: moved }), 0);
  // One file left behind, or a row with no moved file, still counts.
  assert.equal(remainingReviewCount({ showId: 'old', scoredRows: rows, textFiles: ['c--y.json'], removedPaths: moved }), 1);
  assert.equal(remainingReviewCount({ showId: 'old', scoredRows: rows, textFiles: [], removedPaths: ['old/a--x.json'] }), 1);
  // A move out of a different folder never discounts this show's rows.
  assert.equal(remainingReviewCount({ showId: 'old', scoredRows: rows, textFiles: [], removedPaths: ['kept/a--x.json', 'kept/b--y.json'] }), 2);
  // No moves: the plain count (back-compat).
  assert.equal(remainingReviewCount({ showId: 'old', scoredRows: rows }), 2);
});

test('BRO-7080: a second row of a moved outlet with no file of its own still blocks the retire', () => {
  const rows = [{ showId: 'old', outletId: 'a' }, { showId: 'old', outletId: 'a' }];
  assert.equal(remainingReviewCount({ showId: 'old', scoredRows: rows, textFiles: [], removedPaths: ['old/a--x.json'] }), 1);
  assert.equal(remainingReviewCount({ showId: 'old', scoredRows: rows, textFiles: [], removedPaths: ['old/a--x.json', 'old/a--y.json'] }), 0);
});

test('nonProduction: a previews row with no openingDate (an open-ended attraction) retires with evidence and zero reviews (BRO-7080)', () => {
  const { retire } = scratch();
  const shrek = row('shreks-adventure-london-standard-entry-off-west-end-2026', "Shrek's Adventure! London Standard Entry", { provisional: undefined, status: 'previews', openingDate: null, previewsStartDate: '2021-05-31', venue: 'County Hall' });
  const action = { id: shrek.id, expectTitle: shrek.title, reason: 'walk-through attraction, not a stage production', nonProduction: true, evidenceUrl: 'https://www.todaytix.com/london/shows/22835' };
  const shows = [{ ...shrek }, row('keep-me-2026', 'Keep Me')];
  const r = applyRetireShow(shows, action, { retire, reviewCount: none });
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual(shows.map(s => s.id), ['keep-me-2026']);
});

test('duplicateOf: a city-finder row dated days before the kept press night retires; other drift refuses (BRO-6854)', () => {
  const { retire } = scratch();
  const kept = { id: 'rhinoceros-boston-2026', title: 'Rhinoceros', venue: 'Huntington Theatre', market: 'boston', status: 'open', provisional: true, previewsStartDate: '2026-08-14', openingDate: '2026-08-21' };
  const dup = { id: 'rhinoceros-regional-2026', title: 'Rhinoceros', venue: 'Huntington Theatre', market: 'boston', status: 'closed', discoverySource: 'cityfinder-boston', openingDate: '2026-08-11' };
  const act = { id: dup.id, expectTitle: dup.title, reason: 'finder duplicate', duplicateOf: kept.id };
  const run = (k, d) => { const shows = [{ ...k }, { ...d }]; return [applyRetireShow(shows, act, { retire, reviewCount: none }), shows]; };
  const [ok, shows] = run(kept, dup);
  assert.equal(ok.ok, true, ok.reason);
  assert.deepEqual(shows.map(s => s.id), [kept.id]);
  // Not a finder row: still a revival/return run.
  assert.match(run(kept, { ...dup, discoverySource: 'manual' })[0].reason, /revival or return run/);
  // Too far before the kept run (a different, earlier production).
  assert.match(run(kept, { ...dup, openingDate: '2026-06-01' })[0].reason, /revival or return run/);
  // Finder row that carries its own previews or outlasts the kept run.
  assert.match(run(kept, { ...dup, previewsStartDate: '2026-08-05' })[0].reason, /revival or return run/);
  assert.match(run({ ...kept, closingDate: '2026-09-01' }, { ...dup, closingDate: '2026-10-01' })[0].reason, /revival or return run/);
  // Any closing date on the finder row (before or after the kept run) refuses.
  assert.match(run(kept, { ...dup, closingDate: '2026-09-20' })[0].reason, /revival or return run/);
  assert.match(run(kept, { ...dup, closingDate: 'TBA' })[0].reason, /revival or return run/);
  // Reviews still block it.
  assert.match(applyRetireShow([{ ...kept }, { ...dup }], act, { retire, reviewCount: () => 2 }).reason, /2 review/);
});

// BRO-8467: regionalNonProduction. Real rows from the San Diego / Boston audit; the reviewCount stub is the plan's
// remaining count after its review-file-op deletes.
const hubRow = (id, title, venue, extra = {}) => ({ id, title, venue, category: 'regional', market: 'regional', localOnly: true, status: 'closed', discoverySource: 'cityfinder-san-diego', openingDate: '2026-06-29', closingDate: '2026-07-19', ...extra });
const ev = 'https://onstageplayhouse.org/mission-statement/';

test('BRO-8467: a closed non-professional hub row retires once its reviews are gone', () => {
  const { retire } = scratch();
  const shows = [hubRow('isaacs-eye-regional-2026', "Isaac's Eye", 'OnStage Playhouse, Chula Vista, CA')];
  const r = applyRetireShow(shows, { id: 'isaacs-eye-regional-2026', expectTitle: "Isaac's Eye", reason: 'volunteer company', regionalNonProduction: true, kind: 'non-professional', evidenceUrl: ev }, { retire, reviewCount: none });
  assert.equal(r.ok, true, r.reason);
  assert.equal(shows.length, 0);
});

test('BRO-8467: refusals (pro company, reviews left, bad kind, not regional, event/wrong-year checks, exclusivity)', () => {
  const { retire } = scratch();
  const base = { regionalNonProduction: true, reason: 'x', evidenceUrl: ev };
  const cases = [
    // Sullivan Rep self-describes as professional (pro:true): never retirable as non-professional.
    [hubRow('m-regional-2026', 'Merrily We Roll Along', 'Sullivan Rep, Dedham, MA', { discoverySource: 'cityfinder-boston' }), { ...base, kind: 'non-professional' }, none, /pro:true/],
    [hubRow('o-regional-2026', 'Mensa', 'OnStage Playhouse, Chula Vista, CA'), { ...base, kind: 'non-professional' }, () => 4, /4 review/],
    [hubRow('o-regional-2026', 'Mensa', 'OnStage Playhouse, Chula Vista, CA'), { ...base, kind: 'because' }, none, /kind must be/],
    [hubRow('o-regional-2026', 'Mensa', 'Unknown Black Box, Chula Vista, CA'), { ...base, kind: 'non-professional' }, none, /matches no allowlisted company/],
    [hubRow('o-regional-2026', 'Mensa', 'OnStage Playhouse, Chula Vista, CA', { market: 'broadway' }), { ...base, kind: 'non-professional' }, none, /regional hub row/],
    [hubRow('o-regional-2026', 'Mensa', 'OnStage Playhouse, Chula Vista, CA', { discoverySource: 'manual' }), { ...base, kind: 'non-professional' }, none, /not a city-finder/],
    [hubRow('o-regional-2026', 'Hamlet', 'North Coast Repertory Theatre, Solana Beach, CA'), { ...base, kind: 'not-a-production' }, none, /neither a one-night/],
    [hubRow('o-regional-2026', 'Hamlet', 'ArtsEmerson, Boston, MA', { status: 'closed' }), { ...base, kind: 'wrong-year' }, none, /never-opened/],
    [hubRow('o-regional-2026', 'Mensa', 'OnStage Playhouse, Chula Vista, CA'), { ...base, kind: 'non-professional', evidenceUrl: 'http://x.test/a' }, none, /evidenceUrl/],
    [hubRow('o-regional-2026', 'Mensa', 'OnStage Playhouse, Chula Vista, CA'), { ...base, kind: 'non-professional', duplicateOf: 'z' }, none, /exclusive/],
  ];
  for (const [r0, action, rc, re] of cases) {
    const shows = [r0];
    const r = applyRetireShow(shows, { id: r0.id, expectTitle: r0.title, ...action }, { retire, reviewCount: rc });
    assert.equal(r.ok, false, `${r0.title}: ${JSON.stringify(action)}`);
    assert.match(r.reason, re);
    assert.equal(shows.length, 1);
  }
});

test('BRO-8467: a closed-flag row with a future opening date retires as wrong-year; the Sunshine Brooks venue maps to the non-pro company', () => {
  const { retire } = scratch();
  const k = hubRow('life-and-times-of-michael-k-regional-2027', 'Life and Times of Michael K', 'ArtsEmerson, Boston, MA', { status: 'closed', openingDate: '2027-01-31', discoverySource: 'cityfinder-boston' });
  const shows = [k];
  const r = applyRetireShow(shows, { id: k.id, expectTitle: k.title, reason: 'x', regionalNonProduction: true, kind: 'wrong-year', evidenceUrl: 'https://artsemerson.org/2025/01' }, { retire, reviewCount: none, now: '2026-11-29' });
  assert.equal(r.ok, true, r.reason);
  const c = hubRow('carrie-the-musical-regional-2026', 'Carrie: The Musical', 'Sunshine Brooks Theatre, Oceanside, CA', { discoverySource: 'bww-local-reviews' });
  const s2 = [c];
  assert.equal(applyRetireShow(s2, { id: c.id, expectTitle: c.title, reason: 'x', regionalNonProduction: true, kind: 'non-professional', evidenceUrl: ev }, { retire, reviewCount: none }).ok, true);
});

test('BRO-8467: a one-night event and a never-opened wrong-year row retire', () => {
  const { retire } = scratch();
  const t = hubRow('ted-talks-and-talks-regional-2026', 'Ted Talks and Talks', 'North Coast Repertory Theatre, Solana Beach, CA');
  const k = hubRow('life-and-times-of-michael-k-regional-2027', 'Life and Times of Michael K', 'ArtsEmerson, Boston, MA', { status: 'upcoming', discoverySource: 'cityfinder-boston' });
  const shows = [t, k];
  assert.equal(applyRetireShow(shows, { id: t.id, expectTitle: t.title, reason: 'x', regionalNonProduction: true, kind: 'not-a-production', evidenceUrl: ev }, { retire, reviewCount: none }).ok, true);
  assert.equal(applyRetireShow(shows, { id: k.id, expectTitle: k.title, reason: 'x', regionalNonProduction: true, kind: 'wrong-year', evidenceUrl: 'https://artsemerson.org/2025/01' }, { retire, reviewCount: none }).ok, true);
  assert.equal(shows.length, 0);
});

// BRO-8683: London twin rows. Word-order venue variants, a renamed house and a bare undated stray.
const twin = (id, title, venue, extra = {}) => ({ id, title, venue, market: 'west-end', category: 'off-west-end', status: 'upcoming', ...extra });
const dupAction = (r, kept, extra = {}) => ({ id: r.id, expectTitle: r.title, reason: 'twin row', duplicateOf: kept.id, ...extra });

test('duplicateOf: "Haymarket, Theatre Royal" is "Theatre Royal Haymarket" (word order is formatting)', () => {
  const { retire } = scratch();
  const kept = twin('little-dancer-a-new-musical-west-end-2027', 'Little Dancer: A New Musical', 'Theatre Royal Haymarket', { previewsStartDate: '2027-02-15', closingDate: '2027-03-27' });
  const dup = twin('little-dancer-off-west-end-2027', 'Little Dancer', 'Haymarket, Theatre Royal', { previewsStartDate: '2027-02-15', closingDate: '2027-03-27' });
  const shows = [kept, dup];
  const r = applyRetireShow(shows, dupAction(dup, kept), { retire, reviewCount: none });
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual(kept.aliases, ['little-dancer-off-west-end-2027']);
});

test('duplicateOf: Shaftesbury Theatre and its renamed Judi Dench Theatre are one house; a different house still refuses', () => {
  const { retire } = scratch();
  const kept = twin('the-notebook-off-west-end-2027', 'The Notebook', 'Judi Dench Theatre', { previewsStartDate: '2027-03-10', openingDate: '2027-04-13' });
  const dup = twin('the-notebook-a-new-musical-west-end-2027', 'The Notebook – A New Musical', 'Shaftesbury Theatre', { previewsStartDate: '2027-03-10', closingDate: '2027-12-11' });
  const other = twin('the-notebook-a-new-musical-west-end-2027', 'The Notebook – A New Musical', 'Apollo Theatre', { previewsStartDate: '2027-03-10' });
  assert.equal(applyRetireShow([kept, { ...dup }], dupAction(dup, kept), { retire, reviewCount: none }).ok, true);
  const refused = applyRetireShow([kept, other], dupAction(other, kept), { retire, reviewCount: none });
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /not the same house/);
});

test('duplicateOf + evidenceUrl: a bare undated stray (no dates, no ticket link) of a dated open run retires; dated, linked or closing-date-less kept refuse', () => {
  const ev = 'https://www.todaytix.com/london/shows/47411-feeling-afraid-as-if-something-terrible-is-going-to-happen';
  const kept = () => twin('feeling-afraid-as-if-something-terrible-is-going-to-happen-off-west-end-2026', 'Feeling Afraid As If Something Terrible Is Going To Happen', 'The Other Palace - Main Theatre', { status: 'open', openingDate: '2026-11-27', previewsStartDate: '2026-11-19', closingDate: '2027-01-10', todaytixId: 47411 });
  const stray = (extra = {}) => twin('feeling-afraid-off-west-end-2026', 'Feeling Afraid', 'The Other Palace', { status: 'announced', ...extra });
  const go = (k, s, evidenceUrl = ev) => applyRetireShow([k, s], dupAction(s, k, { evidenceUrl }), { retire: scratch().retire, reviewCount: none });
  assert.equal(go(kept(), stray()).ok, true);
  assert.equal(go(kept(), stray({ closingDate: '2027-02-01' })).ok, false, 'a stray with its own different closing date is a run of its own');
  assert.equal(go(kept(), stray({ ticketLinks: [{ platform: 'TodayTix', url: 'https://x.example/1' }] })).ok, false);
  assert.equal(go({ ...kept(), closingDate: null }, stray()).ok, false);
  assert.equal(go(kept(), stray(), null).ok, false, 'no evidenceUrl, no retire');
  assert.equal(go(kept(), stray(), 'https://example.com/anything').ok, false, 'evidence must be the kept listing');
  assert.equal(go(kept(), stray({ isRevival: true })).ok, false, 'a revival-flagged stray may be a later season');
});

test('duplicateOf + phantomReturnRun: an empty later "return" row of a one-run show retires only with the flag, a venue page and no ticket listing (BRO-8683)', () => {
  const ev = 'https://mainstageseason.com/';
  const kept = () => twin('sacrilegious-off-west-end-2026', 'Sacrilegious', 'Riverside Studios', { previewsStartDate: '2026-12-05', closingDate: '2027-01-23', ticketLinks: [{ platform: 'TodayTix', url: 'https://x.example/1' }] });
  const ghost = (extra = {}) => twin('sacrilegious-off-west-end-2027', 'Sacrilegious', 'Riverside Studios', { previewsStartDate: '2027-04-03', closingDate: '2027-05-29', isRevival: true, ...extra });
  const go = (k, g, over = {}) => applyRetireShow([k, g], dupAction(g, k, { phantomReturnRun: true, evidenceUrl: ev, ...over }), { retire: scratch().retire, reviewCount: none });
  assert.equal(go(kept(), ghost()).ok, true);
  assert.equal(go(kept(), ghost(), { phantomReturnRun: undefined }).ok, false, 'without the flag a later run is a return run, not a duplicate');
  assert.equal(go(kept(), ghost(), { evidenceUrl: undefined }).ok, false);
  assert.equal(go(kept(), ghost({ ticketLinks: [{ platform: 'TodayTix', url: 'https://x.example/2' }] })).ok, false, 'a ticket listing of its own makes it a real run');
  assert.equal(go(kept(), ghost({ openingDate: '2027-04-10' })).ok, false);
  assert.equal(go(kept(), ghost({ previewsStartDate: '2026-12-20' })).ok, false, 'overlapping the kept run is not a later return');
  assert.equal(go(kept(), ghost({ title: 'Sacrilegious Live' })).ok, false);
  assert.equal(go(kept(), ghost({ previewsStartDate: '2029-04-03', closingDate: '2029-05-29' })).ok, false, 'a return years later is a real season');
  assert.equal(go(kept(), ghost({ previewsStartDate: '2027-07-22', closingDate: '2027-08-30' })).ok, true, 'exactly 180 days after the kept run closes is still inside the cap');
  assert.equal(go(kept(), ghost({ previewsStartDate: '2027-07-23', closingDate: '2027-08-30' })).ok, false, '181 days is over the cap');
  assert.equal(go(kept(), ghost({ previewsStartDate: null })).ok, false, 'no start date is not provably a later return');
  assert.equal(go(kept(), ghost({ previewsStartDate: '2027-01-23' })).ok, false, 'starting the day the kept run closes is not after it');
});

test('duplicateOf + wrongHouse: a never-opened same-title row at the wrong house retires only with the flag and a listing (BRO-9476)', () => {
  const ev = 'https://playbill.com/production/evita-broadway-winter-garden-theatre-2027';
  const kept = () => twin('evita-2026', 'Evita', 'Winter Garden Theatre', { previewsStartDate: '2027-02-27', openingDate: '2027-03-25' });
  const wrong = (extra = {}) => twin('evita-2027', 'EVITA', 'Gerald Schoenfeld Theatre', { previewsStartDate: '2027-03-21', openingDate: null, ...extra });
  const go = (k, g, over = {}) => applyRetireShow([k, g], dupAction(g, k, { wrongHouse: true, evidenceUrl: ev, ...over }), { retire: scratch().retire, reviewCount: none });
  assert.equal(go(kept(), wrong()).ok, true);
  assert.equal(go(kept(), wrong(), { wrongHouse: undefined }).ok, false, 'a different house is a different run without the flag');
  assert.equal(go(kept(), wrong(), { evidenceUrl: undefined }).ok, false);
  assert.equal(go(kept(), wrong({ openingDate: '2027-03-30' })).ok, false, 'a dated press night is a real run');
  assert.equal(go(kept(), wrong({ ticketLinks: [{ platform: 'TodayTix', url: 'https://x.example/2' }] })).ok, false);
  assert.equal(go(kept(), wrong({ title: 'Evita Live' })).ok, false, 'titles must still match');
  assert.equal(go(kept(), wrong({ status: 'open' })).ok, false);
  assert.equal(go(kept(), wrong(), { evidenceUrl: 'https://example.com/anything' }).ok, false, 'the listing must name the kept house');
  assert.equal(go(kept(), wrong({ previewsStartDate: '2028-03-21' })).ok, false, 'a run starting a year later is a different run');
  assert.equal(go(kept(), wrong({ previewsStartDate: null })).ok, false);
  assert.equal(go(kept(), wrong({ market: 'off-broadway' })).ok, false, 'market must match');
  assert.equal(applyRetireShow([kept(), wrong()], dupAction(wrong(), kept(), { wrongHouse: true, evidenceUrl: ev }), { retire: scratch().retire, reviewCount: () => 2 }).ok, false, 'reviews block it');
  assert.equal(go(kept(), wrong(), { phantomReturnRun: true }).ok, false, 'phantomReturnRun never combines with wrongHouse');
  assert.equal(go(kept(), wrong({ previewsStartDate: '2027-02-20' })).ok, false, 'an earlier start is refused');
});

test('BRO-10107: offSiteRun retires a run listed under both the company and its hall, and nothing wider', () => {
  const base = { title: 'Tituba', market: 'regional', city: 'chicago-il', closingDate: '2026-12-20', status: 'closed', provisional: false };
  const kept = { ...base, id: 'tituba-regional-2026', venue: 'Rockefeller Memorial Chapel, Chicago, IL', openingDate: '2026-12-13' };
  const dup = { ...base, id: 'tituba-regional-2026-court-theatre', venue: 'Court Theatre, Chicago, IL', openingDate: '2026-12-11' };
  const action = { id: dup.id, expectTitle: 'Tituba', reason: 'same run', duplicateOf: kept.id, offSiteRun: true, evidenceUrl: 'https://chicagoreader.com/theater-review/tituba-court-theatre-rockefeller-chapel' };
  const run = (a = action, row = dup, reviews = 0) => applyRetireShow([{ ...kept }, { ...row }], a, { retire: () => {}, reviewCount: () => reviews });
  assert.equal(run().ok, true, run().reason);
  assert.match(run({ ...action, offSiteRun: undefined }).reason, /same house/);
  assert.match(run({ ...action, evidenceUrl: 'https://court.rockefeller.example/review/tituba' }).reason, /same house/, 'the host name is not proof');
  assert.match(run({ ...action, evidenceUrl: 'https://example.com/tituba-court-theatre' }).reason, /same house/);
  for (const change of [{ closingDate: '2026-12-27' }, { openingDate: '2026-11-01' }, { city: 'boston-ma' }, { openingDate: undefined }]) {
    assert.equal(run(action, { ...dup, ...change }).ok, false, JSON.stringify(change));
  }
  assert.match(run(action, dup, 2).reason, /2 review/);
});
