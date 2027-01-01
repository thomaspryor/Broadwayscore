import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { applyDataEdit, dataEditAllowProblem, EDITABLE_DATA_FIELDS } = require('./data-edit-action.js');

// BRO-5892: execute-approved-fix.js and preflight share this edit, so a plan
// that would fail at execution fails at authoring time instead.
const shows = () => ({ shows: [{ id: 'a-2026', venue: 'Old Theatre', status: 'open' }, { id: 'b-2026', venue: 'X' }] });

test('return snapshot evidence can be backfilled through a plan without enabling feedback writes (BRO-6333)', () => {
  const { FEEDBACK_EDITABLE_FIELDS, AUTO_FIX_EDITABLE_FIELDS } = require('./feedback-pipeline-fields');
  const { returnSnapshotLabel } = require('./commercial-return-snapshot');
  const data = { shows: { example: { designation: 'Windfall', recouped: true, recoupedDate: '2022-12' } } };
  const action = { file: 'commercial.json', showSlug: 'example', field: 'returnSnapshotAsOf', oldValue: null, newValue: '2024-12-09' };
  assert.equal(FEEDBACK_EDITABLE_FIELDS['commercial.json'].includes(action.field), false);
  assert.equal(AUTO_FIX_EDITABLE_FIELDS['commercial.json'].includes(action.field), false);
  assert.equal(returnSnapshotLabel(data.shows.example, { status: 'open' }), null);
  const result = applyDataEdit(data, action);
  assert.equal(result.ok, true, result.reason);
  assert.equal(data.shows.example.designation, 'Windfall');
  assert.equal(returnSnapshotLabel(data.shows.example, { status: 'open' }), 'as of Dec 2024');
  assert.equal(applyDataEdit(data, { ...action, newValue: '2024-11' }).ok, false, 'stale oldValue must still fail');
});

test('applies a shows.json edit when oldValue matches, mutating in place', () => {
  const data = shows();
  const r = applyDataEdit(data, { file: 'shows.json', showId: 'a-2026', field: 'venue', oldValue: 'Old Theatre', newValue: 'New Theatre' });
  assert.equal(r.ok, true, r.reason);
  assert.equal(data.shows[0].venue, 'New Theatre');
});

