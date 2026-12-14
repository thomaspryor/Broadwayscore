import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { parseRoundupEntries, roundupTitles, roundupSlot, normalizeRoundupUrl } = require('./wos-roundup.js');
const { matchRoundups } = require('./we-major-recovery.js');

// Shapes copied from real WOS round-up bodies (2010, 2011-12, 2013-14); quotes replaced.
const BODY_2011 = `<p>Opened at the West End's Piccadilly Theatre last night.</p><hr/>
<p><b>Michael Coveney<br/><a href="/legacy/redirect/E1/">Whatsonstage.com</a><br/><font>&#9733;&#9733;&#9733;</font></b></p><p>"quote"</p>
<p><b>Quentin Letts<br/><a href="http://www.dailymail.co.uk/tvshowbiz/reviews/article-1/Ghost.html?ito=feeds-newsxml"><i>Daily Mail</i></a><br/><font>&#9733;&#9733;&#9733;</font></b></p><p>"quote"</p>
<p><b>Michael Billington<br/><a href="http://www.guardian.co.uk/stage/2011/jul/19/ghost-the-musical-review"><i>Guardian</i></a><br/><font>&#9733;&#9733;</font></b></p><p>"quote"</p>
<p><b>Dominic Maxwell<br/><i>The Times</i><br/><font>&#9733;&#9733;</font></b></p><p>"quote"</p>`;

const BODY_2010 = `<ul><li><b>Quentin Letts in the <i><a href="http://www.dailymail.co.uk/tvshowbiz/article-2/Flashdance.html">Daily Mail</a></i> <font>&#9733;&#9733;&#9733;</font></b> - "quote with a <a href="/search/?term=x">link</a>"</li>
<li><b>Libby Purves in The Times (three stars)</b> - "quote"</li></ul>`;

const BODY_2013 = `<p>Opened at the Prince Edward Theatre.</p>
<p><strong>Michael Billington</strong><br/><strong><em><a href="http://www.theguardian.com/stage/2013/dec/13/x-review">The Guardian</a></em></strong> <br/>★★★★</p><p>quote</p>
<p><strong>Henry Hitchings</strong><br/><a href="http://www.standard.co.uk/goingout/theatre/x-review-1.html"><strong><em>Evening Standard</em></strong></a><br/>&#9733;&#9733;&#9733;</p><p>"quote"</p>
<p><strong>Susannah Clapp</strong><br/><a href="http://www.theguardian.com/stage/2013/dec/15/x-observer"><em>Observer</em></a><br/>★★★</p>`;

test('2011-12 layout: critic, outlet, link and stars per <b>; WOS and unlinked Times kept without a URL', () => {
  const e = parseRoundupEntries(BODY_2011);
  assert.deepEqual(e.map(x => [x.critic, x.slot, x.stars]), [
    ['Michael Coveney', null, 3], ['Quentin Letts', 'daily-mail', 3], ['Michael Billington', 'guardian', 2], ['Dominic Maxwell', 'times', 2],
  ]);
  assert.equal(e[1].url, 'https://www.dailymail.co.uk/tvshowbiz/reviews/article-1/Ghost.html', 'tracking query dropped, https');
  assert.equal(e[2].url, 'https://www.theguardian.com/stage/2011/jul/19/ghost-the-musical-review', 'old guardian host moved');
  assert.equal(e[3].url, null);
});

test('2010 layout: "Critic in the Outlet" inside one <b>; worded stars read; quote links ignored', () => {
  const e = parseRoundupEntries(BODY_2010);
  assert.deepEqual(e.map(x => [x.critic, x.outlet, x.slot, x.stars, !!x.url]), [
    ['Quentin Letts', 'Daily Mail', 'daily-mail', 3, true], ['Libby Purves', 'Times', 'times', 3, false],
  ]);
});

test('2013+ layout: header paragraph with two <strong>s is one entry; Observer is not the Guardian', () => {
  const e = parseRoundupEntries(BODY_2013);
  assert.deepEqual(e.map(x => [x.critic, x.slot, x.stars]), [
    ['Michael Billington', 'guardian', 4], ['Henry Hitchings', 'standard', 3], ['Susannah Clapp', 'observer', 3],
  ]);
});

