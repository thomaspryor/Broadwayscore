// BRO-10083: extensions announced in articles we hold must be compared with shows.json.
// Fixtures quote the date sentences of the real held files, not whole articles (private repo).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { heldExtensionClaim } = require('./held-extension-claims.js');
const { heldExtensions } = require('../audit-closing-date-claims.js');

const TODAY = '2026-12-27';
const claim = (show, files, todayStr = TODAY) => heldExtensionClaim(show, files, { todayStr });

const RUSSIA = { id: 'mother-russia-off-west-end-2026', title: 'Mother Russia', venue: 'Hampstead Theatre', category: 'off-west-end', status: 'open', closingDate: '2027-01-30', closingDateSource: 'TodayTix (London (West End + Off-West End)) — discovered 2026-12-12' };
const RUSSIA_ARTICLE = {
  url: 'https://theatreweekly.com/mother-russia-extends-hampstead-theatre-run-after-selling-out-before-opening/', publishDate: '2026-12-01', rejectionReason: 'not_a_review',
  fullText: 'Hampstead Theatre has extended the run of Lauren Yee’s Mother Russia following a complete sell-out. Originally scheduled to run until 30 January 2027, the UK premiere will now continue at Hampstead Downstairs until 6 February 2027, with an additional week of performances added due to demand.',
};
const LIFE = { id: 'its-a-wonderful-life-off-west-end-2026', title: 'It’s a Wonderful Life', venue: 'Jermyn Street Theatre', category: 'off-west-end', status: 'open', closingDate: '2027-01-03' };
const LIFE_ARTICLE = {
  url: 'https://theatreweekly.com/jermyn-street-theatre-extends-run-of-its-a-wonderful-life-following-sell-out-success/', publishDate: '2026-12-02',
  fullText: 'Jermyn Street Theatre has announced a one-week extension for its acclaimed production of It’s a Wonderful Life! following strong demand. The production will now continue its run until Sunday 10 January 2027.',
};

test('hit: Mother Russia, extended a week', () => {
  const c = claim(RUSSIA, [RUSSIA_ARTICLE]);
  assert.deepEqual([c.claimed, c.stored, c.source, c.from], ['2027-02-06', '2027-01-30', RUSSIA_ARTICLE.url, 'held']);
});

test('hit: It’s a Wonderful Life, extended a week', () => {
  assert.equal(claim(LIFE, [LIFE_ARTICLE]).claimed, '2027-01-10');
});

test('hit: The Choir of Man, found live by the first run', () => {
  const show = { id: 'choir', title: 'The Choir of Man', venue: 'The Arts at Marble Arch', category: 'off-west-end', status: 'open', closingDate: '2027-02-14', closingDateSource: 'run 10 December 2026 - 14 February 2027 (theatreweekly.com)' };
  const text = 'The Choir of Man has added three weeks to its Christmas season in London. The run at The Arts at Marble Arch starts on Thursday 10 December 2026 and now closes on Sunday 7 March 2027 instead of 14 February.';
  assert.equal(claim(show, [{ url: 'https://www.bestoftheatre.co.uk/blog/post/the-choir-of-man-extends-marble-arch-season-to-march-2027', publishDate: '2026-11-19', fullText: text }]).claimed, '2027-03-07');
});

test('quiet once the date is on the site or the run is over; a show closed on its stale date still counts', () => {
  assert.equal(claim({ ...RUSSIA, closingDate: '2027-02-06' }, [RUSSIA_ARTICLE]), null);
  assert.equal(claim({ ...RUSSIA, status: 'closed' }, [RUSSIA_ARTICLE], '2027-02-01').claimed, '2027-02-06');
  assert.equal(claim({ ...RUSSIA, status: 'closed' }, [RUSSIA_ARTICLE], '2027-02-07'), null);
});

test('false: KEVIN!!!!! holds a story about Rocky Horror and Kevin McHale', () => {
  const kevin = { id: 'kevin-off-broadway-2026', title: 'KEVIN!!!!!', venue: 'SoHo Playhouse', category: 'off-broadway', status: 'open', closingDate: '2027-01-03' };
  const story = { publishDate: '2026-11-29', fullText: 'Kevin McHale stars in The Rocky Horror Show at Studio 54. The show was initially a limited engagement set to close in June, but has since been extended to May 30, 2027.' };
  assert.equal(claim(kevin, [{ ...story, url: 'https://variety.com/2026/legit/news/rocky-horror-kevin-mchale-slams-maga-thanksgiving-parade-1236960425/' }]), null);
  // Even with "extends" in the URL: it never names SoHo Playhouse.
  assert.equal(claim(kevin, [{ ...story, url: 'https://example.com/rocky-horror-with-kevin-mchale-extends' }]), null);
});

