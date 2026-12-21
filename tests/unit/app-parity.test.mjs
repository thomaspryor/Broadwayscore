// BRO-9475: website commits that change app-mirrored screens must leave an app task.
// Replays the Dec 15 miss (BRO-9401 score panels shipped web-only) through the real helper.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const ap = require('../../scripts/lib/app-parity.js');

const HERO = 'src/components/show-page/ShowHeroRedesign.tsx';

test('every mirrored path exists (a rename must update the list)', () => {
  for (const p of ap.MIRRORED_PATHS) assert.ok(existsSync(new URL(`../../${p}`, import.meta.url)), p);
});

test('the Dec 15 score panel commits become one BRO-9401 port task', () => {
  const commits = [
    { sha: '1cf8cf2b01aa', subject: 'Score panel: 16px above it (BRO-9401)', body: '', files: [HERO] },
    { sha: '1f9795a36daa', subject: 'Show page header: critic score share one panel (BRO-9401)', body: '', files: [HERO, 'tests/unit/x.test.mjs'] },
    { sha: 'bf14b589f7aa', subject: 'loved/gripes move (BRO-9401)', body: '', files: ['src/components/show-page/TakeLists.tsx'] },
  ];
  const groups = ap.groupForCards(ap.commitsNeedingAppPort(commits));
  assert.equal(groups.length, 1);
  assert.equal(groups[0].key, 'BRO-9401');
  assert.deepEqual(groups[0].files.sort(), [HERO, 'src/components/show-page/TakeLists.tsx'].sort());
  assert.match(ap.cardNotes(groups[0]), /APP-PARITY-WEB BRO9401/);
  assert.match(ap.cardTitle(groups[0]), /^App parity \(BRO-9401\)/);
});

test('opt-out line, bot commits and unrelated files file nothing', () => {
  const commits = [
    { sha: 'a1', subject: 'Hero tweak (BRO-1)', body: 'APP-PARITY: 76c9761', files: [HERO] },
    { sha: 'a2', subject: 'Hero copy (BRO-2)', body: 'APP-PARITY: n/a web-only SEO text', files: [HERO] },
    { sha: 'a3', subject: 'data: rebuild [skip ci]', body: '', files: [HERO] },
    { sha: 'a4', subject: 'Footer link (BRO-3)', body: '', files: ['src/components/Footer.tsx'] },
  ];
  assert.deepEqual(ap.commitsNeedingAppPort(commits), []);
});

test('a commit with no card id is its own task', () => {
  const g = ap.groupForCards(ap.commitsNeedingAppPort([{ sha: 'd3411fb67e99', subject: 'Match colors', body: '', files: ['src/lib/audience-grade-utils.ts'] }]));
  assert.equal(g[0].key, 'd3411fb67e');
});

test('the subject card id wins over an older id cited in the body', () => {
  const g = ap.groupForCards([{ sha: 'e1e1e1e1e1e1', subject: 'Hero fix (BRO-9500)', body: 'regression from BRO-9401', files: [HERO] }]);
  assert.equal(g[0].key, 'BRO-9500');
});

test('markers match exactly: BRO947 is not BRO9475', () => {
  assert.equal(ap.describesKey('APP-PARITY-WEB BRO9475', 'BRO-947'), false);
  assert.equal(ap.describesKey('see APP-PARITY-WEB BRO947.', 'BRO-947'), true);
});

test('handled commits are skipped, later ones go on the open card, a closed card gets a new one', () => {
  const c1 = { sha: 'aaaaaaaaaa11', subject: 'Panel (BRO-9401)', body: '', files: [HERO] };
  const c2 = { sha: 'bbbbbbbbbb22', subject: 'Panel spacing (BRO-9401)', body: '', files: [HERO] };
  const [g] = ap.groupForCards([c2, c1]);
  const open = { identifier: 'BRO-1', description: 'APP-PARITY-WEB BRO9401\n- aaaaaaaaaa x', state: { type: 'started' } };
  let [a] = ap.planActions([g], [open]);
  assert.equal(a.kind, 'append');
  assert.deepEqual(a.commits.map((c) => c.sha), [c2.sha]);
  [a] = ap.planActions([g], [{ ...open, description: `${open.description}\n- bbbbbbbbbb y` }]);
  assert.equal(a.kind, 'skip');
  [a] = ap.planActions([g], [{ ...open, state: { type: 'duplicate' } }]);
  assert.equal(a.kind, 'file');
  assert.deepEqual(a.commits.map((c) => c.sha), [c2.sha]);
  [a] = ap.planActions([g], []);
  assert.equal(a.kind, 'file');
  assert.equal(a.commits.length, 2);
});
