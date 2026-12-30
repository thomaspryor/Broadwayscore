// LIVE-DATA-LANE: reads private review texts and a pending-fix plan, which data commits change
/**
 * BRO-10118: the 18 The Stage rows that held only a 432-1692 char archive copy after collect run 52249658823
 * (19 re-collected, the-ferryman-2018 recovered). Each must be complete or terminal; this pins which and why.
 *
 * The finding: a ~1600 char Stage review is a whole review. On 2026-12-30 (run 52738352469) the logged-in browser
 * read four of these pages live and the review prose matched the stored archive copy exactly; the only extra text
 * was the author bio, subscribe line and copyright. The 6 dead-url and old-URL rows have only the Wayback copy.
 *
 * The data half needs the private review-texts tree and skips without it. While data/pending-fixes/bro-10118.json
 * is still "pending", its edits are applied in memory first; once it has run, the stored records must hold.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { applyReviewFieldEdit } = require('../../scripts/lib/review-field-edit');
const { classifyContentTier } = require('../../scripts/lib/content-quality');

const LIVE = 'complete: logged-in live page matched the stored prose, run 52738352469';
const RECOLLECTED = 'complete: run 52738352469 stored the logged-in body, no pin needed';
const DEAD_WHOLE = 'complete: url is 404 live, the Wayback copy ends the review';
const DEAD_TERMINAL = 'terminal: url is 404 live, textUnrecoverable NOT_FINDABLE (owner standing answer, 2026-12-30)';
const OTHER_PRODUCTION = 'rejected: review of another production';

// [show, file, disposition, evidence]
const ROWS = [
  ['botticelli-in-the-fire-off-west-end-2019', 'thestage--natasha-tripney', 'complete', RECOLLECTED],
  ['emilia-west-end-2019', 'thestage--jn-benjamin', 'complete', RECOLLECTED],
  ['the-messiah-off-west-end-2018', 'thestage--tim-bano', 'complete', RECOLLECTED],
  ['meteor-shower-2017', 'thestage--mark-shenton', 'complete', LIVE],
  ['the-fear-of-13-off-west-end-2024', 'thestage--sam-marlowe', 'complete', 'complete: full 4100 char page read logged-in, run 52254199784'],
  ['american-son-2018', 'thestage--mark-shenton', 'complete', DEAD_WHOLE],
  ['prince-of-broadway-2017', 'thestage--mark-shenton', 'complete', DEAD_WHOLE],
  ['hello-dolly-2017', 'thestage--mark-shenton', 'complete', DEAD_WHOLE],
  ['bernhardthamlet-2018', 'thestage--nicole-serratore', 'dead-url', DEAD_TERMINAL],
  ['holiday-inn-the-new-irving-berlin-musical-2016', 'thestage--mark-shenton', 'dead-url', DEAD_TERMINAL],
  ['noises-off-2016', 'thestage--mark-shenton', 'dead-url', DEAD_TERMINAL],
  ['the-play-that-goes-wrong-west-end-2021', 'thestage--unknown', 'rejected', 'rejected: url is the Christmas Carol Goes Wrong review'],
  ['the-play-that-goes-wrong-west-end-2021', 'thestage--mark-shenton', 'rejected', OTHER_PRODUCTION],
  ['antigone-this-play-i-read-in-high-school-off-broadway-2026', 'thestage--unknown', 'rejected', OTHER_PRODUCTION],
  ['children-of-a-lesser-god-1980', 'thestage--mark-shenton', 'rejected', OTHER_PRODUCTION],
  ['the-little-foxes-1981', 'thestage--mark-shenton', 'rejected', OTHER_PRODUCTION],
  ['the-little-foxes-1997', 'thestage--mark-shenton', 'rejected', OTHER_PRODUCTION],
  ['six-degrees-of-separation-1990', 'thestage--mark-shenton', 'rejected', OTHER_PRODUCTION],
];

const key = (show, file) => `${show}/${file}.json`;
const plan = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'pending-fixes', 'bro-10118.json'), 'utf8'));
const actions = plan.plan.actions;
const actionKey = (a) => String(a.file).replace(/^.*?review-texts\//, '');

test('all 18 rows are accounted for, once each', () => {
  assert.equal(ROWS.length, 18);
  assert.equal(new Set(ROWS.map(([s, f]) => key(s, f))).size, 18);
});

test('the plan pins exactly the live-confirmed and dead-url-whole rows, and flags the wrong-show row', () => {
  const pinned = actions.filter((a) => a.field === 'manualContentTier').map(actionKey).sort();
  const expected = ROWS.filter((r) => r[3] === LIVE || r[3] === DEAD_WHOLE).map(([s, f]) => key(s, f)).sort();
  assert.deepEqual(pinned, expected);
  assert.deepEqual(actions.filter((a) => a.field === 'wrongShow').map(actionKey),
    [key('the-play-that-goes-wrong-west-end-2021', 'thestage--unknown')]);
});

test('a plan may only pin an unflagged, real body as complete', () => {
  const body = 'A whole review sentence. '.repeat(60);
  const run = (record, newValue = 'complete') => applyReviewFieldEdit(record,
    { field: 'manualContentTier', oldValue: null, newValue }, { fixId: 't', at: '2026-12-30T00:00:00Z' });
  assert.equal(run({ fullText: body }).ok, true);
  assert.equal(run({ fullText: body }, 'truncated').ok, false);
  assert.equal(run({ fullText: 'Short teaser.' }).ok, false);
  assert.equal(run({}).ok, false);
  assert.equal(run({ fullText: body, wrongShow: true }).ok, false);
  assert.equal(run({ fullText: body, wrongProduction: true }).ok, false);
});

const TREE = process.env.REVIEW_TEXTS_DIR || path.join(ROOT, 'data', 'review-texts');
const hasData = ROWS.some(([s, f]) => fs.existsSync(path.join(TREE, key(s, f))));

function load(show, file) {
  let record = JSON.parse(fs.readFileSync(path.join(TREE, key(show, file)), 'utf8'));
  if (plan.status !== 'pending') return record;
  for (const a of actions.filter((x) => actionKey(x) === key(show, file))) {
    if (record[a.field] === a.newValue) continue;
    const r = applyReviewFieldEdit(record, a, { fixId: plan.issueNumber, at: plan.createdAt });
    assert.ok(r.ok, `${key(show, file)}: pending plan no longer applies: ${r.reason}`);
    record = r.record;
  }
  return record;
}

const HOLDS = {
  complete: (r) => !r.wrongShow && !r.wrongProduction && classifyContentTier(r).contentTier === 'complete',
  'dead-url': (r) => r.textUnrecoverable?.urlAtDecision === r.url || classifyContentTier(r).contentTier === 'complete',
  rejected: (r) => r.wrongShow === true || r.wrongProduction === true,
};

test('each stored row is complete or terminal', { skip: !hasData && 'private review-texts not present' }, () => {
  const broken = ROWS.filter(([s, f, disposition]) => !HOLDS[disposition](load(s, f)))
    .map(([s, f, disposition]) => `${key(s, f)} expected ${disposition}`);
  assert.deepEqual(broken, []);
});
