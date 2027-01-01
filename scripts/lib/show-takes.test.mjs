import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const T = require('./show-takes.js');

const items = Array.from({ length: 40 }, (_, i) => ({ text: `r${i}` }));
const ids = n => Array.from({ length: n }, (_, i) => `R${i + 1}`);

test('a point raised by fewer reviews than the bar is dropped (owner: one gripe is not enough)', () => {
  const res = T.applyRules({ loved: [{ phrase: 'Lead performance', ids: ids(10) }], gripes: [{ phrase: 'Jazz crooner character', ids: ['R1'] }] },
    { kind: 'critic', good: true, items, min: 4 });
  assert.deepEqual(res.loved.map(x => x.phrase), ['Lead performance']);
  assert.equal(res.gripes.length, 0);
  assert.match(res.dropped[0].why, /support 1 < 4/);
});

test('support is counted from distinct cited reviews, not the model\'s claim', () => {
  const res = T.applyRules({ loved: [{ phrase: 'Set design', ids: ['R1', 'R1', 'R2', 'R99', 'x'] }], gripes: [] }, { kind: 'critic', good: true, items, min: 2 });
  assert.equal(res.loved[0].support, 2);
});

test('banned words and dashes are dropped', () => {
  const res = T.applyRules({ loved: [{ phrase: 'Stunning visuals', ids: ids(9) }, { phrase: 'Score — mostly', ids: ids(9) }], gripes: [] }, { kind: 'critic', good: true, items, min: 4 });
  assert.equal(res.loved.length, 0);
});

test('a split shows only when it is real, and a real split replaces the same loved or gripe line', () => {
  assert.equal(T.isRealSplit(6, 3, 6), false);
  assert.equal(T.isRealSplit(4, 4, 4), true);
  assert.equal(T.isRealSplit(12, 4, 4), false);
  const res = T.applyRules({ loved: [{ phrase: 'Projections', ids: ids(8) }], gripes: [], split: [{ topic: 'Projections', praised: ['R1', 'R2', 'R3', 'R4'], panned: ['R5', 'R6', 'R7', 'R8'] }] },
    { kind: 'critic', good: true, items, min: 4 });
  assert.equal(res.split.length, 1);
  assert.equal(res.loved.length, 0);
});

test('lists are capped at 4+3 for a good grade and 3+4 for a bad one', () => {
  const many = n => Array.from({ length: n }, (_, i) => ({ phrase: `Point ${i}`, ids: ids(6) }));
  const good = T.applyRules({ loved: many(6), gripes: many(6) }, { kind: 'audience', good: true, items, min: 5 });
  assert.deepEqual([good.loved.length, good.gripes.length], [4, 3]);
  const bad = T.applyRules({ loved: many(6), gripes: many(6) }, { kind: 'audience', good: false, items, min: 5 });
  assert.deepEqual([bad.loved.length, bad.gripes.length], [3, 4]);
});

test('audience lists refresh from the uncapped total, so big shows do not freeze', () => {
  const now = new Date('2026-12-13T00:00:00Z');
  const prev = { generatedAt: '2026-12-06T00:00:00Z', reviewCount: 240, totalReviews: 900, rulesVersion: T.RULES_VERSION };
  assert.equal(T.isDue('audience', prev, { count: 950 }, now), false);
  assert.equal(T.isDue('audience', prev, { count: 1040 }, now), true);
  assert.equal(T.isDue('audience', { ...prev, generatedAt: '2026-11-01T00:00:00Z' }, { count: 901 }, now), true);
  assert.equal(T.isDue('audience', { ...prev, generatedAt: '2026-11-01T00:00:00Z' }, { count: 900 }, now), false);
});

test('critic lists redo after 3+ review changes, or any change after 14 days', () => {
  const now = new Date('2026-12-13T00:00:00Z');
  const prev = { generatedAt: '2026-12-10T00:00:00Z', reviewCount: 30, inputKey: 'a', rulesVersion: T.RULES_VERSION };
  assert.equal(T.isDue('critic', prev, { count: 31, key: 'b' }, now), false);
  assert.equal(T.isDue('critic', prev, { count: 33, key: 'b' }, now), true);
  assert.equal(T.isDue('critic', { ...prev, generatedAt: '2026-11-20T00:00:00Z' }, { count: 31, key: 'b' }, now), true);
  assert.equal(T.isDue('critic', undefined, { count: 9, key: 'x' }, now), true);
});