test('slots: Sunday papers and unknown outlets fill nothing; thisislondon is the Standard', () => {
  assert.equal(roundupSlot('Sunday Times', 'https://www.thetimes.co.uk/x'), null);
  assert.equal(roundupSlot('Mail on Sunday', 'https://www.dailymail.co.uk/x'), null);
  assert.equal(roundupSlot('Times', 'https://www.thesundaytimes.co.uk/sto/culture/x'), null, 'a generic Times label on a Sunday Times link');
  assert.equal(roundupSlot('Daily Express', 'https://www.express.co.uk/x'), null);
  assert.equal(roundupSlot('', 'http://www.thisislondon.co.uk/theatre/review-1.do'), null, 'no outlet name: the link alone never names the outlet');
  assert.equal(roundupSlot('This is London', 'http://www.thisislondon.co.uk/theatre/review-1.do'), 'standard');
  assert.equal(roundupSlot('Financial Times', null), 'ft');
  assert.equal(normalizeRoundupUrl('/legacy/redirect/E1/'), null);
});

test('titles from the post title italics and legacy listing links', () => {
  const post = { title: { rendered: 'Review Round-up: <i>Ghost</i> Reincarnated' }, acf: { body: '<i><a href="/legacy/redirect/L1/">Ghost the Musical</a></i> opened' } };
  assert.deepEqual(roundupTitles(post), ['Ghost', 'Ghost the Musical']);
});

const SHOW = { id: 'ghost-the-musical-west-end-2011', title: 'Ghost the Musical', venue: 'Piccadilly Theatre', openingDate: '2011-07-19', previewsStartDate: '2011-06-24' };
const POST = { date: '2011-07-20T00:00:03', link: 'https://www.whatsonstage.com/news/review-round-up-ghost_8216/', title: { rendered: 'Review Round-up: <i>Ghost</i>' }, acf: { body: `<i><a href="/legacy/redirect/L1/">Ghost the Musical</a></i>${BODY_2011}` } };

test('matchRoundups: linked critics fill only missing slots, dated by the round-up', () => {
  const rows = [{ id: SHOW.id, missing: ['guardian', 'daily-mail', 'times', 'telegraph'] }];
  const c = matchRoundups(rows, [SHOW], [POST]);
  assert.deepEqual(c.map(x => x.slot).sort(), ['daily-mail', 'guardian'], 'times has no link; telegraph not in the round-up');
  assert.equal(c[0].posts[0].date, '2011-07-20');
  const held = matchRoundups([{ id: SHOW.id, missing: ['telegraph'] }], [SHOW], [POST]);
  assert.equal(held.length, 0, 'a slot we already hold is never a candidate');
});

test('matchRoundups: another production (outside the date window, or another venue among two) is not matched', () => {
  const rows = [{ id: SHOW.id, missing: ['guardian', 'daily-mail'] }];
  assert.equal(matchRoundups(rows, [SHOW], [{ ...POST, date: '2013-03-01T00:00:00' }]).length, 0, 'outside [opening-14d, opening+60d]');
  const elsewhere = { ...POST, link: 'other', acf: { body: `<i><a href="/legacy/redirect/L2/">Ghost the Musical</a></i> opened at the Manchester Opera House. ${BODY_2011}` } };
  const both = matchRoundups(rows, [SHOW], [POST, elsewhere]);
  assert.ok(both.every(c => c.roundup === POST.link), 'two title+date hits: only the one naming our venue counts');
});

test('2013+ headlines: <em> titles, else the plain headline, only for titles of 6+ letters (never the URL slug)', () => {
  assert.deepEqual(roundupTitles({ title: { rendered: 'Is <em>Stephen Ward</em> a hit?' }, acf: { body: '' } }), ['Stephen Ward']);
  const show = { id: 'coriolanus-west-end-2013', title: 'Coriolanus', venue: 'Prince Edward Theatre', openingDate: '2013-12-17' };
  const post = { date: '2013-12-18T10:00:00', link: 'x', title: { rendered: 'Tom Hiddleston impresses with &#39;compelling&#39; Coriolanus' },
    acf: { body: `<p><strong>Michael Coveney</strong><br/><strong><em><a href="http://www.whatsonstage.com/london-theatre/reviews/12-2013/coriolanus-donmar-warehouse_33011.html">WhatsOnStage</a></em></strong><br/>★★★★</p>${BODY_2013}` } };
  assert.deepEqual(matchRoundups([{ id: show.id, missing: ['guardian'] }], [show], [post]).map(c => c.slot), ['guardian']);
  const hair = { ...show, id: 'hair-west-end-2013', title: 'Hair' };
  const hairPost = { ...post, title: { rendered: 'Critics let their hair down for a new comedy' } };
  assert.equal(matchRoundups([{ id: hair.id, missing: ['guardian'] }], [hair], [hairPost]).length, 0);
});

