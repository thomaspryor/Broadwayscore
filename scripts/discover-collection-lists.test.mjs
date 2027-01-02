// LIVE-DATA-LANE: checks every real list entry in data/collections.json matches a show in data/shows.json (BRO-9163).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { matchShowId, mergeExtracted, invalidReason, shortOutlet, isActive, parseLlmJson } = require('./discover-collection-lists.js');

const SHOWS = [
  { id: 'downstate-2026', title: 'Downstate', category: 'broadway', openingDate: '2026-04-01' },
  { id: 'othello-a', title: 'Othello', category: 'off-broadway', openingDate: '2026-05-03' },
  { id: 'othello-b', title: 'Othello', category: 'off-broadway', openingDate: '2026-11-07' },
  { id: 'wild-party', title: 'Encores! The Wild Party', category: 'off-broadway', openingDate: '2026-03-18' },
  { id: 'downstate-london', title: 'Downstate', category: 'west-end', openingDate: '2026-02-01' },
  { id: 'old-show', title: 'Old Show', category: 'broadway', openingDate: '2019-01-01', closingDate: '2020-01-01' },
];

test('matches a unique New York show by title, never a London one', () => {
  assert.equal(matchShowId('Downstate', SHOWS, 2026), 'downstate-2026');
  assert.equal(matchShowId('The Wild Party', SHOWS, 2026), 'wild-party');
});

test('two productions with one title stay unmatched', () => {
  assert.equal(matchShowId('Othello', SHOWS, 2026), null);
});

test('a show that closed before the year does not match', () => {
  assert.equal(matchShowId('Old Show', SHOWS, 2026), null);
});

test('merge adds new lists, skips ones already present and invented ones', () => {
  const collection = { year: 2026, lists: [{ id: 'nyt-helen-shaw', outlet: 'The New York Times', critic: 'Helen Shaw', url: 'https://x', entries: [] }] };
  const extracted = [
    { outlet: 'New York Times', critic: 'Helen Shaw', url: 'https://x', entries: ['A', 'B', 'C'] },
    { outlet: 'Slant', critic: 'Dan Rubins', url: 'https://slant/x', ranked: true, entries: ['Downstate', 'Othello', 'Downstate', 'The Wild Party'] },
    { outlet: 'Gothamist', critic: 'Bea Smith', url: 'https://g/x', entries: ['Downstate', 'Gone', 'Elsewhere', 'Nowhere'] },
    { outlet: 'Nobody', critic: '', url: 'https://n', entries: ['A', 'B', 'C'] },
    { outlet: 'Time Out', critic: 'Adam Feldman', url: 'https://t', entries: ['A'] },
  ];
  const { collection: out, added, skipped } = mergeExtracted(collection, extracted, SHOWS, '2026-12-12');
  assert.equal(added.length, 1);
  assert.equal(added[0].id, 'slnt-dan-rubins');
  assert.equal(added[0].entries.length, 3, 'a title named twice counts once');
  assert.deepEqual(added[0].entries.map(e => e.showId), ['downstate-2026', null, 'wild-party']);
  assert.equal(out.lists.length, 2);
  assert.equal(skipped.length, 3);
  assert.ok(skipped.some(s => s.critic === 'Bea Smith' && s.why === 'most shows not found on the site'), 'a list of mostly unknown shows stays off the page');
});

test('validation and helpers', () => {
  assert.equal(invalidReason({ outlet: 'A', critic: 'Bea Smith', url: 'ftp://x', entries: ['a', 'b', 'c'] }), 'missing url');
  assert.equal(shortOutlet('The Wall Street Journal'), 'WSJ');
  assert.equal(shortOutlet('Chicago Reader'), 'CR');
  assert.equal(isActive({ kind: 'critic-lists', autoDiscover: { activeFrom: '2026-11-20', activeUntil: '2027-01-31' } }, '2027-02-01'), false);
  assert.equal(isActive({ kind: 'critic-lists', autoDiscover: { activeFrom: '2026-11-20', activeUntil: '2027-01-31' } }, '2026-12-11'), true);
  assert.deepEqual(parseLlmJson('```json\n{"lists":[{"outlet":"x"}]}\n```'), [{ outlet: 'x' }]);
  assert.equal(parseLlmJson('nope'), null);
  assert.equal(parseLlmJson('{"lists": [ {"outlet": '), null);
});

