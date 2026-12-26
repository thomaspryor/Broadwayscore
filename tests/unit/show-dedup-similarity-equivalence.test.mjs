// BRO-7144: areTitlesSimilar uses a bounded Levenshtein; it must give the same verdict
// as the original "full distance, then compare" rule, and the per-row profile cache
// must not serve stale values after an in-place title edit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { areTitlesSimilar, levenshteinDistance, checkForDuplicate, isColonSegmentVariant } = require('../../scripts/lib/deduplication.js');

function reference(t1, t2) {
  const maxLen = Math.max(t1.length, t2.length);
  if (maxLen === 0) return false;
  const threshold = maxLen < 6 ? 0.9 : 0.85;
  if (Math.abs(t1.length - t2.length) > maxLen * (1 - threshold)) return false;
  return 1 - levenshteinDistance(t1, t2) / maxLen >= threshold;
}

test('areTitlesSimilar matches the full-Levenshtein rule on random near-miss strings', () => {
  let seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const alpha = 'abcde ';
  const word = (n) => Array.from({ length: n }, () => alpha[Math.floor(rnd() * alpha.length)]).join('');
  let similar = 0;
  for (let i = 0; i < 4000; i++) {
    const a = word(2 + Math.floor(rnd() * 24));
    let b = a.split('');
    const edits = Math.floor(rnd() * 5);
    for (let e = 0; e < edits; e++) {
      const k = Math.floor(rnd() * (b.length + 1));
      const op = Math.floor(rnd() * 3);
      if (op === 0) b.splice(k, 0, alpha[Math.floor(rnd() * 6)]);
      else if (op === 1 && b.length) b.splice(Math.min(k, b.length - 1), 1);
      else if (b.length) b[Math.min(k, b.length - 1)] = alpha[Math.floor(rnd() * 6)];
    }
    b = b.join('');
    const want = reference(a, b);
    if (want) similar++;
    assert.equal(areTitlesSimilar(a, b), want, `${JSON.stringify(a)} vs ${JSON.stringify(b)}`);
  }
  assert.ok(similar > 100, 'sample must include real similar pairs');
});

test('checkForDuplicate notices an in-place title edit (profile cache is not stale)', () => {
  const existing = { id: 'foo-2026', slug: 'foo-2026', title: 'Totally Different', category: 'broadway', venue: 'A Theatre' };
  const cand = { id: 'hamilton-2026', slug: 'hamilton-2026', title: 'Hamilton Returns Again', category: 'broadway', venue: 'A Theatre' };
  assert.equal(checkForDuplicate(cand, [existing]).isDuplicate, false);
  existing.title = 'Hamilton Returns Again';
  assert.equal(checkForDuplicate(cand, [existing]).isDuplicate, true);
});

test('areTitlesSimilar agrees with the full rule at the exact threshold boundary for every length', () => {
  for (let len = 6; len <= 120; len++) {
    const threshold = 0.85;
    // Largest edit count still similar, and one past it, built with substitutions only.
    let ok = 0;
    while (1 - (ok + 1) / len >= threshold) ok++;
    const base = 'a'.repeat(len);
    const sub = (n) => 'b'.repeat(n) + 'a'.repeat(len - n);
    for (const n of [ok, ok + 1]) {
      assert.equal(areTitlesSimilar(base, sub(n)), 1 - levenshteinDistance(base, sub(n)) / len >= threshold, `len ${len} edits ${n}`);
    }
  }
});

test('checkForDuplicate notices an in-place venue edit and still honours live category/type', () => {
  const a = { id: 'x-2026', slug: 'x-2026', title: 'Long Shared Title Start One', category: 'broadway', venue: 'Hall One' };
  const b = { id: 'y-2026', slug: 'y-2026', title: 'Long Shared Title Start Two', category: 'broadway', venue: 'Hall Two' };
  const before = checkForDuplicate(b, [a]).isDuplicate;
  a.venue = 'Hall Two';
  assert.equal(checkForDuplicate(b, [a]).isDuplicate, true, `venue edit must be seen (was ${before})`);
  a.category = 'west-end';
  assert.equal(checkForDuplicate(b, [a]).isDuplicate, false, 'category read live: cross-market skipped');
  a.category = 'broadway';
  a.type = 'opera';
  // A typed candidate: an untyped listing row is compared with opera rows (BRO-9524).
  assert.equal(checkForDuplicate({ ...b, type: 'play' }, [a]).isDuplicate, false, 'type read live: opera vs non-opera skipped');
});

