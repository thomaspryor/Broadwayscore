// BRO-10421: seven past first-pass misses, each refused because "<outlet>--unknown.json" held a flagged old record with
// another url (flagged-filename-collision). Real writer, real slot rule (stubCriticName), real page-date, production and byline
// readers. Show rows are shows.json's, slot records the stored files', headlines and feed descriptions the outlets' own;
// pages are cut down to the lines those readers use. Six are reviews and must file under the critic the page names, with
// the flagged record untouched. The seventh (British Theatre) is a round-up of other critics and must stay refused.
// Run: node --test scripts/lib/first-pass-collision-retry.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { makeTmpDir } = require('./tmpdir-for-tests.js');
// Fixtures, not live core data (live-data lane): set before the writer is loaded.
const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro10421-registry-'));
fs.writeFileSync(path.join(fixtureDir, 'critic-registry.json'), JSON.stringify({ critics: {} }));
process.env.BSC_CRITIC_REGISTRY_PATH = path.join(fixtureDir, 'critic-registry.json');
process.on('exit', () => fs.rmSync(fixtureDir, { recursive: true, force: true }));

const row = (id, title, venue, previewsStartDate, openingDate, closingDate, cast, category = 'off-west-end') =>
  ({ id, title, venue, previewsStartDate, openingDate, closingDate, status: 'open', category, market: 'west-end', cast: cast.map((name) => ({ name, role: 'Actor' })), creativeTeam: [] });
const LIVES = row('the-lives-of-others-west-end-2026', 'The Lives of Others', 'Adelphi Theatre', '2026-10-14', '2026-10-29', '2027-01-09', ['Keira Knightley', 'Stephen Dillane', 'Luke Thompson'], 'west-end');
const NINE = row('nine-night-off-west-end-2026', 'Nine Night', 'Kiln Theatre', '2026-11-12', '2026-11-20', '2027-01-09', ['Sonya Cassidy', 'Llewella Gideon']);
const CLUB = row('club-nvrlnd-off-west-end-2026', 'Club NVRLND', 'The Vaults Theatre', '2026-11-14', '2026-11-26', '2027-03-28', ['George Renshaw', 'Diana Vickers']);
const CINDERELLA = row('cinderella-lyric-hammersmith-off-west-end-2026', 'Cinderella', 'Lyric Hammersmith Theatre', '2026-11-14', '2026-11-21', '2027-01-03', ['Donna Berlin', 'Lauryn Redding']);
const CAROL = row('a-christmas-carol-west-end-2026', 'A Christmas Carol', 'The Old Vic', '2026-11-12', '2026-11-24', '2027-01-09', ['Giles Terera', 'Carly Bawden'], 'west-end');
const JACK = row('jack-and-the-beanstalk-off-west-end-2026', 'Jack and The Beanstalk', 'Hackney Empire', '2026-11-21', '2026-12-03', '2027-01-10', ['Clive Rowe', 'Kat B']);
const ONE_DAY = row('one-day-the-musical-west-end-2026', 'One Day – The Musical', 'Garrick Theatre', '2026-11-17', '2026-12-10', '2027-03-14', ['Jamie Muscato', 'Sharon Rose'], 'west-end');
const SHOWS = [LIVES, NINE, CLUB, CINDERELLA, CAROL, JACK, ONE_DAY];
process.on('exit', require('./shows-json-fixture.js').useShowsFixture(SHOWS));
require('./show-names').setPressNameShows(SHOWS);
const { collisionBylineRetry, itemIsTitleHouseReview, parseWpApiPosts } = require('./outlet-listing-helpers.js');
const { createOrMergeReviewFile } = require('./review-file-writer.js');
const { stubCriticName, isSameUrlFlaggedTarget } = require('../outlet-listing-poller.js');