test('the matcher agrees with every hand-checked match in best-of-2026', () => {
  const fs = require('fs');
  if (!fs.existsSync(new URL('../data/shows.json', import.meta.url))) return; // CI without core data
  const raw = require('../data/shows.json');
  const shows = Array.isArray(raw) ? raw : raw.shows;
  const c = require('../data/collections.json').collections['best-of-2026'];
  for (const l of c.lists) for (const e of l.entries) {
    if (!e.showId) continue;
    const got = matchShowId(e.title, shows, 2026, l.publishedDate || l.addedAt);
    // A title the matcher leaves ambiguous (null) may be matched by hand, but only with a matchNote saying how.
    if (got === null && e.matchNote) continue;
    assert.equal(got, e.showId, e.title);
  }
});

test('search hits: best-of pages for the year only', () => {
  const { isListCandidate } = require('./discover-collection-lists.js');
  assert.equal(isListCandidate('https://ew.com/a', 'The 10 best Broadway shows of 2026', 2026), true);
  // The URL is never read for the year or "best" (project rule: no metadata from URLs).
  assert.equal(isListCandidate('https://ew.com/the-10-best-broadway-shows-of-2026-1', '', 2026), false);
  assert.equal(isListCandidate('https://x.com/a', 'Best Theater of 2025', 2026), false);
  assert.equal(isListCandidate('https://forum.broadwayworld.com/thread/1', 'The best of 2026', 2026), false);
  assert.equal(isListCandidate('https://broadwayscorecard.com/guides/x', 'Best Broadway shows 2026', 2026), false);
});

test('cleanUrl drops tracking params; social posts are not candidates', () => {
  const { cleanUrl, isListCandidate } = require('./discover-collection-lists.js');
  assert.equal(cleanUrl('https://ew.com/a-2026?srsltid=abc#x'), 'https://ew.com/a-2026');
  assert.equal(isListCandidate('https://www.facebook.com/x/posts/1', 'Best theater of 2026', 2026), false);
});

test('attribution guards: critic must be a named person on the page that was read', () => {
  const ok = { outlet: 'Slant', critic: 'Dan Rubins', url: 'https://s/x', entries: ['a', 'b', 'c'] };
  assert.equal(invalidReason(ok, 'The best of the year, by Dan Rubins: A, B and C.'), null);
  assert.equal(invalidReason(ok, 'The best of the year, by Dan Rubins: A and D.'), 'shows not on the page', 'shows the page never names were made up');
  assert.equal(invalidReason(ok, 'A page that never names this critic.'), 'critic not named on the page');
  assert.equal(invalidReason({ ...ok, critic: 'Staff Writers' }, 'Staff Writers'), 'unsigned list');
  assert.equal(invalidReason({ ...ok, critic: 'Rubins' }, 'Rubins'), 'critic is not a full name');
});

test('dedupe: same critic under another outlet name, or the same article URL, is not added twice', () => {
  const collection = { year: 2026, autoDiscover: { roundupUrls: ['https://bww/roundup'] }, lists: [
    { id: 'vult-sara-holdren', outlet: 'Vulture', critic: 'Sara Holdren', url: 'https://bww/roundup', source: 'https://bww/roundup', entries: [] },
    { id: 'ew-dalton-ross', outlet: 'Entertainment Weekly', critic: 'Dalton Ross', url: 'https://ew.com/best-2026', source: 'original', entries: [] },
  ] };
  const extracted = [
    { outlet: 'New York Magazine', critic: 'Sara Holdren', url: 'https://vulture.com/x', entries: ['Downstate', 'The Wild Party', 'C'] },
    { outlet: 'EW', critic: 'D. Ross', url: 'https://ew.com/best-2026?srsltid=1', entries: ['Downstate', 'The Wild Party', 'C'] },
    { outlet: 'Time Out', critic: 'Adam Feldman', url: 'https://bww/roundup', entries: ['Downstate', 'The Wild Party', 'C'] },
    { outlet: 'Entertainment Weekly', critic: 'Kristen Baldwin', url: 'https://ew.com/best-2026', entries: ['Downstate', 'The Wild Party', 'C'] },
  ];
  const { added } = mergeExtracted(collection, extracted, SHOWS, '2026-12-12');
  assert.deepEqual(added.map(l => l.critic), ['Adam Feldman', 'Kristen Baldwin'], 'a shared roundup URL is not an identity; one article can hold two critics');
  assert.equal(added[0].autoAdded, true);
});