test('refuses a stale oldValue and leaves data unchanged', () => {
  const data = shows();
  const r = applyDataEdit(data, { file: 'shows.json', showId: 'a-2026', field: 'venue', oldValue: 'Wrong', newValue: 'New' });
  assert.equal(r.ok, false);
  assert.match(r.reason, /doesn't match/);
  assert.equal(data.shows[0].venue, 'Old Theatre');
});

test('a stale oldValue whose newValue is already in place is a no-op success, not a refusal (BRO-6489)', () => {
  const data = shows();
  const before = JSON.stringify(data);
  const r = applyDataEdit(data, { file: 'shows.json', showId: 'a-2026', field: 'venue', oldValue: 'Older Theatre', newValue: 'Old Theatre' });
  assert.equal(r.ok, true, r.reason);
  assert.match(r.msg, /already/);
  assert.equal(JSON.stringify(data), before); // venue has no pin side effect
});

test('an already-in-place openingDate still gets the human pin, so enrichers cannot revert it (BRO-6489)', () => {
  const data = { shows: [{ id: 'a-2026', title: 'A', openingDate: '2026-03-20', closingDate: '2026-05-01' }] };
  const r = applyDataEdit(data, { file: 'shows.json', showId: 'a-2026', field: 'openingDate', oldValue: '2026-03-10', newValue: '2026-03-20' });
  assert.equal(r.ok, true, r.reason);
  assert.match(r.msg, /already/);
  assert.equal(data.shows[0].openingDate, '2026-03-20');
  assert.ok(data.shows[0].humanCorrectedOpeningDate, JSON.stringify(data.shows[0]));
});

test('an already-in-place closingDate still sets humanCorrectedClosingDate (BRO-6489)', () => {
  const data = { shows: [{ id: 'a-2026', title: 'A', closingDate: '2026-05-01' }] };
  const r = applyDataEdit(data, { file: 'shows.json', showId: 'a-2026', field: 'closingDate', oldValue: '2026-04-01', newValue: '2026-05-01' });
  assert.equal(r.ok, true, r.reason);
  assert.equal(data.shows[0].humanCorrectedClosingDate, true);
});

test('an already-in-place isRevival still syncs the revival tags (BRO-6489)', () => {
  const data = { shows: [{ id: 'a-2026', isRevival: true, tags: ['new'] }] };
  const r = applyDataEdit(data, { file: 'shows.json', showId: 'a-2026', field: 'isRevival', oldValue: false, newValue: true });
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual(data.shows[0].tags, ['revival']);
  // a stale oldValue whose newValue is also different is still refused
  assert.equal(applyDataEdit(data, { file: 'shows.json', showId: 'a-2026', field: 'isRevival', oldValue: null, newValue: false }).ok, false);
});

test('already-in-place: noop flag, priorRuns checked against the stored value, no new null key, commercial still refuses (BRO-6489)', () => {
  const runs = [{ venue: 'A', start: '2020-01-01', end: '2020-02-01' }, { venue: 'B', start: '2021-01-01', end: '2021-02-01' }];
  const data = { shows: [{ id: 'a-2026', venue: 'X', priorRuns: runs }] };
  const pr = applyDataEdit(data, { file: 'shows.json', showId: 'a-2026', field: 'priorRuns', oldValue: [], newValue: runs });
  assert.equal(pr.ok, true, pr.reason);
  assert.equal(pr.noop, true);
  const nul = applyDataEdit(data, { file: 'shows.json', showId: 'a-2026', field: 'runtime', oldValue: '2h', newValue: null });
  assert.equal(nul.ok, true, nul.reason);
  assert.equal('runtime' in data.shows[0], false);
  const fresh = applyDataEdit(data, { file: 'shows.json', showId: 'a-2026', field: 'venue', oldValue: 'X', newValue: 'Y' });
  assert.equal(fresh.noop, undefined);
  const com = { shows: { 'a-slug': { notes: 'n' } } };
  assert.equal(applyDataEdit(com, { file: 'commercial.json', showId: 'a-2026', showSlug: 'a-slug', field: 'notes', oldValue: 'old', newValue: 'n' }).ok, false);
});

test('audience-buzz: a stale oldValue whose newValue is already in place is a no-op success (BRO-6489)', () => {
  const data = { shows: { 'a-2026': { title: 'New Title' } } };
  const r = applyDataEdit(data, { file: 'audience-buzz.json', showId: 'a-2026', field: 'title', oldValue: 'Old Title', newValue: 'New Title' });
  assert.equal(r.ok, true, r.reason);
  assert.match(r.msg, /already/);
});

test('an absent field compares as oldValue null (BRO-4623)', () => {
  const data = shows();
  const r = applyDataEdit(data, { file: 'shows.json', showId: 'a-2026', field: 'runtime', oldValue: null, newValue: '2h' });
  assert.equal(r.ok, true, r.reason);
});

test('a sourced theaterAddress repair is allowed and refuses a stale value (BRO-5919)', () => {
  const data = shows();
  const action = { file: 'shows.json', showId: 'a-2026', field: 'theaterAddress', oldValue: null, newValue: '383 Troutman Street, Brooklyn, NY 11237' };
  assert.equal(dataEditAllowProblem(action), null);
  assert.equal(applyDataEdit(data, action).ok, true);
  assert.equal(data.shows[0].theaterAddress, action.newValue);
  assert.equal(data.shows[1].theaterAddress, undefined);
  assert.equal(applyDataEdit(data, { ...action, newValue: 'Different address' }).ok, false);
  assert.equal(data.shows[0].theaterAddress, action.newValue);
});

test('unknown show and non-allowlisted field are refused', () => {
  assert.match(applyDataEdit(shows(), { file: 'shows.json', showId: 'zzz', field: 'venue', oldValue: null, newValue: 'v' }).reason, /not found/);
  assert.equal(applyDataEdit(shows(), { file: 'shows.json', showId: 'a-2026', field: 'id', oldValue: 'a-2026', newValue: 'x' }).ok, false);
  assert.ok(dataEditAllowProblem({ file: 'reviews.json', field: 'venue' }));
  assert.equal(dataEditAllowProblem({ file: 'shows.json', field: 'venue' }), null);
});

test('images paths must exist under root/public', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dea-'));
  fs.mkdirSync(path.join(root, 'public/images/shows/a-2026'), { recursive: true });
  fs.writeFileSync(path.join(root, 'public/images/shows/a-2026/poster.webp'), '');
  const ok = applyDataEdit(shows(), { file: 'shows.json', showId: 'a-2026', field: 'images', oldValue: null, newValue: { poster: '/images/shows/a-2026/poster.webp' } }, { root });
  assert.equal(ok.ok, true, ok.reason);
  const missing = applyDataEdit(shows(), { file: 'shows.json', showId: 'a-2026', field: 'images', oldValue: null, newValue: { poster: '/images/shows/a-2026/nope.webp' } }, { root });
  assert.match(missing.reason, /does not exist/);
});