test('a critic list that credits a hidden review is redone at once (BRO-10370)', () => {
  const now = new Date('2026-12-13T00:00:00Z');
  const prev = { generatedAt: '2026-12-12T00:00:00Z', reviewCount: 30, inputKey: 'a', rulesVersion: T.RULES_VERSION,
    loved: [{ phrase: 'Songs', outlets: ['Variety', 'The Scots Reviewer'] }], gripes: [], split: [{ topic: 'Book', praised: ['Variety'], panned: ['Time Out'] }] };
  const due = outlets => T.isDue('critic', prev, { count: 29, key: 'b', outlets }, now);
  assert.equal(due(['Variety', 'Time Out', 'The Scots Reviewer', 'Newsday']), false);
  assert.equal(due(['Variety', 'Time Out']), true);
  assert.equal(due(['Variety', 'The Scots Reviewer']), true, 'a split side counts too');
});

test('audience input mixes sources and skips one-liners', () => {
  const by = { 'show-score': [{ text: 'too short', date: '2026-12-01' }, { text: 'x'.repeat(40), date: '2026-12-02' }], mezzanine: [{ text: 'y'.repeat(40), date: '2026-12-03' }] };
  const out = T.pickAudienceReviews(by);
  assert.deepEqual(out.map(r => r.source), ['show-score', 'mezzanine']);
});

test('a rules change redoes stored lists once', () => {
  const now = new Date('2026-12-14T00:00:00Z');
  const prev = { generatedAt: '2026-12-14T00:00:00Z', reviewCount: 30, inputKey: 'a' };
  assert.equal(T.isDue('critic', prev, { count: 30, key: 'a' }, now), true);
  assert.equal(T.isDue('critic', { ...prev, rulesVersion: T.RULES_VERSION }, { count: 30, key: 'a' }, now), false);
});

test('Title Case phrases become sentence case, names keep their capitals', () => {
  const corpus = 'The plot is thin and the payoff weak. It is too similar to Prima Facie. Prima Facie again.';
  assert.equal(T.sentenceCase('Thin Plot And Payoff', corpus), 'Thin plot and payoff');
  assert.equal(T.sentenceCase('Too Similar To Prima Facie', corpus), 'Too similar to Prima Facie');
  assert.equal(T.sentenceCase('Raúl Esparza performance', 'Raúl Esparza sings'), 'Raúl Esparza performance');
});

test('a real split drops the one-sided line on the same topic (Inter Alia, 2026-12-14)', () => {
  const items = Array.from({ length: 30 }, (_, i) => ({ text: `review ${i} about Prima Facie and the plot` }));
  const ids = (a, b) => Array.from({ length: b - a + 1 }, (_, k) => `R${a + k}`);
  const answer = {
    loved: [{ phrase: 'Rosamund Pike performance', ids: ids(1, 20) }],
    gripes: [{ phrase: 'Too Similar To Prima Facie', ids: ids(10, 16) }, { phrase: 'Thin plot and payoff', ids: ids(20, 25) }],
    split: [{ topic: 'Similar To Prima Facie', praised: ids(1, 5), panned: ids(10, 16) }],
  };
  const out = T.applyRules(answer, { kind: 'critic', good: true, items, min: 3 });
  assert.equal(out.split.length, 1);
  assert.deepEqual(out.gripes.map(g => g.phrase), ['Thin plot and payoff']);
  assert.ok(out.dropped.some(d => d.why === 'same topic as a split'));
  assert.equal(T.samePoint('Rosamund Pike performance', 'Similar to Prima Facie'), false);
});

test('names keep their capitals when reviews do not mention them or use the possessive (live bug 2026-12-14)', () => {
  assert.equal(T.sentenceCase("Lizzie Clachan's set", 'The set by Lizzie Clachan was huge.'), "Lizzie Clachan's set");
  assert.equal(T.sentenceCase('Myra Dubois as Ruth', 'no mention here'), 'Myra Dubois as Ruth');
  assert.equal(T.sentenceCase('Thin Plot', 'the plot is thin'), 'Thin plot');
});