test('matchRoundups: a lone hit naming another theatre, or a link to another outlet\'s site, is dropped', () => {
  const rows = [{ id: SHOW.id, missing: ['guardian', 'daily-mail'] }];
  const elsewhere = { ...POST, acf: { body: `<i><a href="/legacy/redirect/L2/">Ghost the Musical</a></i> opened at the Manchester Opera House. ${BODY_2011.replace("the West End's Piccadilly Theatre", 'Manchester')}` } };
  assert.equal(matchRoundups(rows, [SHOW], [elsewhere]).length, 0, 'one title+date hit that names a different venue');
  const mislabelled = { ...POST, acf: { body: `<i><a href="/legacy/redirect/L1/">Ghost the Musical</a></i><b>Michael Billington<br/><a href="http://www.standard.co.uk/x-review.html"><i>The Guardian</i></a><br/><font>★★</font></b>` } };
  assert.equal(matchRoundups([{ id: SHOW.id, missing: ['guardian'] }], [SHOW], [mislabelled]).length, 0, 'Guardian label on a standard.co.uk link');
});

test('matchRoundups: every linked critic for a slot is kept, so a dead first link is not the end', () => {
  const two = { ...POST, acf: { body: `<i><a href="/legacy/redirect/L1/">Ghost the Musical</a></i>`
    + `<b>Michael Billington<br/><a href="http://www.guardian.co.uk/stage/2011/jul/20/a"><i>The Guardian</i></a><br/><font>★★</font></b>`
    + `<b>Lyn Gardner<br/><a href="http://www.guardian.co.uk/stage/2011/jul/20/b"><i>The Guardian</i></a><br/><font>★★★</font></b>` } };
  const c = matchRoundups([{ id: SHOW.id, missing: ['guardian'] }], [SHOW], [two]);
  assert.equal(c.length, 1);
  assert.deepEqual(c[0].posts.map(p => p.critic), ['Michael Billington', 'Lyn Gardner']);
});

test('BRO-9311: a transfer\'s first-run round-up is found, and once priorRuns declares that run its critics are candidates', () => {
  const { findPriorRunCandidates } = require('./we-major-recovery.js');
  const show = { id: 'chariots-of-fire-west-end-2012', title: 'Chariots of Fire', venue: 'Gielgud Theatre', category: 'west-end',
    discoverySource: 'we-historical:theatricalia', openingDate: '2012-07-03', previewsStartDate: '2012-07-03' };
  const hampstead = { date: '2012-05-24T00:00:00', link: 'https://www.whatsonstage.com/news/review-round-up-chariots-of-fire_4127/',
    title: { rendered: 'Review Round-up: <i>Chariots of Fire</i> takes the silver' },
    acf: { body: `<i><a href="/legacy/redirect/L9/">Chariots of Fire</a></i> opened at Hampstead Theatre last night.<b>Michael Billington<br/><a href="http://www.guardian.co.uk/stage/2012/may/22/chariots-of-fire-review"><i>The Guardian</i></a><br/><font>★★★</font></b>` } };
  const found = findPriorRunCandidates([show], [hampstead]);
  assert.equal(found.length, 1);
  assert.ok(found[0].venuesNamed.includes('Hampstead Theatre'));
  const rows = [{ id: show.id, missing: ['guardian'] }];
  assert.equal(matchRoundups(rows, [show], [hampstead]).length, 0, 'undeclared: 40 days before the Gielgud run, outside its window');
  const declared = { ...show, priorRuns: [{ openingDate: '2012-05-23', closingDate: '2012-06-15', venue: 'Hampstead Theatre' }] };
  const c = matchRoundups(rows, [declared], [hampstead]);
  assert.deepEqual(c.map(x => x.slot), ['guardian']);
  assert.equal(findPriorRunCandidates([declared], [hampstead]).length, 0, 'a declared run is not reported again');
  const optOut = { ...declared, priorRuns: [{ ...declared.priorRuns[0], inheritReviews: false }] };
  assert.equal(matchRoundups(rows, [optOut], [hampstead]).length, 0, 'inheritReviews:false is a separate production');
});

