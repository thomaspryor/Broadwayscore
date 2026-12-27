// LIVE-DATA-LANE: reads data/auto-critic-aliases.json, data/audit/critic-distinct-people.json and data/critic-registry.json through the real emission helper.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { newSplitPairs, triageSplitPairs, MAX_PENDING_REVIEW } = require('../../scripts/lib/critic-split-resolution');
const { displayCriticName } = require('../../scripts/lib/critic-display-name');
const { normalizeCritic } = require('../../scripts/lib/review-normalization');
const { criticProfileKey } = require('../../scripts/lib/url-slug');
const { classifyVariantPair } = require('../../scripts/lib/critic-variant-match');
const { pairs: distinctPairs } = require('../../data/audit/critic-distinct-people.json');

const page = (name, count = 1) => ({ name, slug: criticProfileKey(name), count });
const pair = (canonical, variant) => ({
  key: [canonical.slug, variant.slug].sort().join('|'), canonical, variant,
});

test('an explicit alias wins even when the corrected spelling has fewer reviews', () => {
  const p = pair(page('Samuel L.', 40), page('Samuel L. Leiter'));
  assert.deepEqual(newSplitPairs([p], new Set()), []);
  assert.deepEqual(newSplitPairs([{ ...p, canonical: p.variant, variant: p.canonical }], new Set()), []);
});

test('every spelling on both pages must converge, regardless of count order', () => {
  const canonical = { ...page('Samuel L.', 40), spellings: ['Samuel L.', 'Samuel Leiterr'] };
  const p = pair(canonical, page('Samuel L. Leiter'));
  assert.deepEqual(newSplitPairs([p], new Set()), [p]);
  const reversed = { ...p, canonical: p.variant, variant: p.canonical };
  assert.deepEqual(newSplitPairs([reversed], new Set()), [reversed]);
});

test('unresolved names and two discarded bylines do not count as a resolved alias', () => {
  for (const [a, b] of [['Jess Green', 'Jesse Green'], ['Unknown', 'Staff']]) {
    const p = pair(page(a), page(b));
    assert.deepEqual(newSplitPairs([p], new Set()), [p]);
    assert.deepEqual(newSplitPairs([p], new Set([p.key])), []);
  }
});

test('an outlet scoped correction must cover every outlet on either page', () => {
  const canonical = { ...page('David Finkle', 40), outlets: ['cote-notices'] };
  const variant = { ...page('David Cote'), outlets: ['cote-notices'] };
  assert.deepEqual(newSplitPairs([pair(canonical, variant)], new Set()), []);
  const p = pair({ ...canonical, outlets: ['cote-notices', 'nysr'] }, variant);
  assert.deepEqual(newSplitPairs([p], new Set()), [p]);
  const reversed = { ...p, canonical: p.variant, variant: p.canonical };
  assert.deepEqual(newSplitPairs([reversed], new Set()), [reversed]);
});

test('BRO-7855: the three Buzznews reviews keep the outlet verified full byline', () => {
  // The publisher now prints Bree Samani-McGrath on each of these articles:
  // https://buzznews.net/theatre/theatre-reviews/item/5167-in-the-back-on-the-floor-work-pain-and-corporate-slaying.html
  // https://www.buzznews.net/theatre/theatre-reviews/item/5934-review-in-white-rabbit-red-rabbit-the-audience-becomes-the-play.html
  // https://buzznews.net/theatre/theatre-reviews/item/6842-our-town-finds-big-feelings-in-an-ordinary-small-town.html
  for (const raw of ['Bree Samani', 'Bree Samani-McGrath', 'Bree Samani McGrath']) {
    assert.equal(criticProfileKey(displayCriticName(raw, 'Buzznews')), 'bree-samani-mcgrath', raw);
    assert.equal(normalizeCritic(raw), 'bree-samani-mcgrath', raw);
  }
  assert.equal(displayCriticName('Bree Samani', 'Buzznews'), 'Bree Samani-McGrath');
  const p = pair({ ...page('Bree Samani', 2), outlets: ['Buzznews'] },
    { ...page('Bree Samani-McGrath'), outlets: ['Buzznews'] });
  assert.deepEqual(newSplitPairs([p], new Set()), []);
  assert.equal(displayCriticName('Bree McGrath', 'Buzznews'), 'Bree McGrath');
});

test('BRO-7855 cousin: the Roma Tore typo shares Roma Torre identity at ingestion', () => {
  assert.equal(normalizeCritic('Roma Tore'), normalizeCritic('Roma Torre'));
  assert.equal(displayCriticName('Roma Tore', 'NY1'), 'Roma Torre');
});

test('BRO-7855: outlet prefix resolves and combined credits remain separate pages', () => {
  assert.equal(displayCriticName('CurtainUp, Elyse Sommer', 'CurtainUp'), 'Elyse Sommer');
  const p = pair({ ...page('Elyse Sommer', 106), outlets: ['CurtainUp'] },
    { ...page('CurtainUp, Elyse Sommer', 2), outlets: ['CurtainUp'] });
  assert.deepEqual(newSplitPairs([p], new Set()), []);
  for (const [combined, other] of [
    ['David Dougill, Helen Hawkins', 'Helen Hawkins'],
    ['David Dougill, Jane Edwardes, Thomas W Hodgkinson', 'Jane Edwardes, Thomas W Hodgkinson'],
    ['David Dougill, Jane Edwardes, Thomas W Hodgkinson', 'Thomas W. Hodgkinson'],
  ]) {
    const a = { ...page(combined), outlets: ['The Times (UK)'] };
    const b = { ...page(other, 20), outlets: ['The Times (UK)'] };
    assert.equal(classifyVariantPair(a, b, { distinct: new Set(distinctPairs) }).verdict, 'distinct', combined + ' / ' + other);
  }
});