test('openingDate edits are pinned against enrichers (BRO-4911)', () => {
  const data = shows();
  const r = applyDataEdit(data, { file: 'shows.json', showId: 'a-2026', field: 'openingDate', oldValue: null, newValue: '2026-03-01' });
  assert.equal(r.ok, true, r.reason);
  assert.notDeepEqual(Object.keys(data.shows[0]).filter(k => !['id', 'venue', 'status', 'openingDate'].includes(k)), []);
});

test('commercial.json goes through applyCommercialFieldEdit by showSlug', () => {
  const data = { shows: { 'a-slug': { designation: 'TBD' } } };
  const r = applyDataEdit(data, { file: 'commercial.json', showId: 'a-2026', showSlug: 'a-slug', field: 'notes', oldValue: null, newValue: 'n' });
  assert.equal(r.ok, true, r.reason);
  assert.equal(data.shows['a-slug'].notes, 'n');
});

test('audience-buzz.json checks oldValue', () => {
  const field = EDITABLE_DATA_FIELDS['audience-buzz.json'][0];
  const data = { shows: { 'a-2026': { [field]: 1 } } };
  assert.equal(applyDataEdit(data, { file: 'audience-buzz.json', showId: 'a-2026', field, oldValue: 2, newValue: 3 }).ok, false);
  assert.equal(applyDataEdit(data, { file: 'audience-buzz.json', showId: 'a-2026', field, oldValue: 1, newValue: 3 }).ok, true);
  assert.equal(data.shows['a-2026'][field], 3);
});

test('IBDB revival verdict fields: allowed, boolean only, isRevival syncs tags (BRO-5975)', () => {
  const data = { shows: [{ id: 'a-2026', tags: ['new'] }] };
  const checked = { file: 'shows.json', showId: 'a-2026', field: 'ibdbRevivalChecked', oldValue: null, newValue: true };
  assert.equal(dataEditAllowProblem(checked), null);
  assert.equal(applyDataEdit(data, { ...checked, newValue: 'true' }).ok, false);
  assert.equal(data.shows[0].ibdbRevivalChecked, undefined);
  assert.equal(applyDataEdit(data, checked).ok, true);
  assert.equal(data.shows[0].ibdbRevivalChecked, true);
  assert.equal(applyDataEdit(data, { file: 'shows.json', showId: 'a-2026', field: 'isRevival', oldValue: null, newValue: 1 }).ok, false);
  assert.equal(applyDataEdit(data, { file: 'shows.json', showId: 'a-2026', field: 'isRevival', oldValue: null, newValue: true }).ok, true);
  assert.deepEqual(data.shows[0].tags, ['revival']);
});

test('ibdbUrl: allowed with an IBDB production URL only (BRO-6279)', () => {
  const old = 'https://www.ibdb.com/broadway-production/x-1';
  const data = { shows: [{ id: 'a-2020', ibdbUrl: old }] };
  const edit = { file: 'shows.json', showId: 'a-2020', field: 'ibdbUrl', oldValue: old };
  assert.equal(dataEditAllowProblem(edit), null);
  assert.equal(applyDataEdit(data, { ...edit, newValue: 'https://example.com/x-2' }).ok, false);
  assert.equal(data.shows[0].ibdbUrl, old);
  const good = 'https://www.ibdb.com/broadway-production/x-524177';
  assert.equal(applyDataEdit(data, { ...edit, newValue: good }).ok, true);
  assert.equal(data.shows[0].ibdbUrl, good);
});

