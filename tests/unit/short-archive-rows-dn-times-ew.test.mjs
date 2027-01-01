// LIVE-DATA-LANE: reads private review texts and a pending-fix plan, which data commits change
/**
 * BRO-10341: short (under 1700 char) Daily News, Times and EW texts. Each was read in full on 2027-01-01.
 * WHOLE rows run through to the critic's closing verdict, sign-off, run dates or letter grade, and the plan
 * pins them complete. TERMINAL rows already carried a valid NOT_FINDABLE record; nothing new was written off.
 * Rows that are cut off, paywall teasers, not reviews, or whole but under the 1000 char floor of a complete
 * pin stay unresolved and are not listed.
 *
 * The data half needs the private review-texts tree and skips without it. While a plan is still "pending",
 * its edits are applied in memory first; once it has run, the stored records must hold.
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

// [show, file]
const WHOLE = [
  ['a-streetcar-named-desire-off-broadway-2016', 'nydailynews--joe-dziemianowicz'],
  ['after-miss-julie-2009', 'ew--jeff-labrecque'],
  ['bridge-and-tunnel-2006', 'ew--melissa-rose-bernardo'],
  ['everyday-rapture-2010', 'nydailynews--joe-dziemianowicz'],
  ['fool-for-love-2015', 'nydailynews--joe-dziemianowicz'],
  ['hamlet-off-broadway-2015', 'nydailynews--joe-dziemianowicz'],
  ['heisenberg-2016', 'nydailynews--joe-dziemianowicz'],
  ['in-the-body-of-the-world-off-broadway-2018', 'nydailynews--joe-dziemianowicz'],
  ['king-charles-iii-2015', 'nydailynews--joe-dziemianowicz'],
  ['king-liz-off-broadway-2015', 'nydailynews--joe-dziemianowicz'],
  ['lazarus-off-broadway-2015', 'nydailynews--joe-dziemianowicz'],
  ['les-liaisons-dangereuses-2008', 'ew--lisa-schwarzbaum'],
  ['living-on-love-2015', 'nydailynews--joe-dziemianowicz'],
  ['macbeth-2013', 'ew--melissa-rose-bernardo'],
  ['man-from-nebraska-off-broadway-2017', 'nydailynews--joe-dziemianowicz'],
  ['mary-shelleys-frankenstein-off-broadway-2017', 'nydailynews--joe-dziemianowicz'],
  ['nice-fish-off-broadway-2016', 'nydailynews--joe-dziemianowicz'],
  ['significant-other-2017', 'nydailynews--joe-dziemianowicz'],
  ['sylvia-2015', 'nydailynews--joe-dziemianowicz'],
  ['the-big-knife-2013', 'nydailynews--joe-dziemianowicz'],
  ['the-effect-off-broadway-2016', 'nydailynews--joe-dziemianowicz'],
  ['the-encounter-2016', 'nydailynews--joe-dziemianowicz'],
  ['the-gin-game-2015', 'nydailynews--joe-dziemianowicz'],
  ['the-treasurer-off-broadway-2017', 'nydailynews--joe-dziemianowicz'],
  ['the-way-we-get-by-off-broadway-2015', 'nydailynews--joe-dziemianowicz'],
  ['the-weir-off-broadway-2013', 'nydailynews--joe-dziemianowicz'],
  ['the-whirligig-off-broadway-2017', 'nydailynews--joe-dziemianowicz'],
  ['time-stands-still-2010', 'ew--melissa-rose-bernardo'],
  ['wicked-2003', 'ew--alice-king'],
];

const TERMINAL = [
  ['barcelona-west-end-2024', 'times-uk--dominic-maxwell'],
  ['in-transit-2016', 'nydailynews--joe-dziemianowicz'],
  ['love-and-money-off-broadway-2015', 'nydailynews--joe-dziemianowicz'],
  ['mlimas-tale-off-broadway-2018', 'nydailynews--joe-dziemianowicz'],
  ['oh-hello-on-broadway-2016', 'nydailynews--joe-dziemianowicz'],
  ['the-profane-off-broadway-2017', 'nydailynews--joe-dziemianowicz'],
  ['the-robber-bridegroom-off-broadway-2016', 'nydailynews--joe-dziemianowicz'],
  ['these-paper-bullets-off-broadway-2015', 'nydailynews--joe-dziemianowicz'],
  ['venus-off-broadway-2017', 'nydailynews--joe-dziemianowicz'],
];

const key = (show, file) => `${show}/${file}.json`;
const plans = ['bro-10341', 'bro-10341-b'].map((n) =>
  JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'pending-fixes', `${n}.json`), 'utf8')));
const actionKey = (a) => String(a.file).replace(/^.*?review-texts\//, '');
const edits = plans.flatMap((plan) => plan.plan.actions.map((a) => ({ plan, a })));

test('the plans pin exactly the whole rows, once each, and nothing else', () => {
  assert.equal(new Set([...WHOLE, ...TERMINAL].map(([s, f]) => key(s, f))).size, 38);
  assert.deepEqual(edits.map(({ a }) => actionKey(a)).sort(), WHOLE.map(([s, f]) => key(s, f)).sort());
  assert.ok(edits.every(({ a }) => a.field === 'manualContentTier' && a.newValue === 'complete'));
});

const TREE = process.env.REVIEW_TEXTS_DIR || path.join(ROOT, 'data', 'review-texts');
const hasData = [...WHOLE, ...TERMINAL].some(([s, f]) => fs.existsSync(path.join(TREE, key(s, f))));
const skip = !hasData && 'private review-texts not present';

function load(show, file) {
  let record = JSON.parse(fs.readFileSync(path.join(TREE, key(show, file)), 'utf8'));
  for (const { plan, a } of edits.filter((e) => actionKey(e.a) === key(show, file))) {
    if (plan.status !== 'pending' || record[a.field] === a.newValue) continue;
    const r = applyReviewFieldEdit(record, a, { fixId: plan.issueNumber, at: plan.createdAt });
    assert.ok(r.ok, `${key(show, file)}: pending plan no longer applies: ${r.reason}`);
    record = r.record;
  }
  return record;
}

const isComplete = (r) => !r.wrongShow && !r.wrongProduction && classifyContentTier(r).contentTier === 'complete';

test('each whole row is stored complete', { skip }, () => {
  const broken = WHOLE.filter(([s, f]) => !isComplete(load(s, f))).map(([s, f]) => key(s, f));
  assert.deepEqual(broken, []);
});

test('each terminal row keeps its record for the current url, or has since been recovered', { skip }, () => {
  const broken = TERMINAL.filter(([s, f]) => {
    const r = load(s, f);
    return r.textUnrecoverable?.urlAtDecision !== r.url && !isComplete(r);
  }).map(([s, f]) => key(s, f));
  assert.deepEqual(broken, []);
});