test('cleanup pass rewrites unclear lines, drops unsupported ones, and keeps a rewrite that breaks the rules as it was', () => {
  const items = Array.from({ length: 10 }, (_, i) => ({ text: `the cast crawled like dogs ${i}` }));
  const res = { loved: [{ phrase: 'Cast and vocals', support: 5, who: [0, 1, 2, 3, 4] }],
    gripes: [{ phrase: 'Dirt and dog staging', support: 5, who: [0, 1, 2, 3, 4] }, { phrase: 'Seat issues', support: 5, who: [5, 6, 7, 8, 9] }],
    split: [], dropped: [] };
  const out = T.applyCleanup(res, { lines: [
    { n: 1, verdict: 'rewrite', phrase: 'An electrifying cast' },
    { n: 2, verdict: 'rewrite', phrase: 'Cast acting like dogs' },
    { n: 3, verdict: 'drop' },
  ] }, items);
  assert.deepEqual(out.loved.map(r => r.phrase), ['Cast and vocals']);
  assert.deepEqual(out.gripes.map(r => r.phrase), ['Cast acting like dogs']);
  assert.equal(out.gripes[0].support, 5);
  assert.ok(T.buildCleanupPrompt({ title: 'X', res, items }).includes('3. [gripes] "Seat issues"'));
});

test('bare one-word lines and gripes that do not say what was wrong are dropped (Spring Awakening, 2026-12-14)', () => {
  const corpus = 'I saw Raúl Esparza. the direction was odd';
  assert.equal(T.vagueProblem('Direction', 'gripes', corpus), 'one bare word');
  assert.equal(T.vagueProblem('Sound and acoustics', 'gripes', corpus), 'says nothing about what was wrong');
  assert.equal(T.vagueProblem('Distracting set design', 'gripes', corpus), null);
  assert.equal(T.vagueProblem('Cast and vocals', 'loved', corpus), null);
  assert.equal(T.vagueProblem('Esparza', 'loved', corpus), null);
  const res = { loved: [], gripes: [{ phrase: 'Direction', support: 5, who: [0] }, { phrase: 'Muddy sound mix', support: 5, who: [0] }], split: [], dropped: [] };
  const out = T.applyCleanup(res, { lines: [{ n: 1, verdict: 'keep' }, { n: 2, verdict: 'keep' }] }, [{ text: corpus }]);
  assert.deepEqual(out.gripes.map(r => r.phrase), ['Muddy sound mix']);
});

test('lists are ordered by support before capping, whatever order the model used (Galileo, 2026-12-14)', () => {
  const res = { loved: [{ phrase: 'Raúl Esparza', support: 19 }, { phrase: 'Science versus religion', support: 36 }], gripes: [], split: [], dropped: [] };
  assert.deepEqual(T.capLists(res, true).loved.map(r => r.phrase), ['Science versus religion', 'Raúl Esparza']);
});

test('name accents come back from the cast list', () => {
  const names = ['Raúl Esparza', 'Javier Muñoz', 'Joy Woods'];
  assert.equal(T.restoreNameAccents('Raul Esparza performance', names), 'Raúl Esparza performance');
  assert.equal(T.restoreNameAccents("Munoz's Cardinal", names), "Muñoz's Cardinal");
  assert.equal(T.restoreNameAccents('raul is a word here', names), 'raul is a word here');
  assert.equal(T.restoreNameAccents('Joy Woods', names), 'Joy Woods');
});

test('a newly opened show with a couple dozen written reviews gets an audience list (Wild Rose, 2026-12-15)', () => {
  assert.equal(T.audienceEligible(38), true);
  assert.equal(T.audienceEligible(25), true);
  assert.equal(T.audienceEligible(24), false);
  assert.ok(T.minSupport('audience', 25) >= 5);
});

test('two lines about the same named person are one point (Wild Rose, 2026-12-15)', () => {
  const corpus = 'I thought Rose-Lynn was selfish. the cast sang well';
  const res = { loved: [{ phrase: 'Cast performances', support: 9, who: [0] }, { phrase: 'Cast singing', support: 8, who: [0] }],
    gripes: [{ phrase: 'Unlikable Rose-Lynn', support: 6, who: [0] }, { phrase: 'Rose-Lynn characterization', support: 6, who: [0] }], split: [], dropped: [] };
  const out = T.applyCleanup(res, { lines: [] }, [{ text: corpus }]);
  assert.deepEqual(out.gripes.map(r => r.phrase), ['Unlikable Rose-Lynn']);
  assert.equal(out.loved.length, 2);
});