// BRO-9972: warm each row first. The order and the reason are used in the
// refusal message, and an exemption for the first row must expose the next.
test('duplicate lookup follows changes between an id and its slug fallback', () => {
  const candidate = { id: 'current-2020', slug: 'current-2020', title: 'Dream Sequence', venue: 'Lyceum Theatre' };
  const first = { ...candidate, id: 'other-2020', slug: 'spare-2020', title: 'In the Garden' };
  const next = { ...candidate, id: 'later-2020' };
  const check = (expected, reason) => {
    const result = checkForDuplicate(candidate, [first, next]);
    assert.equal(result.existingShow, expected);
    assert.equal(result.reason, reason);
  };
  const exact = 'Exact title match: "Dream Sequence"';
  check(next, exact);
  first.id = 'dream-sequence-2020';
  check(first, 'ID base match: "dream-sequence" matches existing "dream-sequence-2020"');
  first.id = '';
  check(next, exact);
  first.slug = 'dream-sequence-2020';
  check(first, 'ID base match: "dream-sequence" matches existing ""');
  first.id = null;
  first.slug = 'other-2020';
  check(next, exact);
  first.slug = 'dream-sequence-2020';
  check(first, 'ID base match: "dream-sequence" matches existing "null"');
  first.id = 'other-2020';
  check(first, 'Slug prefix match: "dream-sequence" vs "dream-sequence-2020"');
  first.slug = 'other-2020';
  check(next, exact);
});

test('links added or removed on either side stay live after the first match', () => {
  const a = { id: 'earlier', title: 'Spring Parade', slug: 'earlier' };
  const b = { id: 'current', title: a.title, slug: 'current' };
  const match = () => checkForDuplicate(b, [a]).existingShow;
  for (const [row, other] of [[a, b], [b, a]]) {
    for (const [key, value] of [
      ['priorRuns', [{ productionId: other.id }]], ['distinctFrom', [{ id: other.id }]],
      ['transferOf', other.id], ['transferredTo', other.id],
    ]) {
      assert.equal(match(), a);
      row[key] = value;
      assert.equal(match(), null, key);
      if (Array.isArray(value)) value.length = 0;
      else delete row[key];
      assert.equal(match(), a, key);
    }
  }
});

test('non-string ids still follow exact matches and exemptions before conversion', () => {
  const candidate = { id: 'candidate', slug: 'candidate', title: 'Garden', openingDate: '2025-01-01' };
  const first = { ...candidate, id: { toString: null }, slug: 'garden-2025' };
  const next = { ...candidate, id: 'later' };
  const check = () => checkForDuplicate(candidate, [first, next]);
  assert.equal(check().existingShow, first);
  first.priorRuns = ['candidate'];
  assert.equal(check().existingShow, next);
  first.priorRuns = [];
  first.title = 'A Different Show';
  assert.throws(check, TypeError, 'reaching the id comparison must still reject an unconvertible id');
  for (const id of [0, false, null]) {
    first.id = id;
    assert.match(check().reason, /^ID base match:/);
  }
  for (const id of [123, {}, ['another']]) {
    first.id = id;
    assert.match(check().reason, /^Slug prefix match:/);
  }
  first.id.push('garden');
  assert.match(check().reason, /^Slug prefix match:/);
  first.id.shift();
  assert.match(check().reason, /^ID base match:/);
});

test('the raw title length breaks colon-segment ties before accents or whitespace are removed', () => {
  const full = 'Rêve: Nights';
  const padded = 'Nights'.padEnd(full.length);
  assert.equal(isColonSegmentVariant(padded, full), true);
  assert.equal(isColonSegmentVariant(full, padded), false);
  assert.equal(isColonSegmentVariant(padded + ' ', full), false);
  assert.equal(isColonSegmentVariant(null, full), false);
  assert.equal(isColonSegmentVariant(2026, 'Rêve: 2026'), true);
});

test('subtitle and title-order comparisons follow edits on the same two rows', () => {
  const a = { id: 'x', title: 'Summer Days: Dream Sequence', slug: 'x', venue: 'Lyceum Theatre' };
  const b = { id: 'y', title: 'Dream Sequence', slug: 'y', venue: a.venue };
  const compare = () => checkForDuplicate(b, [a]);
  assert.match(compare().reason, /colon-segment title/);
  a.title = 'Été / Jour / Jour';
  assert.equal(compare().isDuplicate, false);
  b.title = 'Jour / Ete / Jour';
  assert.match(compare().reason, /title-order swap/);
  a.venue = '59E59 Theater A';
  b.venue = '59E59 Theater C';
  assert.equal(compare().isDuplicate, false);
  b.venue = a.venue;
  assert.match(compare().reason, /title-order swap/);
  a.title = 'Été / Jour / Nuit';
  assert.equal(compare().isDuplicate, false);
});

// BRO-9998: only compare a catalog row with earlier rows in its market.
// The separate work-identity advisory can see later rows and other markets.
const { findCatalogDuplicates } = require('../../scripts/lib/deduplication.js');
const { findIndistinguishableSiblings } = require('../../scripts/lib/work-identity.js');

function production(id, category, extra = {}) {
  return { id, slug: id, title: 'Snowlight', venue: 'Example Hall', category, ...extra };
}

