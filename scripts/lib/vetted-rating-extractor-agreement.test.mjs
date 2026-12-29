import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
// Before anything reads show titles: a fixed list, never the live file.
process.on('exit', require('./shows-json-fixture.js').useShowsFixture([{ id: 'hamilton-2015', title: 'Hamilton' }, { id: 'wicked-2003', title: 'Wicked' }]));
const { listDisagreements } = require('./vetted-rating-extractor-agreement.js');
const { makeTmpDir } = require('./tmpdir-for-tests.js');

function corpus(t, records) {
  const root = makeTmpDir(t, 'vetted-');
  fs.mkdirSync(path.join(root, 'show-a'));
  records.forEach((r, i) => fs.writeFileSync(path.join(root, 'show-a', `r${i}.json`), JSON.stringify(r)));
  return root;
}
const fake = (score) => () => ({ originalScore: score + '/5 stars', normalizedScore: score * 20, source: 'x' });

test('flags a vetted rating the extractor still contradicts', (t) => {
  const root = corpus(t, [{ originalScore: '3/5 stars', originalScoreSource: 'manual-verified', fullText: 'x', outletId: 'o' }]);
  const r = listDisagreements(root, { extractScore: fake(5) });
  assert.equal(r.checked, 1);
  assert.equal(r.disagreements.length, 1);
});
test('agreement, extractor abstaining, and non-vetted sources are not flagged', (t) => {
  const root = corpus(t, [
    { originalScore: '3/5 stars', originalScoreSource: 'manual-verified', fullText: 'x' },
    { originalScore: '1/5 stars', originalScoreSource: 'json-ld', fullText: 'x' },
    { originalScore: '1/5 stars', originalScoreSource: 'manual-verified', fullText: 'x' },
  ]);
  assert.equal(listDisagreements(root, { extractScore: (_h, _t, _o) => null }).disagreements.length, 0);
  assert.equal(listDisagreements(root, { extractScore: fake(3) }).disagreements.length, 1); // only the 1/5 vetted one
});

test('BRO-10065: the extractor is told which show the file is for, even when the file carries no title', (t) => {
  const root = makeTmpDir(t, 'vetted-');
  const seen = [];
  const ids = ['hamilton-2015', 'wicked-2003'];
  for (const id of ids) {
    fs.mkdirSync(path.join(root, id));
    fs.writeFileSync(path.join(root, id, 'r.json'), JSON.stringify({ originalScore: '3/5 stars', originalScoreSource: 'manual-verified', fullText: 'x', outletId: 'o' }));
  }
  listDisagreements(root, { extractScore: (_h, _t, _o, title) => { seen.push(title); return null; } });
  assert.deepEqual(seen.sort(), ['Hamilton', 'Wicked']);
});

test('BRO-10065: every script that reads a star from a page names the show, or a multi-show page gives another show\'s star', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const missing = [];
  let calls = 0;
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules') continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      if (!/\.(js|ts|mjs)$/.test(e.name) || /\.test\./.test(e.name) || e.name.startsWith('test-')) continue;
      const src = fs.readFileSync(p, 'utf8');
      // An alias would hide its calls from this scan.
      if (/\bextractScore\s*:\s*(?!extractScore\b)[A-Za-z_$][\w$]*[^}]*\}\s*=\s*require\([^)]*score-extractors/.test(src)) missing.push(`${path.relative(root, p)}: aliases extractScore`);
      for (const m of src.matchAll(/(?<!function )\bextractScore\(/g)) {
        const lineStart = src.lastIndexOf('\n', m.index) + 1;
        if (/^\s*(\*|\/\/)/.test(src.slice(lineStart, m.index))) continue;
        let depth = 1, commas = 0, i = m.index + m[0].length;
        const from = i;
        for (; i < src.length && depth; i++) {
          if ('([{'.includes(src[i])) depth++;
          else if (')]}'.includes(src[i])) depth--;
          else if (src[i] === ',' && depth === 1) commas++;
        }
        if (i - from === 1) continue; // extractScore() in prose
        calls++;
        const last = src.slice(from, i - 1).split(',').pop().trim();
        if (commas < 3 || /^(''|""|undefined|null)$/.test(last) || /\|\|\s*(''|"")$/.test(last)) missing.push(`${path.relative(root, p)}: ${src.slice(m.index, i)}`);
      }
    }
  };
  walk(root);
  assert.ok(calls >= 15, `only ${calls} calls found: the scan is broken`);
  assert.deepEqual(missing, []);
});
