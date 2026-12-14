import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { landingsForCard, landingReceiptNote } = require('./card-landings.js');

const rows = [
  { branch: 'land/bro-9330-thread-answers', receipt: 'present' },
  { branch: 'land/bro-9330-followups', receipt: 'missing' },
  { branch: 'land/job/linear-BRO-9330-abc', receipt: 'not-required' },
  { branch: 'land/codex-bro-9330', receipt: 'missing' },
  { branch: 'land/bro-93301-other', receipt: 'missing' },
  { branch: 'land/bro-933-other', receipt: 'missing' },
  { branch: 'land/xbro-9330', receipt: 'missing' },
  { branch: 'land/bro9330_tidy', receipt: 'present' },
];

test('matches only the card named in the branch', () => {
  assert.deepEqual(landingsForCard('BRO-9330', rows).map((r) => r.branch),
    ['land/bro-9330-thread-answers', 'land/bro-9330-followups', 'land/job/linear-BRO-9330-abc', 'land/codex-bro-9330', 'land/bro9330_tidy']);
  assert.deepEqual(landingsForCard('nonsense', rows), []);
});

test('warns on landings without a receipt, quiet summary otherwise', () => {
  const n = landingReceiptNote('BRO-9330', rows.slice(0, 4));
  assert.equal(n.warn, true);
  assert.match(n.text, /4 landing\(s\): 1 with a review receipt, 1 too small to need one, 2 without/);
  const ok = landingReceiptNote('BRO-9330', rows.slice(0, 1));
  assert.equal(ok.warn, false);
  assert.equal(landingReceiptNote('BRO-1', rows), null);
});

test('reads the ledger file from a repo dir (fixture, no origin/main there)', (t) => {
  const { readLandings } = require('./card-landings.js');
  const { makeTmpDir } = require('./tmpdir-for-tests.js');
  const fs = require('fs'); const path = require('path');
  const dir = makeTmpDir(t, 'card-landings-');
  fs.mkdirSync(path.join(dir, 'data', 'audit'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'data', 'audit', 'landings.jsonl'),
    JSON.stringify({ sha: 'a1', branch: 'land/bro-9330-x', receipt: 'missing' }) + '\nnot json\n');
  const rows = readLandings(dir);
  assert.equal(rows.length, 1);
  assert.equal(landingReceiptNote('BRO-9330', rows).warn, true);
  assert.deepEqual(readLandings(path.join(dir, 'nope')), []);
});

test('the Done gate prints it', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../linear-brain.js', import.meta.url), 'utf8');
  assert.match(src, /require\('\.\/lib\/card-landings\.js'\)/);
});