test('a run that cannot read lists exits 1 instead of reporting "0 new"', async () => {
  const { spawnSync } = await import('node:child_process');
  const env = { ...process.env };
  delete env.ANTHROPIC_API_KEY;
  const r = spawnSync(process.execPath, [new URL('./discover-collection-lists.js', import.meta.url).pathname, '--collection=best-of-2026', '--no-search', '--dry-run'], { env, encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /ANTHROPIC_API_KEY not set/);
});

test('list identity includes the outlet; junk outlet or critic is skipped, not thrown', () => {
  const { listIdentity } = require('./discover-collection-lists.js');
  assert.notEqual(listIdentity('Vulture', 'Jackson McHenry'), listIdentity('The New Yorker', 'Jackson McHenry'));
  assert.equal(listIdentity('Time Out', 'Adam Feldman'), listIdentity('Time Out New York', 'Adam Feldman'));
  assert.equal(invalidReason({ outlet: '   ', critic: 'Dan Rubins', url: 'https://s/x', entries: ['a', 'b', 'c'] }, null), 'missing outlet or critic');
  assert.equal(invalidReason({ outlet: 'Slant', critic: 42, url: 'https://s/x', entries: ['a', 'b', 'c'] }, null), 'missing outlet or critic');
});

test('a page with a list held back by the per-run cap is read again next run', () => {
  const { pagesToRemember } = require('./discover-collection-lists.js');
  const readOk = new Map([['https://a', 'h1'], ['https://b', 'h2']]);
  const extracted = [{ outlet: 'X', critic: 'Ann Bee', source: 'https://a', fromPage: 'https://a' }];
  const remembered = pagesToRemember(readOk, extracted, [{ outlet: 'X', critic: 'Ann Bee', source: 'https://a', why: 'per-run cap', retry: true }]);
  assert.deepEqual(remembered.map(([u]) => u), ['https://b']);
  assert.equal(pagesToRemember(readOk, extracted, [{ outlet: 'X', critic: 'Ann Bee', source: 'https://a', why: 'unsigned list' }]).length, 2);
});

// BRO-9357: the BroadwayWorld roundup moved to a new dated URL and the run stayed green for a week.
const { movedTo, runFailure } = require('./discover-collection-lists.js');
const OLD = 'https://www.broadwayworld.com/article/The-Best-Theater-of-2026-Shows-that-Ruled-the-Year-20261207';
const NEW = 'https://www.broadwayworld.com/article/The-Best-Theater-of-2026-Shows-that-Ruled-the-Year-20261212';

test('a roundup that moved on the same site is followed to its new URL', () => {
  assert.equal(movedTo(OLD, [{ requestedUrl: OLD, actualUrl: NEW }]), NEW);
  assert.equal(movedTo(OLD, [{ requestedUrl: `${OLD}?x=1`, actualUrl: `${NEW}?utm=a` }]), NEW);
});

test('a move to another site, the homepage, or the same page is not followed', () => {
  assert.equal(movedTo(OLD, [{ requestedUrl: OLD, actualUrl: 'https://example.com/article/x' }]), null);
  assert.equal(movedTo(OLD, [{ requestedUrl: OLD, actualUrl: 'https://www.broadwayworld.com/' }]), null);
  assert.equal(movedTo(OLD, [{ requestedUrl: OLD, actualUrl: `${OLD}/` }]), null);
  assert.equal(movedTo(OLD, [{ requestedUrl: 'https://www.broadwayworld.com/other', actualUrl: NEW }]), null);
  assert.equal(movedTo(OLD, []), null);
  // A provider that answers with some other article on the same site is not a move.
  assert.equal(movedTo(OLD, [{ requestedUrl: OLD, actualUrl: 'https://www.broadwayworld.com/article/Some-Other-Story-20261212' }]), null);
});

test('a Substack post listed without its /p/ is followed (BRO-10337: Don Shewey\'s list was found and lost)', () => {
  const at = (p) => `https://donshewey.substack.com${p}`;
  assert.equal(movedTo(at('/2026-in-review'), [{ requestedUrl: at('/2026-in-review'), actualUrl: at('/p/2026-in-review') }]), at('/p/2026-in-review'));
  assert.equal(movedTo(at('/2026-in-review'), [{ requestedUrl: at('/2026-in-review'), actualUrl: at('/p/another-post') }]), null);
});

test('every page the finder reads follows a move, not only roundups', () => {
  const src = fs.readFileSync(new URL('./discover-collection-lists.js', import.meta.url), 'utf8');
  const main = src.slice(src.indexOf('async function main('));
  assert.ok(main.includes('readFollowingMove('));
  assert.doesNotMatch(main, /pages\.push\([^\n]*await readPage\(/);
  // The old address is remembered with the new one, so it is not paid for again every day.
  assert.match(main, /checked\[asked\.askedUrl\] = h/);
});

test('a section page is not read in place of an article under it', () => {
  const A = 'https://site.test/theater/best-of-2026';
  assert.equal(movedTo(A, [{ requestedUrl: A, actualUrl: 'https://site.test/theater' }]), null);
});

test('a later page of a forum thread that redirects to the thread is followed', () => {
  const T = 'https://forum.broadwayworld.com/thread/2026--The-Best--Worst-Lists';
  assert.equal(movedTo(`${T}/2`, [{ requestedUrl: `${T}/2`, actualUrl: T }]), T);
});

test('an unreadable roundup fails the run even when search pages loaded', () => {
  assert.match(runFailure({ attempted: 5, failures: ['fetch roundup'], roundupFailures: [`${OLD}: All scraping methods failed`] }), /roundup/);
  assert.equal(runFailure({ attempted: 5, failures: ['fetch a search hit'], roundupFailures: [] }), null);
  assert.match(runFailure({ attempted: 2, failures: ['a', 'b'], roundupFailures: [] }), /every page failed/);
  assert.equal(runFailure({ attempted: 0, failures: [], roundupFailures: [] }), null);
});

test('a shorter byline for a list already present is the same list', () => {
  const { sameListByByline } = require('./discover-collection-lists.js');
  const lists = [
    { outlet: 'USA TODAY', critic: 'Patrick Ryan, Moises Mendez II, Morgan Evans' },
    { outlet: 'Vulture', critic: 'Sara Holdren' },
  ];
  assert.equal(sameListByByline(lists, 'USA TODAY', 'Patrick Ryan'), true);
  assert.equal(sameListByByline(lists, 'USA Today', 'Morgan Evans'), true);
  assert.equal(sameListByByline(lists, 'Vulture', 'Jackson McHenry'), false);
  assert.equal(sameListByByline(lists, 'The New York Times', 'Patrick Ryan'), false);
  // Same surname, different critic, same outlet: a separate list.
  assert.equal(sameListByByline(lists, 'USA TODAY', 'Kelly Ryan'), false);
});

test('merge does not add USA TODAY twice under a shorter byline', () => {
  const page = 'Patrick Ryan USA TODAY Downstate Othello The Wild Party';
  const collection = { year: 2026, lists: [{ id: 'usat', outlet: 'USA TODAY', critic: 'Patrick Ryan, Moises Mendez II, Morgan Evans', url: 'https://usatoday.com/x', entries: [] }], autoDiscover: { roundupUrls: ['https://forum.example.com/t'] } };
  const raw = { outlet: 'USA TODAY', critic: 'Patrick Ryan', url: 'https://usatoday.com/other-copy', entries: ['Downstate', 'The Wild Party', 'Othello'], pageText: page, source: 'https://forum.example.com/t' };
  const r = mergeExtracted(collection, [raw], SHOWS, '2026-12-14');
  assert.equal(r.added.length, 0);
  assert.equal(r.skipped.length, 0); // dropped as the same list, not rejected for another reason
});

test('a list known only from a forum post, with no article link, is not added', () => {
  const page = 'Jane Critic Example Outlet Downstate Othello The Wild Party';
  const collection = { year: 2026, lists: [], autoDiscover: { roundupUrls: ['https://forum.example.com/t'] } };
  const raw = { outlet: 'Example Outlet', critic: 'Jane Critic', url: 'https://forum.example.com/t', entries: ['Downstate', 'The Wild Party', 'Old Show'], pageText: page + ' Old Show', source: 'https://forum.example.com/t' };
  const r = mergeExtracted(collection, [raw], SHOWS, '2026-12-14');
  assert.equal(r.added.length, 0);
  assert.match(r.skipped[0].why, /forum/);
});

test('a name spelled one letter differently is the same critic (BRO-9471)', () => {
  const { nearlySame, sameListByByline } = require('./discover-collection-lists.js');
  assert.equal(nearlySame('jonathan mandel', 'jonathan mandell'), true);
  assert.equal(nearlySame('sarah holdren', 'sara holdren'), true);
  assert.equal(nearlySame('sara holdren', 'jackson mchenry'), false);
  assert.equal(nearlySame('moises mendez', 'maria mendes'), false);
  assert.equal(nearlySame('ann li', 'ann lu'), false);
  // Without a shared article, near names stay separate lists (Jane and Janet Smith).
  assert.equal(sameListByByline([{ outlet: 'Variety', critic: 'Jane Smith' }], 'Variety', 'Janet Smith'), false);
});

test('merge does not add New York Theater twice as "Mandel" (BRO-9471)', () => {
  const url = 'https://newyorktheater.me/2026/11/25/top-10/';
  const page = 'Jonathan Mandel New York Theater Downstate Othello The Wild Party';
  const collection = { year: 2026, lists: [{ id: 'nyth', outlet: 'New York Theater', critic: 'Jonathan Mandell', url, source: 'manual', entries: [] }], autoDiscover: { roundupUrls: ['https://forum.example.com/t'] } };
  const raw = { outlet: 'New York Theatre', critic: 'Jonathan Mandel', url, entries: ['Downstate', 'The Wild Party', 'Othello'], pageText: page, source: 'https://forum.example.com/t' };
  assert.equal(mergeExtracted(collection, [raw], SHOWS, '2026-12-15').added.length, 0);
  // A near name on a DIFFERENT article is another critic's list and is added.
  const other = { ...raw, critic: 'Jonathan Mandela', url: 'https://newyorktheater.me/other/', pageText: page + ' Jonathan Mandela' };
  assert.equal(mergeExtracted(collection, [other], SHOWS, '2026-12-15').added.length, 1);
});

test('only lists the page could not vouch for get their article read (BRO-9471)', () => {
  const { articleLinksToFollow } = require('./discover-collection-lists.js');
  const page = 'Helen Shaw NYT Downstate Othello The Wild Party TheQuibbler';
  const good = ['Downstate', 'Othello', 'The Wild Party'];
  const lists = [
    { outlet: 'AV Club', critic: 'TheQuibbler', url: 'https://avclub.com/favorite-live-shows-2026?x=1', entries: good },
    { outlet: 'Slant', critic: 'Dan', url: 'https://forum.example.com/t', entries: good },
    { outlet: 'NYT', critic: 'Helen Shaw', url: 'https://www.nytimes.com/new-list.html', entries: good },
    { outlet: 'EW', critic: 'Dalton', url: 'https://ew.com/old', entries: good },
    { outlet: 'Gone', critic: 'Gone', url: 'https://gone.example.com/x', entries: good },
    { outlet: 'Reddit', critic: 'Someone', url: 'https://www.reddit.com/r/Broadway/x', entries: good },
    { outlet: 'Bad', critic: 'No Url', url: '', entries: good },
  ];
  const out = articleLinksToFollow(lists, page, {
    readUrls: ['https://forum.example.com/t'],
    listUrls: ['https://ew.com/old'],
    followState: { 'https://gone.example.com/x': { tries: 3 } },
  });
  // NYT is valid as read, so it is merged without an extra fetch.
  assert.deepEqual(out, ['https://avclub.com/favorite-live-shows-2026']);
});

test('live data: no article appears twice under a near-identical byline (BRO-9471)', () => {
  const fs = require('node:fs');
  const { nearlySame, bylineNames, cleanUrl } = require('./discover-collection-lists.js');
  const data = JSON.parse(fs.readFileSync(new URL('../data/collections.json', import.meta.url), 'utf8'));
  for (const [slug, c] of Object.entries(data.collections)) {
    const lists = c.lists || [];
    for (let i = 0; i < lists.length; i++) for (let j = i + 1; j < lists.length; j++) {
      const a = lists[i], b = lists[j];
      if (cleanUrl(a.url) !== cleanUrl(b.url)) continue;
      const dup = bylineNames(a.critic).some(n => bylineNames(b.critic).some(m => nearlySame(n, m)));
      assert.ok(!dup, `${slug}: "${a.outlet} / ${a.critic}" and "${b.outlet} / ${b.critic}" are the same article and nearly the same name`);
    }
  }
});

test('a two-writer byline is checked name by name against the page (BRO-9471)', () => {
  const page = 'The A.V. Club news editor Drew Gillis led this, with picks by Saloni Gajjar. Downstate Othello The Wild Party';
  const list = { outlet: 'The A.V. Club', critic: 'Drew Gillis and Saloni Gajjar', url: 'https://www.avclub.com/x', entries: ['Downstate', 'Othello', 'The Wild Party'] };
  assert.equal(invalidReason(list, page), null);
  assert.equal(invalidReason({ ...list, critic: 'Drew Gillis and Made Up' }, page), 'critic not named on the page');
});

test('BRO-9069: a run that had not begun by the list date does not make the title ambiguous', () => {
  const shows = [
    { id: 'degenerates-off-broadway-2026', title: 'Degenerates', category: 'off-broadway', openingDate: '2026-09-29', closingDate: '2026-11-01' },
    { id: 'degenerates-dec-jan-off-broadway-2026', title: 'Degenerates', category: 'off-broadway', openingDate: null, previewsStartDate: '2026-12-22' },
  ];
  assert.equal(matchShowId('Degenerates', shows, 2026, '2026-12-09'), 'degenerates-off-broadway-2026');
  // After the second run began previews but before it opened, critics can only have
  // reviewed the run that opened (Dec 22, 2026: Hempstead, Stewart and both staff lists).
  assert.equal(matchShowId('Degenerates', shows, 2026, '2026-12-28'), 'degenerates-off-broadway-2026');
  // Once both runs have opened, a list could mean either: stay ambiguous.
  assert.equal(matchShowId('Degenerates', [shows[0], { ...shows[1], openingDate: '2026-12-26' }], 2026, '2026-12-28'), null);
  // No list date: no tiebreak.
  assert.equal(matchShowId('Degenerates', shows, 2026), null);
  // A placeholder openingDate (copied from previews) is not an opening (live data, 2026-12-22).
  const fallback = { ...shows[1], openingDate: '2026-12-15', previewsStartDate: '2026-12-15', openingDateSource: 'previews-fallback' };
  assert.equal(matchShowId('Degenerates', [shows[0], fallback], 2026, '2026-12-22'), 'degenerates-off-broadway-2026');
});

test('staff lists (owner 2026-12-22) are accepted with a staff byline, unranked, and marked staff', () => {
  const pageText = 'The best 15 shows of 2026, according to the Playbill team. Downstate. The Wild Party. Othello.';
  const staff = { outlet: 'Playbill', critic: 'Playbill staff', staff: true, url: 'https://playbill.com/x', ranked: true, entries: ['Downstate', 'The Wild Party', 'Othello'], pageText };
  assert.equal(invalidReason(staff, pageText), null, 'no single named critic needed for a staff list');
  assert.equal(invalidReason({ ...staff, critic: 'Diep Tran' }, pageText), 'staff list without a staff byline');
  assert.equal(invalidReason({ ...staff, staff: false }, pageText), 'unsigned list', 'without the staff flag the old rule stands');
  const { added } = mergeExtracted({ year: 2026, lists: [] }, [staff], SHOWS, '2026-12-17');
  assert.equal(added.length, 1);
  assert.equal(added[0].staff, true);
  assert.equal(added[0].ranked, false, 'a staff list is never ranked');
});

test('a typo within two letters matches one show; short titles never fuzz', () => {
  const shows = [
    { id: 'joe-turner', title: "Joe Turner's Come and Gone", category: 'broadway', openingDate: '2026-04-20' },
    { id: 'hair', title: 'Hair', category: 'broadway', openingDate: '2026-04-20' },
  ];
  assert.equal(matchShowId('Jue Turner Come and Gone', shows, 2026), 'joe-turner');
  assert.equal(matchShowId('Heir', shows, 2026), null);
  assert.equal(matchShowId('Some Other Show Entirely', shows, 2026), null);
});

test('TheaterMania spellings fold to one outlet (Theatremania split it, Dec 2026)', () => {
  assert.equal(shortOutlet('Theatremania'), shortOutlet('TheaterMania'));
});

test('staff lists keep the anti-fabrication checks and dedupe by article (ship-check)', () => {
  const pageText = 'The Playbill team picks: Downstate. The Wild Party. Othello.';
  const base = { outlet: 'Playbill', critic: 'Playbill staff', staff: true, ranked: false, entries: ['Downstate', 'The Wild Party', 'Othello'] };
  assert.equal(invalidReason({ ...base, url: 'https://p/a', entries: ['Downstate', 'Gone', 'Elsewhere'] }, pageText), 'shows not on the page');
  assert.equal(invalidReason({ ...base, url: 'https://r/a', outlet: 'Reddit', critic: 'Reddit staff' }, pageText), 'staff list outlet not named on the page');
  const lists = [{ ...base, url: 'https://p/a', pageText }, { ...base, url: 'https://p/b', pageText }, { ...base, url: 'https://p/a?utm=x', pageText }];
  const { added } = mergeExtracted({ year: 2026, lists: [] }, lists, SHOWS, '2026-12-17');
  assert.equal(added.length, 2, 'two articles from one outlet are two lists; the same article twice is one');
});

test('typo matching: one letter for mid-length titles, so Dog Day never becomes Doll Day', () => {
  const shows = [{ id: 'doll', title: 'Doll Day Afternoon', category: 'off-broadway', openingDate: '2026-03-01' }];
  assert.equal(matchShowId('Dog Day Afternoon', shows, 2026), null);
  assert.equal(matchShowId('Doll Day Afternon', shows, 2026), 'doll');
});

test('an article ranking performances or moments is not a best-shows list (BRO-10337)', () => {
  const { ranksOtherThanShows } = require('./discover-collection-lists.js');
  for (const u of ['https://www.theatermania.com/news/the-10-best-off-broadway-performances-of-2026_1861516/', 'https://www.theatermania.com/news/the-10-best-new-york-theater-moments-of-2026_1862410/', 'https://x.com/the-10-best-broadway-debuts-of-2026_1861514', 'https://x.com/best-performances-2026/93135307007/']) assert.ok(ranksOtherThanShows(u), u);
  for (const u of ['https://www.theatermania.com/news/the-5-best-broadway-shows-of-2026_1861455/', 'https://x.com/performances/best-theater-2026', 'https://x.com/best-shows-and-performances-of-2026', 'https://x.com/the-best-theater-and-performances-of-2026', 'not a url']) assert.ok(!ranksOtherThanShows(u), u);
  const base = { outlet: 'TheaterMania', critic: 'Zachary Stewart', url: 'https://www.theatermania.com/news/the-10-best-new-york-theater-moments-of-2026_1862410/', entries: ['Downstate', 'The Wild Party', 'Othello'] };
  assert.equal(invalidReason(base), 'article ranks performances or moments, not shows');
});

test('a byline that is only the outlet name is refused (BRO-10337)', () => {
  const base = { outlet: 'The A.V. Club', url: 'https://www.avclub.com/a', entries: ['Downstate', 'The Wild Party', 'Othello'] };
  assert.equal(invalidReason({ ...base, critic: 'AV Club' }), 'byline is only the outlet name');
  assert.equal(invalidReason({ ...base, critic: 'Drew Gillis' }), null);
});

const FIVE = ['Alpha Play', 'Bravo Play', 'Charlie Play', 'Delta Play', 'Echo Play', 'Foxtrot Play', 'Golf Play'];
const FIVE_SHOWS = FIVE.map((title, i) => ({ id: `s${i}`, title, category: 'off-broadway', openingDate: '2026-04-01' }));

test('one staff list under two URLs and spellings is added once (BRO-10337)', () => {
  const a = { outlet: 'New York Theatre Guide', critic: 'New York Theatre Guide staff', staff: true, ranked: false, url: 'https://g.com/news/news/best', entries: FIVE.slice(0, 5) };
  const b = { ...a, outlet: 'New York Theater Guide', critic: 'New York Theater Guide staff', url: 'https://g.com/news/best' };
  assert.equal(mergeExtracted({ year: 2026, lists: [] }, [a, b], FIVE_SHOWS, '2026-12-17').added.length, 1);
  const other = { ...b, entries: ['Echo Play', 'Foxtrot Play', 'Golf Play'] };
  assert.equal(mergeExtracted({ year: 2026, lists: [] }, [a, other], FIVE_SHOWS, '2026-12-17').added.length, 2, 'different shows are a second list');
});

test('two critics in one article stay two lists unless the picks are the same (BRO-10337)', () => {
  const a = { outlet: 'Vulture', critic: 'Sara Holdren', ranked: true, url: 'https://v.com/best', entries: FIVE.slice(0, 5) };
  const n = entries => mergeExtracted({ year: 2026, lists: [] }, [a, { ...a, critic: 'Jackson McHenry', entries }], FIVE_SHOWS, '2026-12-17').added.length;
  assert.equal(n(FIVE.slice(2)), 2, '3 of 5 shared');
  assert.equal(n(FIVE.slice(0, 6)), 1, 'all but one shared');
  assert.equal(n(FIVE.slice(0, 5)), 1);
  assert.equal(n(FIVE.slice(0, 7)), 2, "a short list inside a colleague's longer one is still its own list");
});

test('an article that ranks moments is not opened for a paid read (BRO-10337)', () => {
  const { articleLinksToFollow } = require('./discover-collection-lists.js');
  const l = { outlet: 'TheaterMania', critic: 'Somebody', entries: FIVE };
  assert.deepEqual(articleLinksToFollow([{ ...l, url: 'https://t.com/the-10-best-theater-moments-of-2026' }, { ...l, url: 'https://t.com/the-best-shows-of-2026' }], ''), ['https://t.com/the-best-shows-of-2026']);
});

test('a list removed by hand does not come back, but a new article by that critic is added (BRO-10337)', () => {
  const roundup = 'https://bww.com/roundup';
  const gone = { outlet: 'TheaterMania', critic: 'Zachary Stewart', url: 'https://t.com/a' };
  const collection = { year: 2026, lists: [], autoDiscover: { roundupUrls: [roundup], removedLists: [gone] } };
  const n = url => mergeExtracted(collection, [{ ...gone, url, source: roundup, ranked: true, entries: FIVE.slice(0, 5) }], FIVE_SHOWS, '2026-12-17').added.length;
  assert.equal(n('https://t.com/a?utm=1'), 0);
  assert.equal(n('http://www.t.com/a/'), 0, 'same article, other spelling of the address');
  assert.equal(n(roundup), 0, 'reported by a roundup with no article link');
  assert.equal(n('https://othersite.com/top-10-lists'), 0, 'reported by a page that is not a listed roundup');
  assert.equal(n('https://www.t.com/his-real-list'), 1);
});

test('live data: no list is counted twice, and every list ranks shows (BRO-10337)', () => {
  const fs = require('node:fs');
  const { isCopyOf, ranksOtherThanShows } = require('./discover-collection-lists.js');
  const data = JSON.parse(fs.readFileSync(new URL('../data/collections.json', import.meta.url), 'utf8'));
  for (const [slug, c] of Object.entries(data.collections)) {
    if (c.kind !== 'critic-lists') continue;
    const lists = c.lists || [];
    for (const l of lists) assert.notEqual(invalidReason({ ...l, entries: l.entries.map(e => e.title) }), 'byline is only the outlet name', `${slug}: ${l.id}`);
    for (const l of lists) assert.ok(!ranksOtherThanShows(l.url), `${slug}: "${l.outlet} / ${l.critic}" ranks something other than shows`);
    for (let i = 0; i < lists.length; i++) for (let j = i + 1; j < lists.length; j++) {
      assert.ok(!isCopyOf(lists[i], lists[j]), `${slug}: "${lists[i].critic}" and "${lists[j].critic}" are the same ${lists[i].outlet} list`);
    }
  }
});

test('a self-published list counts only when we carry reviews by the writer (BRO-10525)', () => {
  const { knownCriticNames } = require('./discover-collection-lists.js');
  const knownCritics = knownCriticNames([{ criticName: 'Don Shewey' }, { criticName: 'Emily Known' }]);
  const run = (over, opts = { knownCritics }) => mergeExtracted({ year: 2026, lists: [] },
    [{ outlet: 'My Notes', critic: 'Pat Nobody', url: 'https://pat.substack.com/p/2026', ranked: false, entries: FIVE.slice(0, 5), ...over }], FIVE_SHOWS, '2026-12-17', opts);
  const refused = run({});
  assert.equal(refused.added.length, 0);
  assert.match(refused.skipped[0].why, /self-published/);
  assert.equal(run({ critic: 'Don Shewey' }).added.length, 1, 'a critic we carry');
  assert.equal(run({ critic: 'Dr. Emily Known' }).added.length, 1, 'an honorific does not hide a critic we carry');
  assert.equal(run({ critic: 'Pat Nobody and Don Shewey' }).added.length, 1, 'shared byline, one known');
  assert.equal(run({ url: 'https://defector.com/best-2026' }).added.length, 1, 'a publication of its own is not judged by this rule');
  assert.equal(run({ url: 'https://notsubstack.com.example.org/p' }).added.length, 1, 'only the platform host itself');
  assert.equal(run({}, {}).added.length, 1, 'no review data: the rule is off');
});

test('every self-published list on the live pages is by a critic we carry (BRO-10525)', { skip: !fs.existsSync(new URL('../data/reviews.json', import.meta.url)) && 'no review data here' }, () => {
  const { unknownSelfPublisher, knownCriticNames } = require('./discover-collection-lists.js');
  const raw = JSON.parse(fs.readFileSync(new URL('../data/reviews.json', import.meta.url), 'utf8'));
  const known = knownCriticNames(Array.isArray(raw) ? raw : raw.reviews);
  const { collections } = JSON.parse(fs.readFileSync(new URL('../data/collections.json', import.meta.url), 'utf8'));
  const bad = Object.entries(collections).flatMap(([slug, c]) => (c.lists || []).filter(l => unknownSelfPublisher(l, known)).map(l => `${slug}: ${l.outlet} / ${l.critic}`));
  assert.deepEqual(bad, []);
});