test('BRO-9311 review fixes: comma venues match, prior-run window stops before the West End run, fetch starts early enough', () => {
  const { roundupFetchStart } = require('./we-major-recovery.js');
  const vanya = { id: 'uncle-vanya-west-end-2012', title: 'Uncle Vanya', venue: 'Vaudeville Theatre', category: 'west-end',
    discoverySource: 'we-historical:theatricalia', openingDate: '2012-11-08',
    priorRuns: [{ openingDate: '2012-04-11', closingDate: '2012-10-31', venue: 'Minerva Theatre, Chichester' }] };
  const chichester = { date: '2012-04-12T00:00:00', link: 'https://www.whatsonstage.com/news/review-round-up-vanya_1/',
    title: { rendered: 'Review Round-up: <i>Uncle Vanya</i> at Chichester' },
    acf: { body: `<i>Uncle Vanya</i> opened at the Minerva Theatre in Chichester last night.<b>Michael Billington<br/><a href="http://www.guardian.co.uk/stage/2012/apr/12/uncle-vanya-review"><i>The Guardian</i></a></b>` } };
  // The West End round-up names the first house too ("transfers from the Minerva"), 6 days into the clamped-off tail.
  const westEnd = { date: '2012-11-06T00:00:00', link: 'https://www.whatsonstage.com/news/review-round-up-vanya_2/',
    title: { rendered: 'Review Round-up: <i>Uncle Vanya</i> transfers' },
    acf: { body: `<i>Uncle Vanya</i> transferred from the Minerva Theatre to the Vaudeville Theatre last night.<b>Henry Hitchings<br/><a href="https://www.standard.co.uk/goingout/theatre/uncle-vanya-review-1.html"><i>Evening Standard</i></a></b>` } };
  const rows = [{ id: vanya.id, missing: ['guardian', 'standard'] }];
  const got = matchRoundups(rows, [vanya], [chichester, westEnd]);
  assert.deepEqual(got.map(c => [c.slot, c.roundup]).sort(), [['guardian', chichester.link], ['standard', westEnd.link]],
    'Minerva matched through "Minerva Theatre, Chichester"; the West End round-up goes to the West End run only');
  // Fetch start: a season earlier when a declared first run opened before the season, else 240 days back.
  assert.equal(roundupFetchStart([vanya], rows, '2012-09-01'), '2012-01-05');
  assert.equal(roundupFetchStart([{ ...vanya, priorRuns: [{ openingDate: '2011-06-01', venue: 'Minerva Theatre' }] }], rows, '2012-09-01'), '2011-05-18');
  assert.equal(roundupFetchStart([vanya], [], '2012-09-01'), '2012-01-05', 'rows outside the run do not move it');
});

test('BRO-9311: the transfer finder ignores a character or landmark that shares a short theatre name', () => {
  const { findPriorRunCandidates } = require('./we-major-recovery.js');
  const gypsy = { id: 'gypsy-west-end-2015', title: 'Gypsy', venue: 'Savoy Theatre', category: 'west-end',
    discoverySource: 'we-historical:theatricalia', openingDate: '2015-04-15' };
  const roundup = (body) => ({ date: '2014-10-16T00:00:00', link: 'https://www.whatsonstage.com/news/x/', title: { rendered: 'Review Round-up: <i>Gypsy</i>' }, acf: { body } });
  const rosesOnly = [gypsy, { id: 'r', title: 'Other', venue: 'Rose Theatre', category: 'west-end' }];
  assert.equal(findPriorRunCandidates(rosesOnly, [roundup('Imelda Staunton is Mama Rose in <i>Gypsy</i>.')]).length, 0);
  const named = findPriorRunCandidates(rosesOnly, [roundup('<i>Gypsy</i> opened at the Rose Theatre in Kingston.')]);
  assert.deepEqual(named.map(c => c.venuesNamed), [['Rose Theatre']]);
});
