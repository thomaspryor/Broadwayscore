// BRO-9865: an archive page the guard refuses is deleted unattended only when its own
// dates prove it is another catalogue production's; anything less stays and keeps alerting.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { useShowsFixture } = require('./shows-json-fixture.js');
const { makeTmpDir } = require('./tmpdir-for-tests.js');

const totoro = (id, category, previewsStartDate, openingDate, closingDate) => ({ id, title: 'My Neighbour Totoro', category, previewsStartDate, openingDate, closingDate });
const SHOWS = [
  totoro('totoro-2025', 'west-end', '2025-03-08', '2025-03-20', '2027-01-03'),
  totoro('totoro-2022', 'off-west-end', '2022-10-08', '2022-10-08', '2023-01-21'),
  { id: 'ushers-2015', title: 'Ushers', category: 'west-end', previewsStartDate: '2015-09-09', openingDate: '2015-09-14', closingDate: '2015-10-18' },
  { id: 'ushers-2024', title: 'Ushers: The Front of House Musical', category: 'off-west-end', previewsStartDate: '2024-04-10', openingDate: null, closingDate: '2024-05-19' },
];
after(useShowsFixture(SHOWS));
const { findArchivePageOwner, datesFitOwner, datesRuleOutShow } = require('./archive-page-owner.js');
const { runQuarantine, scanArchiveIntegrity } = require('./aggregator-archive-scan.js');
const byId = (shows) => Object.fromEntries(shows.map((s) => [s.id, s]));

const stage = (date) => `<html><head><title>My Neighbour Totoro at the Barbican – review round-up | The Stage</title></head><body>
<div class="aos-FeatureArticle"><div class="aos-ArticleMetaData"><span class="aos-ArticleDate">${date}</span></div></div></body></html>`;
const showScore = (dates, prose = []) => `<html><head><title>Show Score | USHERS: The Front Of House Musical London Reviews and Tickets</title></head><body><script type="application/ld+json">{"@type":"Product","review":[${dates.map((d) => `{"@type":"Review","datePublished":"${d}T10:00:00Z"}`).join(',')}]}</script>${prose.map((d) => `<aside>${d}</aside>`).join('')}</body></html>`;
const SPRING_2024 = ['2024-04-28', '2024-04-30', '2024-05-07', '2024-06-02'];

function archive(files) {
  const root = makeTmpDir(after, 'owner-');
  for (const [rel, html] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), html);
  }
  return root;
}
const heal = (root, shows = SHOWS, ...extra) => {
  const out = [];
  const code = runQuarantine(['--delete-proven', `--archive=${root}`, ...extra], { defaultArchiveRoot: root, showById: byId(shows), log: (l) => out.push(l), error: (l) => out.push(l) });
  return { code, out: out.join('\n') };
};
const exists = (root, rel) => fs.existsSync(path.join(root, rel));
const TOTORO = 'thestage-roundups/totoro-2025.html';
const USHERS = 'show-score/ushers-2015.html';

test('both real shapes are deleted, and the audit then reads clean', () => {
  const root = archive({ [TOTORO]: stage('Oct 20, 2022'), [USHERS]: showScore(SPRING_2024) });
  assert.equal(scanArchiveIntegrity(root, byId(SHOWS)).bad.length, 2);
  const { code, out } = heal(root);
  assert.equal(code, 0);
  assert.match(out, /totoro-2025 .*belongs to totoro-2022/);
  assert.match(out, /ushers-2015 .*belongs to ushers-2024/);
  assert.ok(!exists(root, TOTORO) && !exists(root, USHERS));
  assert.equal(scanArchiveIntegrity(root, byId(SHOWS)).bad.length, 0);
});

test('a page with no provable owner stays and keeps alerting', () => {
  const noOwner = SHOWS.filter((s) => s.id !== 'totoro-2022');
  const undatedOwner = SHOWS.map((s) => (s.id === 'totoro-2022' ? { ...s, previewsStartDate: null, openingDate: null, closingDate: null } : s));
  for (const shows of [noOwner, undatedOwner]) {
    const root = archive({ [TOTORO]: stage('Oct 20, 2022') });
    assert.equal(heal(root, shows).code, 0);
    assert.ok(exists(root, TOTORO));
    assert.equal(scanArchiveIntegrity(root, byId(shows)).bad.length, 1);
  }
});