const page = ({ published, author = '', h1, body }) => `<html><head><meta property="article:published_time" content="${published}" />${author ? `<meta name="author" content="${author}" />` : ''}</head><body><h1>${h1}</h1>${body}<p>${'It runs two hours. '.repeat(40)}</p></body></html>`;
const btg = (title, house, who, writer = 'Joel Horwood') => `Theatre review of ${title} (${writer}) from ${house} at ${house} - reviewer: ${who}`;
// The Spy in the Stalls puts title, stars and house in the post title's markup.
const spyHeadline = (title, stars, house) => parseWpApiPosts([{ link: 'https://thespyinthestalls.com/x/', date: '2026-12-04T09:18:47',
  title: { rendered: `${title}</br></br><span style="color: #ff9900;">${stars}</span style="color: #ff9900;"></br></br><font size=3>${house}</font size=3>` } }], new Date('2026-11-01'))[0].headline;
const DUPE = { wrongProduction: true, duplicateReason: 'criticName-override-collided-at-rename' };
const SPY_JACK = spyHeadline('JACK AND THE BEANSTALK', '★★★★', 'Hackney Empire');
const CAROL_HEADLINE = 'A Christmas Carol, Old Vic review - Giles Terera is a sensational Scrooge in this Rolls-Royce Christmas show';

const CASES = [
  { show: NINE, outletId: 'theatre-weekly', critic: 'Ke Meng', url: 'https://theatreweekly.com/review-nine-night-at-kiln-theatre/', headline: 'Review: Nine Night at Kiln Theatre', publishDate: '2026-11-20',
    slot: { criticName: 'Staff Writer', url: 'https://theatreweekly.com/first-look-rehearsal-images-released-for-new-revival-of-nine-night-at-kiln-theatre/', publishDate: '2026-11-03', rejectionReason: 'not_a_review' },
    html: page({ published: '2026-11-20T23:26:00+00:00', author: 'Ke Meng', h1: 'Review: Nine Night at Kiln Theatre', body: '<p>Nine Night stars Llewella Gideon.</p>' }) },
  { show: CLUB, outletId: 'theatre-weekly', critic: 'Greg Stewart', url: 'https://theatreweekly.com/review-club-nvrlnd-at-the-vaults/', headline: 'Review: Club NVRLND at The Vaults', publishDate: '2026-11-26',
    slot: { criticName: 'Staff Writer', url: 'https://theatreweekly.com/first-look-production-images-released-for-immersive-nightclub-musical-club-nvrlnd-at-the-vaults/', publishDate: '2026-11-19', rejectionReason: 'not_a_review' },
    html: page({ published: '2026-11-26T23:45:00+00:00', author: 'Greg Stewart', h1: 'Review: Club NVRLND at The Vaults', body: '<p>Club NVRLND stars Diana Vickers.</p>' }) },
  { show: CINDERELLA, outletId: 'british-theatre', critic: 'Simon Sladen', url: 'https://www.britishtheatreguide.info/reviews/cinderella-lyric-hammersmi-26230', headline: 'Cinderella', publishDate: '2026-11-22',
    description: btg('Cinderella', 'Lyric Hammersmith Theatre', 'Simon Sladen'),
    slot: { criticName: 'Karen Bussell', url: 'https://www.britishtheatreguide.info/reviews/matthew-bourne-the-lyric-thea-26224', publishDate: '2026-11-19', duplicateOf: 'british-theatre--karen-bussell.json', ...DUPE },
    html: page({ published: '2026-11-22T14:26:03+00:00', h1: 'Cinderella', body: '<p>Cinderella stars Lauryn Redding.</p><p><strong>Reviewer:</strong> <a class="author-link" rel="author" href="/users/6">Simon Sladen</a></p>' }) },
  // The listing carries no date: the page's own is read and filed.
  { show: CAROL, outletId: 'artsdesk', critic: 'Rachel Halliburton', url: 'https://theartsdesk.com/theatre/christmas-carol-old-vic-review-giles-terera-sensational-scrooge-rolls-royce-christmas-show', headline: CAROL_HEADLINE, publishDate: null, pageDate: '2026-11-25',
    slot: { criticName: 'Unknown', wrongProduction: true, wrongProductionReason: 'other-production-url' },
    html: page({ published: '2026-11-25T09:00:00+00:00', author: 'Rachel Halliburton', h1: CAROL_HEADLINE, body: '<p>A Christmas Carol stars Giles Terera.</p>' }) },
  { show: JACK, outletId: 'the-spy-in-the-stalls', critic: 'Robert West', url: 'https://thespyinthestalls.com/2026/12/jack-and-the-beanstalk-4/', headline: SPY_JACK, publishDate: '2026-12-04',
    slot: { criticName: 'Jonathan Evans', url: 'https://thespyinthestalls.com/2026/11/jack-and-the-beanstalk-2/', publishDate: '2026-11-27', duplicateOf: 'the-spy-in-the-stalls--jonathan-evans.json', ...DUPE },
    html: page({ published: '2026-12-04T09:18:47+00:00', author: 'thespyinthestalls', h1: 'JACK AND THE BEANSTALK', body: '<p>Jack and the Beanstalk stars Clive Rowe.</p><h4><span>Reviewed on 3rd December 2026</span></h4><h4><span>by Robert West</span></h4>' }) },
  { show: ONE_DAY, outletId: 'timeout-london', critic: 'Andrzej Lukowski', url: 'https://www.timeout.com/london/news/one-day-musical-garrick-theatre-review-2026-121126', headline: 'Review: ‘One Day: The Musical’ at the Garrick Theatre', publishDate: null, pageDate: '2026-12-10',
    slot: { criticName: 'Unknown', url: 'https://www.timeout.com/london/theatre/one-day-the-musical', publishDate: '2026-06-30', wrongProduction: true },
    html: page({ published: '2026-12-10T22:30:00+00:00', author: 'Andrzej Lukowski', h1: 'Review: ‘One Day: The Musical’ at the Garrick Theatre', body: '<p>One Day: The Musical stars Jamie Muscato.</p>' }) },
];
const ROUNDUP = { show: LIVES, outletId: 'britishtheatrecom', critic: 'Daphne', url: 'https://www.britishtheatre.com/posts/the-lives-of-others-reviews-adelphi-keira-knightley',
  headline: 'The Lives of Others reviews: what the critics say about Keira Knightley', publishDate: '2026-11-02',
  slot: { criticName: 'Unknown', url: 'https://www.britishtheatre.com/vi/shows/the-lives-of-others', publishDate: '2026-10-29', rejectionReason: 'not_a_review' },
  html: page({ published: '2026-11-02T10:00:00+00:00', author: 'Daphne', h1: 'The Lives of Others reviews', body: '<p>What the critics say about The Lives of Others at the Adelphi Theatre, with Keira Knightley.</p>' }) };

