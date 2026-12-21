import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildAudienceView, buildCriticView, mentionWord, outletList, outletTag } from '../../src/lib/show-takes-view';

const tier = (n: string) => ({ 'The New York Times': 1, Vulture: 1, 'Broadway News': 1, Deadline: 2 } as Record<string, number>)[n] ?? 3;
const pts = (n: number, outlets: string[]) => Array.from({ length: n }, (_, i) => ({ phrase: `Point ${i + 1}`, outlets }));

test('critic tag names the best-known top-tier outlet, then the rest as a count', () => {
  assert.equal(outletTag(['Broadway News', 'Deadline', 'The New York Times'], tier), 'NYT +2');
  assert.equal(outletTag(['Deadline'], tier), 'Deadline');
});

test('critic view never shows more than 7 lines: good grade 3+2+2 with two splits', () => {
  const split = [{ topic: 'A', praised: ['Vulture'], panned: ['Deadline'] }, { topic: 'B', praised: ['Vulture'], panned: ['Deadline'] }];
  const v = buildCriticView({ loved: pts(6, ['Vulture']), gripes: pts(6, ['Deadline']), split, good: true, minSupport: 4 }, tier)!;
  assert.deepEqual(v.sections.map(s => s.rows.length), [3, 2, 2]);
  const bad = buildCriticView({ loved: pts(6, ['Vulture']), gripes: pts(6, ['Deadline']), split, good: false, minSupport: 4 }, tier)!;
  assert.deepEqual(bad.sections.map(s => s.rows.length), [2, 3, 2]);
  const none = buildCriticView({ loved: pts(6, ['Vulture']), gripes: pts(6, ['Deadline']), split: [], good: true, minSupport: 4 }, tier)!;
  assert.deepEqual(none.sections.map(s => s.rows.length), [4, 3]);
});

test('no gripes: the section says so instead of padding', () => {
  const v = buildCriticView({ loved: pts(4, ['Vulture']), gripes: [], split: [], good: true, minSupport: 6 }, tier)!;
  assert.equal(v.sections[1].rows.length, 0);
  assert.equal(v.sections[1].empty, 'No complaint came up in more than 5 reviews');
});

test('audience labels are words relative to the top line, never numbers', () => {
  assert.equal(mentionWord(60, 60), 'came up a lot');
  assert.equal(mentionWord(20, 60), 'came up often');
  assert.equal(mentionWord(12, 60), 'some mentioned');
  const v = buildAudienceView({ loved: [{ phrase: 'Set design', count: 59 }], gripes: [{ phrase: 'Obstructed seats', count: 15 }], good: true, minSupport: 12 })!;
  assert.ok(v.sections.flatMap(s => s.rows).every(r => r.note && !/\d/.test(r.note)));
});

test('nothing to show when there are no loved points', () => {
  assert.equal(buildAudienceView({ loved: [], gripes: [], good: true, minSupport: 5 }), null);
  assert.equal(buildCriticView(undefined, tier), null);
});

test('views put the most-mentioned point first, even if stored out of order (Galileo, 2026-12-14)', () => {
  const a = buildAudienceView({ loved: [{ phrase: 'Raúl Esparza', count: 19 }, { phrase: 'Science versus religion', count: 36 }], gripes: [], good: true, minSupport: 5 })!;
  assert.deepEqual(a.sections[0].rows.map(r => r.phrase), ['Science versus religion', 'Raúl Esparza']);
  const c = buildCriticView({ loved: [{ phrase: 'One', outlets: ['Vulture'] }, { phrase: 'Three', outlets: ['Vulture', 'Variety', 'Deadline'] }], gripes: [], good: true, minSupport: 1 }, () => 1)!;
  assert.deepEqual(c.sections[0].rows.map(r => r.phrase), ['Three', 'One']);
});

test('wide screens get every outlet, best-known first, same lead as the short tag', () => {
  const v = buildCriticView({ loved: [{ phrase: 'Score', outlets: ['Deadline', 'Broadway News', 'The New York Times'] }], gripes: [], split: [], good: true, minSupport: 3 }, tier)!;
  const row = v.sections[0].rows[0];
  assert.equal(row.note, 'NYT +2');
  assert.equal(row.noteFull, 'NYT, Broadway News, Deadline');
  assert.equal(outletList(['Deadline', 'Deadline'], tier), 'Deadline');
});

test('duplicate and alias outlets count once on phones and wide screens alike', () => {
  const outlets = ['The New York Times', 'New York Times', 'Vulture', 'Vulture'];
  assert.equal(outletTag(outlets, tier), 'NYT +1');
  assert.equal(outletList(outlets, tier), 'NYT, Vulture');
  const v = buildCriticView({ loved: [{ phrase: 'x', outlets: ['Vulture'] }], gripes: [], split: [{ topic: 'Book', praised: ['Deadline', 'Vulture'], panned: ['The New York Times'] }], good: true, minSupport: 3 }, tier)!;
  const split = v.sections[2].rows[0];
  assert.equal(split.pro, 'Vulture +1');
  assert.equal(split.proFull, 'Vulture, Deadline');
  assert.equal(split.conFull, 'NYT');
});