test('Playbill exemption pair: allowed, shapes checked, and the result exempts the row (BRO-5975)', async () => {
  const { isExemptFromPlaybillCheck } = await import('../validate-show-venue.js');
  const data = { shows: [{ id: 'a-2026' }] };
  const flag = { file: 'shows.json', showId: 'a-2026', field: 'noPlaybillProductionPage', oldValue: null, newValue: true };
  const src = { file: 'shows.json', showId: 'a-2026', field: 'statusBackfillSource', oldValue: null, newValue: 'Venue page and two dated trade listings confirm the run; Playbill has no page.' };
  assert.equal(dataEditAllowProblem(flag), null);
  assert.equal(dataEditAllowProblem(src), null);
  assert.equal(applyDataEdit(data, { ...flag, newValue: 'yes' }).ok, false);
  assert.equal(applyDataEdit(data, { ...src, newValue: 'too short' }).ok, false);
  assert.equal(applyDataEdit(data, flag).ok, true);
  assert.equal(applyDataEdit(data, src).ok, true);
  assert.equal(isExemptFromPlaybillCheck(data.shows[0]), true);
});
// BRO-6515: backfill-show-city.js plans city edits through data-edit.
test('city is an editable shows.json field', async () => {
  const { dataEditAllowProblem } = (await import('node:module')).createRequire(import.meta.url)('./data-edit-action.js');
  assert.equal(dataEditAllowProblem({ file: 'shows.json', field: 'city' }), null);
});

test('revivalVerifiedNot is an allowed data-edit field so workers can record a verified original (BRO-6706)', () => {
  assert.equal(dataEditAllowProblem({ file: 'shows.json', showId: 'a-2026', field: 'revivalVerifiedNot', oldValue: null, newValue: true }), null);
  const data = { shows: [{ id: 'a-2026' }] };
  const r = applyDataEdit(data, { file: 'shows.json', showId: 'a-2026', field: 'revivalVerifiedNot', oldValue: null, newValue: true });
  assert.equal(r.ok, true);
  assert.equal(data.shows[0].revivalVerifiedNot, true);
});

test('liveInHd edit needs a metopera.org source and a real date (BRO-6769)', () => {
  const good = { date: '2026-10-03', sourceUrl: 'https://www.metopera.org/season/in-cinemas/cosi-fan-tutte/' };
  const act = v => ({ file: 'shows.json', showId: 'a-2026', field: 'liveInHd', oldValue: null, newValue: v });
  const data = shows();
  const r = applyDataEdit(data, act(good));
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual(data.shows[0].liveInHd, good);
  for (const bad of [{ ...good, sourceUrl: 'http://www.metopera.org/x' }, { ...good, sourceUrl: 'https://metopera.org.evil.com/x' }, { ...good, sourceUrl: 'https://metopera.org@evil.com/x' }, { date: '2026-10-03' }, { ...good, sourceUrl: 'javascript:alert(1)' }]) {
    assert.equal(applyDataEdit(shows(), act(bad)).ok, false, JSON.stringify(bad));
  }
});
// BRO-7080: an owner-approved plan marks an open-ended attraction as getting no critic reviews.
test('noReviewsExpected pair is plan-editable but not offered to feedback writes (BRO-7080)', () => {
  const { FEEDBACK_EDITABLE_FIELDS } = require('./feedback-pipeline-fields');
  const data = { shows: [{ id: 'a-2026', status: 'open' }] };
  const flag = { file: 'shows.json', showId: 'a-2026', field: 'noReviewsExpected', oldValue: null, newValue: true };
  const why = { file: 'shows.json', showId: 'a-2026', field: 'noReviewsExpectedReason', oldValue: null, newValue: 'Open-ended attraction with no press night.' };
  assert.equal(dataEditAllowProblem(flag), null);
  assert.equal(dataEditAllowProblem(why), null);
  assert.equal(FEEDBACK_EDITABLE_FIELDS['shows.json'].includes('noReviewsExpected'), false);
  assert.equal(applyDataEdit(data, flag).ok, true);
  assert.equal(applyDataEdit(data, why).ok, true);
  assert.equal(data.shows[0].noReviewsExpected, true);
});