test('a review cut in the middle of an emoji still makes a valid request (Beetlejuice, 2026-12-15)', () => {
  const cut = 'Loved it 😀'.slice(0, 10); // ends on a lone high surrogate
  const body = JSON.stringify({ input: T.wellFormed(cut) });
  assert.ok(!/\\ud[89ab]/i.test(body));
});

// Only successfully cleaned and still intact named results can be reused.
const auditInput = { showId: 'demo', title: 'A Show', good: true, total: 41, policy: 'test-rule-1',
  names: ['Rosé', 'Stage Manager'], items: items.map((it, i) => ({ ...it, head: '(4)', source: 'theatr', id: 'r' + i, sourceRef: 'show-1' })) };
const auditResult = { loved: [{ phrase: 'Lead performance', count: 6 }], gripes: [],
  generatedAt: '2026-12-16T03:00:00Z', reviewCount: 40, totalReviews: 41,
  model: 'provider-id', rulesVersion: T.RULES_VERSION, good: true, minSupport: 5 };
const sig = (input = auditInput, row = auditResult) => T.reuseDigest('audience', input, 'provider-id', row);

test('catalog validation stops missing and broken loads before pruning saved lists', () => {
  const row = { id: 'alpha', title: 'A Show', status: 'open' };
  assert.ok(T.validCatalog([row, { ...row, id: 'beta', status: 'closed' }]));
  for (const bad of [null, [], {}, [null, row], [row, row], [{ ...row, id: '../other' }],
    [{ ...row, status: 'closed' }], [row, { id: 'beta' }]]) assert.equal(T.validCatalog(bad), false);
});

test('saved lists allow missing metadata and extra fields but reject partial or damaged entries', () => {
  const entry = audience => ({ shows: { demo: { audience, extra: 1 } } });
  assert.ok(T.validLists(entry(auditResult)));
  assert.ok(T.validLists({ _meta: {}, shows: {} }));
  for (const bad of [null, [], {}, { shows: [] }, { shows: { demo: {} } },
    { ...entry(auditResult), _meta: 5 }, entry(null), entry({ loved: [] }),
    entry({ ...auditResult, generatedAt: 'today' }), entry({ ...auditResult, loved: [null] }),
    entry({ ...auditResult, gripes: [{ phrase: 'A point', count: -5 }] }),
    entry({ ...auditResult, totalReviews: 1 })]) assert.equal(T.validLists(bad), false);
});

test('named reuse stores a digest without review text and checks the actual saved result', () => {
  const d = sig();
  assert.match(d, /^[a-f0-9]{64}$/);
  const stamped = { ...auditResult, reuseDigest: d };
  assert.equal(T.reusable('audience', auditInput, 'provider-id', JSON.parse(JSON.stringify(stamped)), new Date(auditResult.generatedAt)), true);
  assert.equal(T.reusable('audience', auditInput, 'provider-id', auditResult), false);
  assert.equal(T.reusable('audience', auditInput, 'provider-id', null), false);
  assert.equal(T.reusable('audience', auditInput, 'different', stamped), false);
  assert.equal(T.reusable('critic', auditInput, 'provider-id', stamped), false);
  for (const change of [{ loved: [] }, { loved: [{}] }, { gripes: null }, { gripes: [{ phrase: 'Long second act' }] },
    { generatedAt: 'broken' }, { loved: [{ phrase: 'Changed phrase', count: 6 }] }, { rulesVersion: 0 }]) {
    assert.equal(T.reusable('audience', auditInput, 'provider-id', { ...stamped, ...change }, new Date(auditResult.generatedAt)), false);
  }
});