const slotFile = (dir, c) => path.join(dir, c.show.id, `${c.outletId}--unknown.json`);
function setup(t, c) {
  const dir = makeTmpDir(t, 'bro10421-');
  fs.mkdirSync(path.join(dir, c.show.id));
  fs.writeFileSync(slotFile(dir, c), JSON.stringify({ showId: c.show.id, outletId: c.outletId, outlet: c.outletId, source: 'submit-review-form', ...c.slot }, null, 2));
  return dir;
}
const writer = (dir, c) => (criticName, pageDate = null) => createOrMergeReviewFile(c.show.id, {
  outletId: c.outletId, outlet: c.outletId, criticName, url: c.url, source: 'outlet-listing-poller', publishDate: c.publishDate || pageDate, fields: { publishDate: c.publishDate || pageDate },
}, { reviewTextsDir: dir, knownShowIds: new Set(SHOWS.map((s) => s.id)) });
const retryOf = (dir, c, over = {}) => collisionBylineRetry({
  show: c.show, url: c.url, headline: c.headline, description: c.description, outletId: c.outletId, publishDate: c.publishDate, rivalShows: SHOWS,
  fetchHtml: async () => c.html, slotCritic: (name) => stubCriticName(c.show.id, c.outletId, name, c.url, dir), write: writer(dir, c), ...over,
});
const nameOf = (c) => `${c.show.title} / ${c.outletId}`;

