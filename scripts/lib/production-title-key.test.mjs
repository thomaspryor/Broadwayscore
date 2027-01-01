// Class guard for BRO-10505 (GitHub #1275): accents, "&" and punctuation must not split one title into two.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { productionTitleKey: key, productionTitleKeyNoYear, titleSpellingSplits } = require('./production-title-key.js');
const { playedBroadway, normalizeTitle } = require('./work-identity.js');
const { buildMultiProdYearGuard } = require('./review-guards.js');
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('one title, two spellings: same key', () => {
  for (const [a, b] of [
    ['Les Misérables', 'Les Miserables'],
    ['Les Mise\u0301rables', 'Les Misérables'],
    ["Love's Labour's Lost", 'Loves Labours Lost'],
    ["Dead Girl's Quinceanera", 'Dead Girl’s Quinceañera'],
    ['Romeo + Juliet', 'Romeo & Juliet'],
    ['Romeo & Juliet', 'Romeo and Juliet'],
    ['Topdog / Underdog', 'Topdog/Underdog'],
    ['Pretty Woman: The Musical', 'Pretty Woman – The Musical'],
    ['Moby Dick', 'Moby-Dick'],
    ['"MASTER HAROLD"…and the boys', 'Master Harold and the Boys'],
    ['Tick, Tick… BOOM!', 'tick...tick, Boom!'],
    ['4.48 Psychosis', '448 Psychosis'],
  ]) assert.equal(key(a), key(b), `${a} / ${b}`);
  assert.equal(productionTitleKeyNoYear('Les Misérables (2014)'), key('Les Miserables'));
});

test('different titles keep different keys', () => {
  for (const [a, b] of [
    ['Ghostlight', 'Ghost Light'], // Punchdrunk 2026 vs a 2017 Off-Broadway play
    ['Six', 'Sex'],
    ['Oliver!', 'Olivier'],
    ['Les Misérables', 'Les Misérables: The Arena Concert Spectacular'],
    ['!!!', '???'],
    ['東京', '大阪'],
  ]) assert.notEqual(key(a), key(b), `${a} / ${b}`);
  assert.equal(key(null), '');
});

test('work identity and the review year guard see accented and plain rows as siblings', () => {
  const plain = { id: 'lm-1987', title: 'Les Miserables', category: 'broadway', status: 'closed', openingDate: '1987-03-12', type: 'musical' };
  const accented = { id: 'lm-2014', title: 'Les Misérables', category: 'broadway', status: 'closed', openingDate: '2014-03-23', type: 'musical' };
  assert.equal(normalizeTitle(plain.title), normalizeTitle(accented.title));
  assert.equal(playedBroadway({ ...accented, id: 'lm-regional', category: 'regional' }, [plain]), true);
  assert.deepEqual(buildMultiProdYearGuard([plain, accented])['lm-1987'].siblings.map((s) => s.id), ['lm-2014']);
});

test('titleSpellingSplits names the row missing its accent or apostrophe, and ignores billing differences', () => {
  const t = (...titles) => titleSpellingSplits(titles.map((title, i) => ({ id: `s${i}`, title })));
  assert.deepEqual(t('Les Misérables', 'Les Miserables').map((x) => x.ids), [['s1']]);
  assert.deepEqual(t('Loves Labours Lost', "Love's Labour's Lost").map((x) => x.ids), [['s0']]);
  assert.deepEqual(t("It's a Wonderful Life", 'It’s A Wonderful Life'), []);
  assert.deepEqual(t('Trelawny of the "Wells"', "Trelawny of the 'Wells'"), []);
  assert.deepEqual(t('Girls & Boys', 'Girls and Boys'), []);
});

// The fault came from hand-copied normalizers that delete accented letters. These files group productions
// by title, so they must use the shared key and must not grow a private copy again.
test('files that group productions by title use the shared key', () => {
  const files = {
    'src/lib/data-core.ts': ['getOtherProductions', 'getToursOf', 'sharedTitleKey', 'baseTitle'],
    'src/lib/box-office-this-week.ts': ['allTimeLeaderRows'],
    'src/lib/diary-search-merge.ts': ['mergeDiaryShows'],
    'src/lib/same-title-shows.ts': ['normalizeTitle'],
    'scripts/generate-mobile-show-details.js': ['siblingProductions'],
    'scripts/generate-related-shows.js': ['getBaseTitle'],
    'scripts/lib/review-guards.js': ['buildMultiProdYearGuard'],
  };
  for (const [file, fns] of Object.entries(files)) {
    const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
    for (const fn of fns) {
      const at = src.search(new RegExp(`function ${fn}\\b`));
      assert.ok(at >= 0, `${file}: ${fn} not found`);
      const body = src.slice(at, src.indexOf('\n}\n', at));
      assert.match(body, /productionTitleKey(NoYear)?\(/, `${file}: ${fn} must use productionTitleKey`);
    }
  }
});

test('no private copy of the accent-deleting title normalizer', () => {
  const copies = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== 'node_modules') walk(p); continue; }
      if (!/\.(ts|tsx|js|mjs)$/.test(e.name) || /\.test\./.test(e.name)) continue;
      if (fs.readFileSync(p, 'utf8').includes(".replace(/[^\\w\\s']/g, '')")) copies.push(path.relative(ROOT, p));
    }
  };
  for (const d of ['src', 'scripts']) walk(path.join(ROOT, d));
  assert.deepEqual(copies, [], 'use productionTitleKey from scripts/lib/production-title-key.js');
});