test('same volume still detects edits, reordered reviews, ratings, sources, names and rules', () => {
  const d = sig();
  for (const change of [{ showId: 'other' }, { title: 'New Name' }, { good: false }, { total: 42 },
    { names: ['Rose'] }, { names: [...auditInput.names].reverse() }, { items: [...auditInput.items].reverse() },
    ...['text', 'source', 'head'].map(k => ({ items: auditInput.items.map((it, i) => i ? it : { ...it, [k]: 'replacement' }) }))]) {
    assert.notEqual(sig({ ...auditInput, ...change }), d);
  }
  assert.equal(sig({ ...auditInput, ignored: 'unrelated' }), d);
  assert.equal(sig(auditInput, { ...auditResult, loved: [] }), null);
  assert.equal(sig(auditInput, { ...auditResult, rulesVersion: 0 }), null);
});

test('critics check outlet and file identifiers as well as text', () => {
  const c = items.map((x, i) => ({ key: 'file' + i, head: '(Outlet ' + i + ')', outlet: 'Outlet ' + i, text: x.text }));
  const record = { ...auditResult, minSupport: 4, split: [], loved: [{ phrase: 'Lead performance', outlets: c.slice(0, 4).map(x => x.outlet) }],
    inputKey: c.map(v => v.key).join('|') };
  const digest = values => T.reuseDigest('critic', { ...auditInput, items: values }, record.model, record);
  assert.match(digest(c), /^[a-f0-9]{64}$/);
  for (const k of ['key', 'head', 'outlet', 'text', 'sourceRecord']) {
    assert.notEqual(digest(c.map((x, i) => i ? x : { ...x, [k]: 'changed' })), digest(c));
  }
  assert.equal(digest(c.map((x, i) => i ? x : { ...x, key: c[1].key })), null);
  assert.equal(digest(c.map((x, i) => i ? x : { ...x, key: '' })), null);
});

test('cleanup verdicts must be complete and unambiguous to permit reuse', () => {
  const res = { loved: [{ phrase: 'Quiet second act', who: [0,1,2] }], gripes: [], split: [{ topic: 'Closing song', praised: [1,2], panned: [3,4] }] };
  const one = { n: 1, verdict: 'keep' }, two = { n: 2, verdict: 'rewrite', phrase: 'Closing number' };
  const check = lines => T.completeCleanup(res, { lines });
  assert.equal(check([two, one]), true);
  assert.equal(check([one, { n: 2, verdict: 'drop' }]), true);
  for (const lines of [null, [], [one], [one, one], [one, null], [one, one, two],
    [one, { n: 3, verdict: 'keep' }], [one, { n: 2, verdict: 'rewrite' }],
    [one, { n: 2, verdict: 'rewrite', phrase: 'Stunning!' }], [one, { n: 2, verdict: 'unknown' }]]) {
    assert.equal(check(lines), false);
  }
});

test('reuse needs an exact source, rule bytes and a current date', () => {
  const saved = { ...auditResult, reuseDigest: sig() };
  const today = new Date(auditResult.generatedAt);
  const check = (change = {}, days = 0) => T.reusable('audience', { ...auditInput, ...change }, saved.model, saved, new Date(+today + days * 86400000));
  assert.equal(check(), true);
  assert.equal(check({ policy: 'rule-changed' }), false);
  assert.equal(check({ policy: null }), false);
  for (const k of ['sourceRef', 'id']) {
    for (const v of ['changed', null]) {
      assert.equal(check({ items: auditInput.items.map((x, i) => i ? x : { ...x, [k]: v }) }), false);
    }
  }
  assert.equal(check({}, -1), false);
  assert.equal(check({}, 27), true);
  assert.equal(check({}, 28), false);
});

test('do not endorse incomplete or cross-source model citations', () => {
  const check = (ids, split = []) => T.completeDraft('critic', { loved: [{ phrase: 'The lighting', ids }], gripes: [], split }, 8);
  assert.ok(check(['R1', 'R2', 'R3']));
  for (const refs of [['R1','R2','R3','R9'], ['R1','R2','R2'], ['A1','A2','A3'], ['R3x'], [3], []]) {
    assert.equal(check(refs), false);
  }
  assert.equal(check(['R1'], [{ topic: 'The lights', praised: ['R1'], panned: ['R1'] }]), false);
  assert.equal(T.completeDraft('audience', { loved: [] }, 35), false);
  assert.equal(T.completeDraft('audience', { loved: [], gripes: [] }, 35), false);
});
