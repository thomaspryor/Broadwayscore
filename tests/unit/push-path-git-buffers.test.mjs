// BRO-8432 class guard: every node helper push-with-retry.sh runs must give git calls that can list files or print
// blobs a maxBuffer. spawnSync/execFileSync default to 1 MB; a 12,911-file lane-recordings push overflowed it (ENOBUFS)
// in check-post-rebase-survival.js and aborted a clean push (run 50350513268), and the same default made
// push-content-survival.js fail OPEN on large file lists and blobs. A call with only small output (rev-parse, config,
// remote get-url, merge-base) is exempt, and so is a call with a `git-buffer-ok: <reason>` comment just above it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const LIB = path.join(REPO, 'scripts', 'lib');
const SMALL = /'(rev-parse|config|get-url|merge-base|symbolic-ref|rev-list|branch|cat-file)'|`git (rev-parse|config|remote get-url|merge-base)/;
const CALL = /\b(execFileSync|execSync|spawnSync|runGitOrThrow|runGit)\s*\(/g;

function helpers() {
  const sh = fs.readFileSync(path.join(LIB, 'push-with-retry.sh'), 'utf8');
  const out = new Set();
  for (const m of sh.matchAll(/node "\$SCRIPT_DIR\/((?:\.\.\/)?[\w.-]+\.js)"/g)) out.add(path.resolve(LIB, m[1]));
  return [...out].filter((f) => fs.existsSync(f));
}

/** The text of a call from its name to its matching close paren. */
function callText(src, start) {
  let depth = 0;
  for (let i = src.indexOf('(', start); i < src.length; i++) {
    if (src[i] === '(') depth++;
    else if (src[i] === ')' && --depth === 0) return src.slice(start, i + 1);
  }
  return src.slice(start, start + 400);
}

test('push-with-retry.sh helpers: git calls that can print file lists or blobs set maxBuffer', () => {
  const files = helpers();
  assert.ok(files.length >= 10, `found the helpers (${files.length})`);
  const bad = [];
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    for (const m of src.matchAll(CALL)) {
      const text = callText(src, m.index);
      const isGit = /['"`]git\b/.test(text) || /runGit/.test(m[1]) || /\bgit\w*Args\b|\bargs\b/.test(text) && /git/i.test(src.slice(Math.max(0, m.index - 600), m.index));
      if (!isGit || /process\.execPath/.test(text)) continue;
      if (/maxBuffer/.test(text) || SMALL.test(text)) continue;
      const before = src.slice(Math.max(0, m.index - 400), m.index).split('\n').slice(-4).join('\n');
      if (/git-buffer-ok: \S.{10,}/.test(before)) continue; // a written reason, on one of the 3 lines above the call
      if (!/diff|show|ls-files|ls-tree|log|name-only|args/.test(text)) continue;
      bad.push(`${path.relative(REPO, f)}:${src.slice(0, m.index).split('\n').length}: ${text.split('\n')[0].trim().slice(0, 100)}`);
    }
  }
  assert.deepEqual(bad, [], 'set maxBuffer (256 MB is the push-path norm) on these git calls');
});