// BRO-8709: three Gloucester Stage regional shows were staged without localOnly; a plan sets it, booleans only.
test('localOnly is plan-editable as a boolean only (BRO-8709)', () => {
  const { FEEDBACK_EDITABLE_FIELDS } = require('./feedback-pipeline-fields');
  const data = { shows: [{ id: 'betrayal-regional-2026', status: 'closed' }] };
  const act = (newValue) => ({ file: 'shows.json', showId: 'betrayal-regional-2026', field: 'localOnly', oldValue: null, newValue });
  assert.equal(dataEditAllowProblem(act(true)), null);
  assert.equal(FEEDBACK_EDITABLE_FIELDS['shows.json'].includes('localOnly'), false);
  assert.equal(applyDataEdit(data, act('true')).ok, false);
  assert.equal(applyDataEdit(data, act(true)).ok, true);
  assert.equal(data.shows[0].localOnly, true);
});

test('an extension can only be marked final for the current date (BRO-10336)', () => {
  const event = { from: '2027-04-04', to: '2027-06-13', announcedAt: '2026-12-08', source: 'Press' };
  const data = { shows: [{ id: 'a', closingDate: event.to, closingExtensions: [event] }] };
  const edit = { file: 'shows.json', showId: 'a', field: 'closingExtensions', oldValue: [event], newValue: [{ ...event, isFinal: true }] };
  for (const date of [null, event.from, '2027-06-20']) {
    const stale = structuredClone(data);
    stale.shows[0].closingDate = date;
    assert.equal(applyDataEdit(stale, edit).ok, false);
    assert.deepEqual(stale.shows[0].closingExtensions, [event]);
  }
  assert.ok(applyDataEdit(data, edit).ok);
  assert.ok(applyDataEdit(data, edit).noop);
  const next = { from: event.to, to: '2027-06-20', announcedAt: '2027-05-15', source: 'New extension' };
  data.shows[0].closingDate = next.to;
  assert.ok(applyDataEdit(data, { ...edit, oldValue: edit.newValue, newValue: [...edit.newValue, next] }).ok);
});

test('closingExtensions: chain shape and ordering are enforced (BRO-7252)', () => {
  const ev = (from, to) => ({ announcedAt: '2026-05-12', from, to, source: 'press' });
  const mk = () => ({ shows: [{ id: 'm-2025', status: 'open', closingDate: '2027-07-04' }] });
  const act = (newValue) => ({ file: 'shows.json', showId: 'm-2025', field: 'closingExtensions', oldValue: null, newValue });
  const good = [ev('2026-07-12', '2027-02-14'), ev('2027-02-14', '2027-07-04')];
  const data = mk();
  const r = applyDataEdit(data, act(good));
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual(data.shows[0].closingExtensions, good);
  assert.equal(applyDataEdit(mk(), act('nope')).ok, false);
  assert.equal(applyDataEdit(mk(), act([ev('2027-02-14', '2027-02-14')])).ok, false, 'to must be later than from');
  assert.equal(applyDataEdit(mk(), act([ev(null, '2027-07-04'), ev(null, '2027-02-14')])).ok, false, 'chain must increase');
  assert.equal(applyDataEdit(mk(), act([{ ...ev(null, '2027-07-04'), extra: 1 }])).ok, false, 'unknown key refused');
});

test('BRO-8666: a plan can clear a wrong-production TodayTix id/link and replace ticketLinks, nothing looser', () => {
  const mk = () => ({ shows: [{ id: 'c-2026', todaytixId: 45788, todaytixUrl: 'https://www.todaytix.com/london/shows/45788-x', ticketLinks: [{ platform: 'TodayTix', url: 'https://www.todaytix.com/london/shows/45788-x', priceFrom: 30 }] }] });
  const d = mk();
  assert.equal(applyDataEdit(d, { file: 'shows.json', showId: 'c-2026', field: 'todaytixId', oldValue: 45788, newValue: null }).ok, true);
  assert.equal(applyDataEdit(d, { file: 'shows.json', showId: 'c-2026', field: 'todaytixUrl', oldValue: 'https://www.todaytix.com/london/shows/45788-x', newValue: null }).ok, true);
  assert.equal(d.shows[0].todaytixId, null);
  assert.equal(applyDataEdit(mk(), { file: 'shows.json', showId: 'c-2026', field: 'todaytixId', oldValue: 45788, newValue: 99999 }).ok, false, 'never set a new id');
  const old = mk().shows[0].ticketLinks;
  const ok = applyDataEdit(d, { file: 'shows.json', showId: 'c-2026', field: 'ticketLinks', oldValue: old, newValue: [{ platform: 'LW Theatres', url: 'https://lwtheatres.co.uk/whats-on/cinderella/' }] });
  assert.equal(ok.ok, true, ok.reason);
  assert.equal(applyDataEdit(mk(), { file: 'shows.json', showId: 'c-2026', field: 'ticketLinks', oldValue: old, newValue: [{ platform: 'x', url: 'http://insecure' }] }).ok, false);
  assert.equal(applyDataEdit(mk(), { file: 'shows.json', showId: 'c-2026', field: 'ticketLinks', oldValue: old, newValue: 'nope' }).ok, false);
});