test('BRO-7855 cousin: verified joint credit stays distinct from either solo author', () => {
  const joint = { ...page('David Fox and Cameron Kelsall'), outlets: ['Parterre Box'] };
  for (const name of ['David Fox', 'Cameron Kelsall']) {
    const solo = { ...page(name, 20), outlets: ['Parterre Box'] };
    assert.equal(classifyVariantPair(joint, solo, { distinct: new Set(distinctPairs) }).verdict, 'distinct');
    assert.notEqual(criticProfileKey(displayCriticName(joint.name, 'Parterre Box')),
      criticProfileKey(displayCriticName(name, 'Parterre Box')));
  }
  // Other joint bylines still need review; this is an evidenced exception.
  assert.equal(classifyVariantPair({ ...joint, name: 'David Fox and Jane Smith' },
    { ...page('David Fox', 20), outlets: ['Parterre Box'] }, { distinct: new Set(distinctPairs) }).verdict, 'review');
});

test('BRO-9034: Marina Holmes Smith (West End Best Friend) is Marina Holmes (Musical Theatre Review)', () => {
  // Her 2026 Musical Theatre Review piece on Manic Street Creature recalls seeing the 2023 Southwark Playhouse run,
  // which Marina Holmes-Smith reviewed for West End Best Friend.
  for (const raw of ['Marina Holmes Smith', 'Marina Holmes-Smith', 'Marina Holmes']) {
    assert.equal(criticProfileKey(displayCriticName(raw, 'West End Best Friend')), 'marina-holmes', raw);
  }
  const p = { ...pair(page('Marina Holmes', 2), page('Marina Holmes Smith')), verdict: 'review' };
  assert.deepEqual(newSplitPairs([p], new Set()), []);
});

test('BRO-9034 cousins: verified byline variants land on the one critic page', () => {
  // Publisher bylines read 2026-12-27: houstonpress.com prints Natalie de la Garza, london-unattached.com Fiona Maclean;
  // Holly O'Mahony's London Theatre bio names her as a former Culture Whisper editor.
  for (const [raw, real, outlet] of [
    ['La Garza', 'Natalie de la Garza', 'Houston Press'],
    ['Fiona Maclean London', 'Fiona Maclean', 'London Unattached'],
    ["Holly O'Mahoney", "Holly O'Mahony", 'Culture Whisper'],
    ['Irenie Forshaw, The Week UK', 'Irenie Forshaw', 'The Week UK'],
  ]) {
    assert.equal(criticProfileKey(displayCriticName(raw, outlet)), criticProfileKey(displayCriticName(real, outlet)), raw);
  }
});

test('BRO-9034: James Mac (The Reviews Hub, North West England) is not James Mae (Washington City Paper)', () => {
  const [a, b] = [{ ...page('James Mac'), outlets: ['The Reviews Hub'] }, { ...page('James Mae'), outlets: ['Washington City Paper'] }];
  assert.equal(classifyVariantPair(a, b, { distinct: new Set(distinctPairs) }).verdict, 'distinct');
});

test('BRO-9034: a new review pair waits for the daily vote instead of failing the live gate', () => {
  const mk = (n, verdict = 'review') => ({ ...pair(page(`Testa Alpha${n}`), page(`Testo Alpha${n}`)), verdict });
  const [p] = [mk('x')];
  const run = (pairs, votes = {}, baseline = new Set()) => triageSplitPairs(pairs, baseline, votes);
  assert.deepEqual(run([p]), { failing: [], voted: [], pending: [p] });
  for (const result of ['retry', 'unsettled', 'blocked']) {
    assert.deepEqual(run([p], { [p.key]: { attempts: 1, result } }), { failing: [], voted: [p], pending: [] }, result);
  }
  // a recorded merge/distinct that still splits pages did not take effect: keep failing
  for (const result of ['merged', 'distinct']) {
    assert.deepEqual(run([p], { [p.key]: { attempts: 1, result } }), { failing: [p], voted: [], pending: [] }, result);
  }
  // an uncounted check (model outage) is not a vote
  assert.deepEqual(run([p], { [p.key]: { attempts: 0, waiting: true } }).pending, [p]);
  // a merge pair always fails: the self-heal should have written its alias, whatever the vote file says
  const m = mk('m', 'merge');
  assert.deepEqual(run([m, p]).failing, [m]);
  assert.deepEqual(run([m], { [m.key]: { attempts: 1, result: 'retry' } }).failing, [m]);
  assert.deepEqual(run([m], {}, new Set([m.key])).failing, []);
  // a settler that stopped stamping fails waiting pairs, however few
  const now = Date.parse('2026-12-27T00:00:00Z');
  const at = (lastRunAt) => triageSplitPairs([p], new Set(), {}, { lastRunAt, now }).failing;
  assert.deepEqual(at('2026-12-20T00:00:00Z'), [p]);
  assert.deepEqual(at('2026-12-26T00:00:00Z'), []);
  assert.deepEqual(at(null), []);
  // a pile-up means the vote stopped running: every unvoted pair fails, voted ones do not
  const many = Array.from({ length: MAX_PENDING_REVIEW + 1 }, (_, i) => mk('n' + String.fromCharCode(97 + i)));
  assert.deepEqual(run(many.slice(1)).failing, []);
  assert.deepEqual(run([p, ...many], { [p.key]: { attempts: 1, result: 'retry' } }).failing, many);
});