test('false: Downstate extended to Feb 14, then cut back to Jan 10', () => {
  const show = { id: 'downstate-2026', title: 'Downstate', venue: 'Booth Theatre', category: 'broadway', status: 'open', closingDate: '2027-01-10', closingDateUpdatedAt: '2026-11-17' };
  const extended = { url: 'https://playbill.com/article/downstate-extends-broadway-run', publishDate: '2026-11-17', fullText: 'Downstate has extended its run at the Booth Theatre and will now play through February 14, 2027.' };
  const notice = { url: 'https://deadline.com/2026/12/downstate-broadway-closing-date-1237251802', publishDate: '2026-12-16', fullText: 'Downstate, Bruce Norris’ controversial play at the Booth Theatre, will play its final performance on January 10, 2027, more than a month earlier than expected. The play’s limited engagement was previously scheduled to end February 14.' };
  // Not vacuous: without the notice the extension is a claim.
  assert.equal(claim(show, [extended]).claimed, '2027-02-14');
  assert.equal(claim(show, [extended, notice]), null, 'the held closing notice is newer');
  assert.equal(claim({ ...show, closingDateSource: 'Playbill (Dec 16, 2026): Downstate to Close Early on Broadway' }, [extended]), null, 'the stored date is a newer announced close');
  assert.equal(claim({ ...show, humanCorrectedClosingDate: true, closingDateUpdatedAt: '2026-12-16' }, [extended]), null, 'the stored date was set by hand since');
  // Cut back, but to a date still later than ours: ours is wrong either way.
  assert.equal(claim({ ...show, closingDate: '2027-01-03' }, [extended, notice]).claimed, '2027-01-10');
  const recalls = { ...notice, fullText: `${notice.fullText} It was originally set to close January 3.` };
  assert.equal(claim({ ...show, closingDate: '2027-01-03' }, [extended, recalls]).claimed, '2027-01-10', 'a recalled old end date is not the new one');
  // The extension came after the notice: the notice no longer wins.
  assert.equal(claim(show, [{ ...extended, publishDate: '2026-12-20' }, notice]).claimed, '2027-02-14');
});

test('a passing mention, another theatre, a performer’s stint or a wrong-show file is not an extension', () => {
  assert.equal(claim(RUSSIA, [{ ...RUSSIA_ARTICLE, url: 'https://theatreweekly.com/mother-russia-review/' }]), null);
  assert.equal(claim({ ...RUSSIA, venue: 'Almeida Theatre' }, [RUSSIA_ARTICLE]), null);
  const jermyn = { ...LIFE_ARTICLE, fullText: LIFE_ARTICLE.fullText.replace('Jermyn Street Theatre', 'The Park Theatre on Clifton Street') };
  assert.equal(claim(LIFE, [jermyn]), null, 'one shared word is not the theatre');
  assert.equal(claim(RUSSIA, [{ ...RUSSIA_ARTICLE, wrongShow: true }]), null);
  assert.equal(claim(RUSSIA, [{ ...RUSSIA_ARTICLE, fullText: 'Lucy McCormick will extend her run in Mother Russia at Hampstead Theatre until 6 February 2027.' }]), null);
});

test('a wrongProduction flag does not hide it: pre-opening news often carries one', () => {
  assert.equal(claim(RUSSIA, [{ ...RUSSIA_ARTICLE, wrongProduction: true }]).claimed, '2027-02-06');
});

test('bad rows are skipped, not fatal', () => {
  assert.equal(claim(RUSSIA, [null, {}, { url: 'not a url', fullText: 'x' }, { ...RUSSIA_ARTICLE, publishDate: null }]), null);
  assert.equal(claim({ ...RUSSIA, closingDate: null }, [RUSSIA_ARTICLE]), null);
  assert.equal(claim(RUSSIA, [{ ...RUSSIA_ARTICLE, publishDate: null, firstSeenAt: '2026-12-11T04:31:54Z' }]).claimed, '2027-02-06');
});

test('the audit reports held claims until the date is fixed or checked by hand after the article', () => {
  const read = (id) => ({ [RUSSIA.id]: [RUSSIA_ARTICLE], [LIFE.id]: [LIFE_ARTICLE] })[id] || null;
  const shows = [RUSSIA, LIFE, { ...LIFE, id: 'no-files' }];
  const run = (configs) => heldExtensions(shows, read, configs, TODAY);
  assert.deepEqual([run([]).scanned, run([]).claims.map((c) => c.id)], [2, [RUSSIA.id, LIFE.id]]);
  const checked = (verifiedAt, verifiedStored = '2027-01-30') => [{}, { ambiguousAllowlist: { entries: { [RUSSIA.id]: { verifiedStored, verifiedAt } } } }];
  assert.deepEqual(run(checked('2026-12-20')).claims.map((c) => c.id), [LIFE.id]);
  assert.equal(run(checked('todo')).claims.length, 2, 'not a date');
  assert.equal(run(checked('2026-11-20')).claims.length, 2, 'checked before the article came out');
  assert.equal(run(checked('2026-12-20', '2027-01-16')).claims.length, 2, 'checked for another date');
});

test('false: the later date is already on the site as a return engagement (Degenerates)', () => {
  const sharp = { id: 'degenerates', title: 'Degenerates', venue: 'Playwrights Horizons/Peter Jay Sharp Theater', category: 'off-broadway', status: 'closed', closingDate: '2026-11-08' };
  const rubin = { ...sharp, id: 'degenerates-dec-jan', status: 'open', closingDate: '2027-01-24' };
  const article = { url: 'https://www.theatrereviews.com/degenerates-at-playwrights-horizons-peter-jay-sharp-theater-extended-through-sunday-january-24-2027/', publishDate: '2026-11-11', fullText: 'Degenerates at Playwrights Horizons Peter Jay Sharp Theater (Extended through Sunday, January 24, 2027).' };
  const read = (id) => (id === 'degenerates' ? [article] : null);
  assert.equal(heldExtensions([sharp], read, [], TODAY).claims.length, 1, 'a closed show whose run went on is reported');
  assert.equal(heldExtensions([sharp, rubin], read, [], TODAY).claims.length, 0);
});