test('catalog audit retains skipped priors, original order, reason and identity', () => {
  const westEnd = production('gb', 'west-end');
  const first = production('prior', 'broadway');
  const second = production('next', 'off-broadway');
  const later = production('later', 'broadway');
  const london = production('uk', 'off-west-end');
  const rows = [westEnd, first, second, later, london];
  const hits = findCatalogDuplicates(rows, new Set([first.id]), new Set([second.slug]));
  assert.equal(hits.length, 2);
  assert.equal(hits[0].show, later);
  assert.equal(hits[0].check.existingShow, first);
  assert.equal(hits[1].show, london);
  assert.equal(hits[1].check.existingShow, westEnd);
  assert.deepEqual(hits[0].check, checkForDuplicate(later, rows.slice(0, 3)));
  assert.deepEqual(hits[1].check, checkForDuplicate(london, rows.slice(0, 4)));
  // A slug-skipped row still counts when the earlier prior is a declared transfer.
  later.transferOf = first.id;
  assert.equal(findCatalogDuplicates(rows, new Set([first.id]), new Set([second.slug]))[0].check.existingShow, second);
});

test('a catalog audit skips cross-market work but retains untyped opera matches and current links', () => {
  let reads = 0;
  const ny = production('us', 'broadway');
  Object.defineProperty(ny, 'category', { get() { reads++; return 'broadway'; } });
  const gb = production('opera', 'west-end', { type: 'opera' });
  const listing = production('listing', 'off-west-end');
  const rows = [ny, gb, listing];
  const hits = findCatalogDuplicates(rows, new Set(), new Set());
  assert.equal(hits.length, 1);
  assert.equal(hits[0].check.existingShow, gb);
  assert.equal(reads, 1, 'do not reconsider the New York row for each London query');
  listing.distinctFrom = [gb.id];
  assert.deepEqual(findCatalogDuplicates(rows, new Set(), new Set()), []);
  listing.category = 'regional';
  assert.equal(findCatalogDuplicates(rows, new Set(), new Set())[0].check.existingShow, ny);
});

test('the first row in a later market is checked even against an empty pool', () => {
  const bad = production('bad', 'west-end', { title: null });
  const valid = production('valid', 'broadway');
  assert.deepEqual(findCatalogDuplicates([bad, valid], new Set(), new Set()), []);
  // Preserve the existing validation error. Parsed records can have null fields.
  assert.throws(() => checkForDuplicate(bad, [valid]), TypeError);
  assert.throws(() => findCatalogDuplicates([valid, bad], new Set(), new Set()), TypeError);
});

test('work audit includes later siblings in other markets, in order, using the work title key', () => {
  const bare = production('new', 'west-end', { title: 'Snowlight!', type: 'play' });
  const sibling = production('old', 'broadway', {
    type: 'musical', creativeTeam: [{ role: 'Book', name: 'Example Writer' }],
  });
  const next = { ...sibling, id: 'second' };
  const all = [bare, sibling, next];
  const hits = findIndistinguishableSiblings([bare, sibling], all);
  assert.deepEqual(hits, [{ s: bare, sib: sibling.id }]);
  assert.equal(hits[0].s, bare);
  bare.sameWorkAs = [sibling.id];
  assert.deepEqual(findIndistinguishableSiblings([bare], all), [{ s: bare, sib: next.id }]);
  next.title = 'Another Show';
  assert.deepEqual(findIndistinguishableSiblings([bare], all), []);
});

test('catalog matches the full prefix for mixed pools, transfers and missing categories', () => {
  const us = production('one', 'broadway');
  const uk = production('two', 'west-end', { transferredTo: us.id });
  const rows = [us, uk, production('local', 'off-broadway', { transferOf: uk.id }),
    production('unknown', undefined), production('away', 'off-west-end'),
    production('tba', null), production('other', 'unknown-category')];
  // Exercise every prefix with the real checker as the oracle, including
  // the first UK query. A transfer is an exemption, never a positive match.
  const hits = findCatalogDuplicates(rows, new Set(), new Set());
  for (let i = 1; i < rows.length; i++) {
    const expected = checkForDuplicate(rows[i], rows.slice(0, i));
    const actual = hits.find(hit => hit.show === rows[i]);
    assert.equal(!!actual, expected.isDuplicate);
    if (actual) {
      assert.equal(actual.check.existingShow, expected.existingShow);
      assert.equal(actual.check.reason, expected.reason);
    }
  }
});

test('work audit falls back to the original lazy title reads on malformed data', () => {
  const odd = { id: 'odd', title: { toString: 0 }, workKey: 'known' };
  // An already identified work does not read its title. Indexing it would throw.
  assert.deepEqual(findIndistinguishableSiblings([odd], [odd]), []);
  assert.deepEqual(findIndistinguishableSiblings([], [odd]), []);
  const known = production('regular', 'broadway');
  const credited = { ...odd, workKey: null, creativeTeam: [{ role: 'Book', name: 'Example Writer' }] };
  assert.deepEqual(findIndistinguishableSiblings([odd, credited], [known]), []);
  const missing = { id: 'new', title: null, workKey: null, creativeTeam: [] };
  assert.deepEqual(findIndistinguishableSiblings([missing], [missing, known]), []);
});