for (const c of [...CASES, ROUNDUP]) {
  test(`${nameOf(c)}: the byline-less stub is refused by the flagged old record (the miss)`, (t) => {
    const dir = setup(t, c);
    const r = writer(dir, c)('Unknown');
    assert.deepEqual([r.action, r.reason], ['skipped', 'flagged-filename-collision']);
    assert.equal(isSameUrlFlaggedTarget(c.show.id, c.outletId, c.url, dir), false);
  });
}

for (const c of CASES) {
  test(`${nameOf(c)}: the retry files the review under ${c.critic}; the flagged record is untouched`, async (t) => {
    const dir = setup(t, c);
    const before = fs.readFileSync(slotFile(dir, c), 'utf8');
    const retry = await retryOf(dir, c);
    assert.equal(retry.retried, true, JSON.stringify(retry));
    assert.deepEqual([retry.criticName, retry.result.action], [c.critic, 'new']);
    const filed = JSON.parse(fs.readFileSync(path.join(dir, c.show.id, `${c.outletId}--${c.critic.toLowerCase().replace(/ /g, '-')}.json`), 'utf8'));
    assert.deepEqual([filed.url, filed.publishDate], [c.url, c.publishDate || c.pageDate]);
    assert.equal(fs.readFileSync(slotFile(dir, c), 'utf8'), before);
  });
}

test('British Theatre\'s round-up of other critics is not a review: still refused, page never read', async (t) => {
  const retry = await retryOf(setup(t, ROUNDUP), ROUNDUP, { fetchHtml: async () => { throw new Error('must not fetch'); }, write: () => { throw new Error('must not write'); } });
  assert.deepEqual(retry, { retried: false, reason: 'not-title-at-venue' });
});

const byOutlet = (id) => CASES.find((c) => c.outletId === id);
test('another production of the same title never files: its house is not this show\'s, so its page is never read', async (t) => {
  const others = [
    ['Theatre Royal Windsor', 'The Arts Theatre Cambridge', 'Lyric Hammersmith', 'Emerald Theatre', 'Empire Theatre', 'Hackney Empire Studio', 'Hackney Empire Hall'].map((h) => [byOutlet('the-spy-in-the-stalls'), { headline: spyHeadline('JACK AND THE BEANSTALK', '★★★★', h) }]),
    // The adults' version at the same house is another production.
    [[byOutlet('the-spy-in-the-stalls'), { headline: spyHeadline('JACK AND THE BEANSTALK (Adult Version)', '★★★★', 'Hackney Empire') }]],
    [[byOutlet('the-spy-in-the-stalls'), { headline: spyHeadline('CINDERELLA', '★★★★', 'Hackney Empire') }]],
    ['The Broadway Theatre, Catford', 'The Lyric, Theatre Royal Plymouth', 'Lyric Theatre, Belfast', 'Lyric Theatre'].map((h) => [byOutlet('british-theatre'), { description: btg('Cinderella', h, 'Simon Sladen') }]),
    [
      // Made by this house, staged at another: the company is not the house.
      [byOutlet('british-theatre'), { description: 'Theatre review of Cinderella (Joel Horwood) from Lyric Hammersmith Theatre at Theatre Royal Stratford East - reviewer: Simon Sladen' }],
      [byOutlet('british-theatre'), { description: 'Theatre review of Cinderella (X) from Players at Lyric Hammersmith Theatre at Crewe Lyceum - reviewer: Simon Sladen' }],
      [byOutlet('british-theatre'), { headline: 'Matthew Bourne\'s Cinderella', description: btg('Matthew Bourne\'s Cinderella', 'Lyric Hammersmith Theatre', 'Karen Bussell') }],
      [byOutlet('british-theatre'), { description: '' }],
      // A qualifier only the description prints.
      ...['- The Adults Only Panto (Joel Horwood)', '(Adult Version) (Joel Horwood)', '(Adult Version)', 'Rocks (Joel Horwood)']
        .map((q) => [byOutlet('british-theatre'), { description: `Theatre review of Cinderella ${q} from Players at Lyric Hammersmith Theatre - reviewer: Simon Sladen` }]),
      [byOutlet('artsdesk'), { headline: 'A Christmas Carol, New Vic review - a cheery Scrooge' }],
      [byOutlet('artsdesk'), { headline: 'A Christmas Carol, Bristol Old Vic review - a cheery Scrooge' }],
      [byOutlet('artsdesk'), { headline: 'A Christmas Carol, Alexandra Palace review - a ghostly Scrooge' }],
      [byOutlet('artsdesk'), { headline: 'A Christmas Carol(ish), Old Vic review - a daft Scrooge' }],
      [byOutlet('artsdesk'), { headline: 'A Christmas Carol, Old Vic - the cast reviewed the season' }],
    ],
  ].flat();
  for (const [c, over] of others) {
    const retry = await retryOf(setup(t, c), { ...c, ...over }, { fetchHtml: async () => { throw new Error('must not fetch'); }, write: () => { throw new Error('must not write'); } });
    assert.deepEqual(retry, { retried: false, reason: 'not-title-at-venue' }, JSON.stringify(over));
  }
});