test('BRO-8666: ticketLinks refuses a TodayTix link that is not this row\'s own listing, accepts []', () => {
  const mk = () => ({ shows: [{ id: 'c-2026', todaytixId: 111, ticketLinks: [{ platform: 'TodayTix', url: 'https://www.todaytix.com/london/shows/111-x' }] }] });
  const base = { file: 'shows.json', showId: 'c-2026', field: 'ticketLinks', oldValue: mk().shows[0].ticketLinks };
  assert.equal(applyDataEdit(mk(), { ...base, newValue: [{ platform: 'TodayTix', url: 'https://www.todaytix.com/london/shows/45788-ballet' }] }).ok, false);
  assert.equal(applyDataEdit(mk(), { ...base, newValue: [{ platform: 'TodayTix', url: 'https://www.todaytix.com/london/shows/111-x' }] }).ok, true);
  assert.equal(applyDataEdit(mk(), { ...base, newValue: [] }).ok, true);
  assert.equal(applyDataEdit(mk(), { ...base, newValue: [{ platform: 'A', url: 'https://a.example/x', priceFrom: -1 }] }).ok, false);
});

test('BRO-8666: ticketLinks TodayTix host check parses the URL (case, port, query tricks)', () => {
  const mk = () => ({ shows: [{ id: 'c-2026', todaytixId: 111, ticketLinks: [] }] });
  const base = { file: 'shows.json', showId: 'c-2026', field: 'ticketLinks', oldValue: [] };
  const tt = (url) => applyDataEdit(mk(), { ...base, newValue: [{ platform: 'TodayTix', url }] }).ok;
  assert.equal(tt('https://WWW.TODAYTIX.COM/london/shows/45788-x'), false);
  assert.equal(tt('https://www.todaytix.com:443/london/shows/45788-x'), false);
  assert.equal(tt('https://www.todaytix.com?x=1'), false);
  assert.equal(tt('https://www.todaytix.com/london/shows/45788-x?return=/111-x'), false);
  assert.equal(tt('https://www.todaytix.com/london/shows/1111-x'), false);
  assert.equal(tt('https://www.todaytix.com/london/shows/111-x?utm_source=a#b'), true);
  assert.equal(tt('https://partner.example/r?dest=show.todaytix.com/'), true);
});

test('BRO-8666: a rejected TodayTix id is never re-pinned by the enrichers (findTicketIdentityHolder)', () => {
  const { findTicketIdentityHolder } = require('./show-duplicate-detection.js');
  const row = { id: 'cinderella-west-end-2026', title: 'Cinderella', todaytixId: null, todaytixRejectedIds: [45788] };
  assert.ok(findTicketIdentityHolder([row], row, 45788), 'rejected id reads as held');
  assert.equal(findTicketIdentityHolder([row], row, 99999), null);
  const d = { shows: [{ id: 'c-2026' }] };
  assert.equal(applyDataEdit(d, { file: 'shows.json', showId: 'c-2026', field: 'todaytixRejectedIds', oldValue: null, newValue: [45788] }).ok, true);
  assert.equal(applyDataEdit(d, { file: 'shows.json', showId: 'c-2026', field: 'todaytixRejectedIds', oldValue: [45788], newValue: ['x'] }).ok, false);
});