test('a title-guard refusal with dates in the filed run, or no dates, is a guard question, never a move', () => {
  const show = SHOWS[2];
  const verdict = { ok: false, reason: 'containing-title-sibling', sibling: 'ushers the front of house musical' };
  const own = (dates) => findArchivePageOwner({ source: 'show-score', html: showScore(dates), show, verdict, shows: SHOWS });
  assert.equal(own(['2015-09-15', '2015-09-20', '2015-10-01']), null);
  assert.equal(own([]), null);
  assert.equal(findArchivePageOwner({ source: 'show-score', html: showScore([], ['May 1st, 2024', 'May 2nd, 2024', 'May 3rd, 2024']), show, verdict, shows: SHOWS }), null, 'sidebar dates are not evidence');
  const related = showScore([]).replace('</body>', `<script type="application/ld+json">${JSON.stringify(SPRING_2024.map((d) => ({ '@type': 'NewsArticle', datePublished: d })))}</script></body>`);
  assert.equal(findArchivePageOwner({ source: 'show-score', html: related, show, verdict, shows: SHOWS }), null, 'related articles are not evidence');
  assert.equal(own(SPRING_2024).id, 'ushers-2024');
});

test('an owner with no closing date is claimed only near its opening; a filed show with none rules nothing out', () => {
  const run = { openingDate: '2010-01-10', closingDate: null };
  assert.equal(datesFitOwner(['2010-02-01'], run), true);
  assert.equal(datesFitOwner(['2022-02-01'], run), false);
  assert.equal(datesRuleOutShow(['2022-02-01'], run), false);
  assert.equal(datesRuleOutShow(['2009-02-01'], run), true);
  assert.equal(datesRuleOutShow(['2009-02-01'], {}), false, 'an undated show cannot be ruled out');
});

test('the filed show keeps a page from its own declared earlier run, or one that is mostly its own', () => {
  const filed = SHOWS[0];
  const run = { openingDate: '2022-10-08', closingDate: '2023-01-21' };
  assert.equal(datesRuleOutShow(['2022-10-20'], { ...filed, priorRuns: [run] }), false);
  assert.equal(datesRuleOutShow(['2022-10-20'], { ...filed, priorRuns: [{ ...run, inheritReviews: false }] }), true);
  assert.equal(datesRuleOutShow(['2025-04-01', '2025-04-02', '2025-04-03', '2022-10-20'], filed), false);
});

test('an owner must share the title and pass the archive guard; an exempt page is never claimed', () => {
  const page = stage('Oct 20, 2022');
  const verdict = { ok: false, reason: 'roundup-page-date-outside-run' };
  const find = (owner) => findArchivePageOwner({ source: 'thestage-roundups', html: page, show: SHOWS[0], verdict, shows: [SHOWS[0], owner], siblingCategoriesById: {} });
  assert.equal(find(SHOWS[1]).id, 'totoro-2022');
  const ownEarlierRun = { ...SHOWS[0], priorRuns: [{ openingDate: '2022-10-08', closingDate: '2023-01-21' }] };
  assert.equal(findArchivePageOwner({ source: 'thestage-roundups', html: page, show: ownEarlierRun, verdict, shows: SHOWS }), null);
  // "Barbican" is in the page title, so only the title rule stops this one.
  assert.equal(find({ ...SHOWS[1], id: 'other', title: 'Barbican' }), null);
  // Same title, run dates fit the 60-day margin, but the guard's own 21-day window refuses the page.
  assert.equal(find({ ...SHOWS[1], previewsStartDate: '2022-12-01', openingDate: '2022-12-05' }), null);
  // Show Score exemption: my-neighbour-totoro-west-end-2025 is listed in SAME_PRODUCTION.
  const exempt = { ...SHOWS[2], id: 'my-neighbour-totoro-west-end-2025' };
  const sib = { ok: false, reason: 'containing-title-sibling', sibling: 'ushers the front of house musical' };
  assert.equal(findArchivePageOwner({ source: 'show-score', html: showScore(SPRING_2024), show: exempt, verdict: sib, shows: SHOWS }), null);
});

test('over --max nothing moves; a missing archive and a mixed mode are refused', () => {
  const root = archive({ [TOTORO]: stage('Oct 20, 2022'), [USHERS]: showScore(SPRING_2024) });
  assert.equal(heal(root, SHOWS, '--max=1').code, 2);
  assert.ok(exists(root, TOTORO) && exists(root, USHERS));
  assert.equal(heal(root, SHOWS, '--delete', '--expect=2').code, 2);
  assert.ok(exists(root, TOTORO));
  assert.equal(heal(path.join(root, 'nope')).code, 2);
});

test('the drift workflow heals, pushes, and restores on a failed push, all before the audits', () => {
  const wf = fs.readFileSync(new URL('../../.github/workflows/check-corpus-drift.yml', import.meta.url), 'utf8');
  const order = ['checkout-aggregator-archive', 'purge-wrong-production-show-score.js --apply', '--delete-proven', './.github/actions/push-aggregator-archive',
    "steps.archive_push.outcome != 'success'", 'node scripts/check-corpus-drift.js $ARGS'].map((s) => wf.indexOf(s));
  assert.ok(order.every((i) => i > 0), `missing step: ${order}`);
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
});
