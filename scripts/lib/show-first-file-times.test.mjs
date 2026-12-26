// BRO-8618: show-first-file-times.js (used by grade-openings.js) reads when a show's review-texts folder got its first file,
// against a real throwaway git repo: the grader uses it to tell a late-added show (Cirque Alice) from an
// outlet the first pass missed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { showFirstFileTimes } = require('./show-first-file-times.js');

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro8618-rt-'));
  const g = (args, date) => execFileSync('git', ['-C', dir, ...args], { env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' }, encoding: 'utf8' });
  g(['init', '-q', '-b', 'main']);
  const add = (file, date) => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), '{}'); g(['add', '-A'], date); g(['commit', '-q', '-m', file], date); };
  return { dir, add };
}

test('first file of a folder born inside the window; null for a folder older than the window', () => {
  const { dir, add } = repo();
  add('old-show/a--x.json', '2026-08-01T10:00:00Z');
  add('cirque-alice-west-end-2026/thestage--o.json', '2026-12-20T16:01:20Z');
  add('cirque-alice-west-end-2026/theatre-weekly--o.json', '2026-12-20T16:33:01Z');
  add('old-show/b--x.json', '2026-12-18T10:00:00Z');
  const since = '2026-12-01T00:00:00Z';
  const ids = ['cirque-alice-west-end-2026', 'old-show', 'no-such-show'];
  const m = showFirstFileTimes(dir, ids, null, since);
  assert.equal(m.get('cirque-alice-west-end-2026'), Date.parse('2026-12-20T16:01:20Z'));
  assert.equal(m.has('old-show'), false, 'folder present at the window start is not late');
  assert.equal(m.has('no-such-show'), false);
  // a first add at or before the shallow boundary is the boundary commit, not a birth
  assert.equal(showFirstFileTimes(dir, ids, Date.parse('2026-12-20T16:01:20Z'), since).has('cirque-alice-west-end-2026'), false);
  // unreadable repo: empty map, never a throw
  assert.equal(showFirstFileTimes(path.join(dir, 'nope'), ids, null, since).size, 0);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

test('no commit before the window in a full clone: folder ages unknowable, nothing judged late', () => {
  const { dir, add } = repo();
  add('cirque-alice-west-end-2026/thestage--o.json', '2026-12-20T16:01:20Z');
  assert.equal(showFirstFileTimes(dir, ['cirque-alice-west-end-2026'], null, '2026-12-01T00:00:00Z').size, 0);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});