test('season (BRO-6268): a plan may set a West End row\'s season only to the season of its own dates', () => {
  const row = () => ({ shows: [{ id: 'm-2012', market: 'west-end', season: '2011-2012', previewsStartDate: '2012-08-08', openingDate: '2012-08-08' }] });
  const edit = (data, newValue) => applyDataEdit(data, { file: 'shows.json', showId: 'm-2012', field: 'season', oldValue: '2011-2012', newValue });
  // Dates corrected earlier in the same plan: the season check reads the updated row.
  const data = row();
  assert.equal(applyDataEdit(data, { file: 'shows.json', showId: 'm-2012', field: 'openingDate', oldValue: '2012-08-08', newValue: '2012-09-27' }).ok, true);
  assert.equal(edit(data, '2012-2013').ok, true);
  assert.equal(data.shows[0].season, '2012-2013');
  // Opening date wins over previews: previews in August, opening in September is the later season.
  const split = row(); split.shows[0].openingDate = '2012-09-03';
  assert.equal(edit(split, '2012-2013').ok, true);
  for (const bad of ['2013-2014', '2012-13', null, 2012]) assert.equal(edit(row(), bad).ok, false, String(bad));
  const bway = row(); bway.shows[0].market = 'broadway';
  assert.match(edit(bway, '2011-2012').reason, /West End only/);
  const noDates = row(); delete noDates.shows[0].openingDate; delete noDates.shows[0].previewsStartDate;
  assert.match(edit(noDates, '2011-2012').reason, /no openingDate/);
});

test('BRO-9258: a plan cannot set a runtime over 3.5h without runtimeVerified first', () => {
  const data = { shows: [{ id: 'x', runtime: null }] };
  const refused = applyDataEdit(data, { file: 'shows.json', showId: 'x', field: 'runtime', oldValue: null, newValue: '4h' });
  assert.equal(refused.ok, false);
  const v = applyDataEdit(data, { file: 'shows.json', showId: 'x', field: 'runtimeVerified', oldValue: null, newValue: { runtime: '4h', source: 'https://example.org/run' } });
  assert.equal(v.ok, true, v.reason);
  const ok = applyDataEdit(data, { file: 'shows.json', showId: 'x', field: 'runtime', oldValue: null, newValue: '4h' });
  assert.equal(ok.ok, true, ok.reason);
});

test('genre is plan-editable, but only to a known performance type (BRO-9843)', () => {
  const edit = (title, oldValue, newValue) => {
    const data = { shows: [{ id: 'x', title, category: 'off-west-end', type: 'play', venue: 'Park Theatre', ...(oldValue && { genre: oldValue }) }] };
    const r = applyDataEdit(data, { type: 'data-edit', file: 'shows.json', showId: 'x', field: 'genre', oldValue, newValue });
    return [r.ok, data.shows[0].genre];
  };
  assert.deepEqual(edit('Tango After Dark', null, 'dance'), [true, 'dance']);
  assert.deepEqual(edit('Tango After Dark', null, 'tango'), [false, undefined]);
  assert.deepEqual(edit('The Dancer', 'dance', null), [true, null], 'a wrong label can be cleared');
  assert.deepEqual(edit('Tango After Dark', 'dance', null), [false, 'dance'], 'a clear that validate-data would undo is refused');
});

test('a type or genre set by an edit is settled: the weekly model check does not vote on it again (BRO-10182)', () => {
  const { isTypeCandidate } = require('./show-type-settlement.js');
  const row = () => ({ shows: [{ id: 'm-2026', category: 'west-end', status: 'open', type: 'musical', synopsis: 'x'.repeat(80) }] });
  assert.equal(isTypeCandidate(row().shows[0]), true);
  const data = row();
  assert.equal(applyDataEdit(data, { file: 'shows.json', showId: 'm-2026', field: 'type', oldValue: 'musical', newValue: 'play' }).ok, true);
  assert.equal(isTypeCandidate(data.shows[0]), false);
});

test('sameWorkAs links real other shows only, and only through a plan (BRO-10505)', () => {
  const { FEEDBACK_EDITABLE_FIELDS } = require('./feedback-pipeline-fields');
  assert.equal(FEEDBACK_EDITABLE_FIELDS['shows.json'].includes('sameWorkAs'), false);
  const edit = (newValue) => applyDataEdit(shows(), { file: 'shows.json', showId: 'a-2026', field: 'sameWorkAs', oldValue: null, newValue });
  assert.equal(edit(['b-2026']).ok, true, edit(['b-2026']).reason);
  for (const bad of [['missing-2026'], ['a-2026'], ['b-2026', 'b-2026'], 'b-2026', [null]]) assert.equal(edit(bad).ok, false, JSON.stringify(bad));
});
