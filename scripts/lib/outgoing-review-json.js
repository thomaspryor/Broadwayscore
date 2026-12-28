'use strict';

// BRO-10060. The staged-file check runs before the final rebase. Check the
// committed result too, including previously committed checkpoints. Never
// resolve a conflict, rewrite a review or print filenames or article text.
const { execFileSync } = require('node:child_process');
const { TextDecoder } = require('node:util');
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const FULL = /^[0-9a-f]{40}$/;
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_OBJECTS = 128;

function git(args, input) {
  // GIT_NO_LAZY_FETCH, not --no-lazy-fetch: git before 2.45 rejects the flag.
  return execFileSync('git', ['--no-replace-objects', ...args], {
    env: { ...process.env, GIT_NO_LAZY_FETCH: '1' }, input, maxBuffer: 2 * MAX_BYTES, timeout: 60000, stdio: ['pipe', 'pipe', 'pipe'],
  });
}
function check(ok) {
  if (!ok) throw new Error('cannot verify outgoing review JSON');
}

// No rename heuristic. Even an exact move must produce an A at the destination.
// -z protects tabs, spaces, newlines and non-ASCII names. Never use names in
// cat-file's line protocol. Only Git object ids are allowed there.
function changedJson(base, tip) {
  check(FULL.test(base) && FULL.test(tip));
  const diff = git(['diff', '--raw', '-z', '--no-renames', '--no-abbrev', '--no-ext-diff',
    '--no-textconv', '--diff-filter=AMT', base, tip, '--']);
  // Split raw bytes first. Unrelated non-UTF-8 names do not affect review
  // uploads. A non-UTF-8 JSON path must fail rather than be silently renamed.
  const fields = diff.toString('latin1').split('\0');
  check(fields.pop() === '' && fields.length % 2 === 0);
  const rows = [];
  for (let i = 0; i < fields.length; i += 2) {
    const m = /^:[0-7]{6} ([0-7]{6}) [0-9a-f]{40} ([0-9a-f]{40}) ([AMT])$/.exec(fields[i]);
    const rawName = fields[i + 1];
    check(m && rawName);
    if (!rawName.endsWith('.json')) continue;
    const name = utf8.decode(Buffer.from(rawName, 'latin1'));
    rows.push({ name, id: m[2], regular: /^100(644|755)$/.test(m[1]), added: m[3] === 'A' });
  }
  return rows;
}

function validJson(raw) {
  try { JSON.parse(utf8.decode(raw)); return true; } catch { return false; }
}

// Count framing separately. A missing object or damaged response is a failed
// check, never evidence that an individual file is bad and can be skipped.
function parseBatch(data, items) {
  const invalid = [];
  let offset = 0;
  for (const { id, size } of items) {
    const line = Buffer.from(id + ' blob ' + size + '\n');
    check(data.subarray(offset, offset + line.length).equals(line));
    offset += line.length;
    check(data[offset + size] === 10);
    if (!validJson(data.subarray(offset, offset + size))) invalid.push(id);
    offset += size + 1;
  }
  check(offset === data.length);
  return invalid;
}

function invalidFiles(rows) {
  const ids = [...new Set(rows.filter(r => r.regular).map(r => r.id))];
  if (!ids.length) return rows;
  const info = git(['cat-file', '--batch-check'], ids.join('\n') + '\n').toString('latin1').split('\n');
  check(info.pop() === '' && info.length === ids.length);
  const invalid = new Set();
  for (const items of batches(ids, info)) {
    const data = git(['cat-file', '--batch'], items.map(x => x.id).join('\n') + '\n');
    for (const id of parseBatch(data, items)) invalid.add(id);
  }
  return rows.filter(r => !r.regular || invalid.has(r.id));
}

function* batches(ids, info) {
  let items = [], bytes = 0;
  for (const [i, id] of ids.entries()) {
    const m = /^([0-9a-f]{40}) blob (0|[1-9]\d*)$/.exec(info[i]);
    check(m && m[1] === id && Number.isSafeInteger(Number(m[2])));
    const size = Number(m[2]);
    check(size <= MAX_BYTES);
    if (items.length >= MAX_OBJECTS || bytes + size > MAX_BYTES) {
      yield items;
      items = [];
      bytes = 0;
    }
    items.push({ id, size });
    bytes += size;
  }
  if (items.length) yield items;
}

function verifiedTip() {
  check(git(['symbolic-ref', '--quiet', 'HEAD']).equals(Buffer.from('refs/heads/main\n')));
  const refs = git(['rev-parse', 'refs/remotes/origin/main', 'refs/heads/main', 'HEAD'])
    .toString('latin1').split('\n');
  check(refs.length === 4 && refs.pop() === '');
  const [base, tip, head] = refs;
  check(FULL.test(base) && FULL.test(tip) && head === tip);
  git(['merge-base', '--is-ancestor', base, tip]);
  const bad = invalidFiles(changedJson(base, tip));
  if (bad.length) {
    console.error('Invalid outgoing review JSON files: ' + bad.length);
    throw new Error('invalid review data');
  }
  return tip;
}

module.exports = { batches, changedJson, invalidFiles, parseBatch, validJson, verifiedTip };

if (require.main === module) {
  try { console.log(verifiedTip()); } catch {
    console.error('::error::Cannot verify outgoing review JSON. The update was not published.');
    process.exitCode = 1;
  }
}