test('title and house only earn the page read: the page must still prove date and production', async (t) => {
  for (const id of ['artsdesk', 'the-spy-in-the-stalls', 'british-theatre']) {
    const c = byOutlet(id);
    const refuse = { write: () => { throw new Error('must not write'); } };
    // Last year's staging at the same house (The Old Vic revives its Carol every winter).
    const old = { ...c, publishDate: null, html: c.html.replace(/content="2026/, 'content="2025') };
    assert.equal((await retryOf(setup(t, c), old, refuse)).reason, 'not-dated-in-run', id);
    assert.equal((await retryOf(setup(t, c), { ...old, publishDate: c.publishDate || c.pageDate }, refuse)).reason, 'not-dated-in-run', `${id}: posted again with a fresh feed date`);
    const star = { artsdesk: 'Giles Terera', 'the-spy-in-the-stalls': 'Clive Rowe', 'british-theatre': 'Lauryn Redding' }[id];
    const nobody = { ...c, html: c.html.replaceAll(star, 'Someone Else'), headline: c.headline.replace(star, 'Someone Else') };
    assert.equal((await retryOf(setup(t, c), nobody, refuse)).reason, 'page-not-confirmed', id);
  }
});

test('a standfirst with a news word is still a review; an interview is not', async (t) => {
  const c = byOutlet('artsdesk');
  const review = { ...c, headline: 'A Christmas Carol, Old Vic review - enjoyable transfer of a New York hit' };
  assert.equal((await retryOf(setup(t, c), review)).retried, true);
  const interview = { ...c, headline: 'A Christmas Carol, Old Vic review - interview with the star' };
  assert.equal((await retryOf(setup(t, c), interview)).reason, 'reads-as-news');
  assert.equal(itemIsTitleHouseReview({ headline: 'A Christmas Carol extends at the Old Vic' }, c.show), false);
});

test('an empty or malformed headline is refused without a page read', async (t) => {
  for (const headline of [null, undefined, '', '   ', '★★★★', ', review', ' review - x', '★★★★ Hackney Empire', 'JACK AND THE BEANSTALK ★★★★', 'JACK AND THE BEANSTALK ★★ x ★★ Hackney Empire', 'Jack and the Beanstalk, review - x']) {
    const c = { ...byOutlet('the-spy-in-the-stalls'), headline };
    const retry = await retryOf(setup(t, c), c, { description: null, fetchHtml: async () => { throw new Error('must not fetch'); } });
    assert.deepEqual(retry, { retried: false, reason: 'not-title-at-venue' }, String(headline));
  }
});

test('the poller hands the feed description to the retry (British Theatre Guide names the house only there)', () => {
  const src = fs.readFileSync(new URL('../outlet-listing-poller.js', import.meta.url), 'utf8');
  assert.match(src, /await collisionBylineRetry\(\{\s*show, url, headline, description,/);
});
