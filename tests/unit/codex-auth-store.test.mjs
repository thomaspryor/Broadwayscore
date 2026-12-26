// BRO-4799 acceptance: the Codex login storage mechanism (scripts/codex/auth-store.js)
// round-trips through the storage card comment. Linear is stubbed; the real
// auth-store run() and the real codex-runner crypto/parse helpers are exercised.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');
const linearPath = require.resolve('../../scripts/lib/linear-client.js');

const OLD = JSON.stringify({ auth_mode: 'chatgpt', last_refresh: '2026-10-05T00:00:00Z', tokens: { id_token: 'old' } });
const NEW = JSON.stringify({ auth_mode: 'chatgpt', last_refresh: '2026-10-06T00:00:00Z', tokens: { id_token: 'new' } });

function setup() {
  const home = makeTmpDir(after, 'codex-auth-');
  process.env.CODEX_HOME = home;
  process.env.CODEX_AUTH_KEY = 'test-key-not-real';
  const comments = [];
  require.cache[linearPath] = {
    id: linearPath, filename: linearPath, loaded: true,
    exports: {
      graphql: async (q, vars) => {
        if (q.includes('commentUpdate')) {
          const c = comments.find((x) => x.id === vars.id);
          c.body = vars.body;
          return { commentUpdate: { success: true } };
        }
        return { issue: { id: 'issue-1', comments: { nodes: comments } } };
      },
      createComment: async (_issueId, body) => { comments.push({ id: `c${comments.length}`, body }); },
    },
  };
  delete require.cache[require.resolve('../../scripts/codex/auth-store.js')];
  const store = require('../../scripts/codex/auth-store.js');
  const quiet = async (cmd) => { const log = console.log; console.log = () => {}; try { return await store.run(cmd); } finally { console.log = log; } };
  return { home, comments, store, quiet };
}

test('save stores an encrypted comment, restore rebuilds the login on a fresh machine', async () => {
  const a = setup();
  fs.writeFileSync(path.join(a.home, 'auth.json'), NEW);
  assert.equal(await a.quiet('save'), 0);
  assert.equal(a.comments.length, 1);
  assert.ok(!a.comments[0].body.includes('"new"'), 'token material must not appear in the comment');

  const b = setup();
  b.comments.push(...a.comments);
  assert.equal(await b.quiet('restore'), 0);
  assert.equal(fs.readFileSync(path.join(b.home, 'auth.json'), 'utf8'), NEW);
});

test('the copy with the newer last_refresh wins in both directions', async () => {
  const a = setup();
  fs.writeFileSync(path.join(a.home, 'auth.json'), NEW);
  await a.quiet('save');
  const stored = a.comments[0].body;

  fs.writeFileSync(path.join(a.home, 'auth.json'), OLD);
  assert.equal(await a.quiet('restore'), 0);
  assert.equal(fs.readFileSync(path.join(a.home, 'auth.json'), 'utf8'), NEW, 'stored newer: local overwritten');

  const c = setup();
  c.comments.push({ id: 'c0', body: stored });
  fs.writeFileSync(path.join(c.home, 'auth.json'), JSON.stringify({ last_refresh: '2026-11-01T00:00:00Z', tokens: { id_token: 'newest' } }));
  assert.equal(await c.quiet('save'), 0);
  assert.notEqual(c.comments[0].body, stored, 'local newer: stored comment updated in place');
  assert.equal(c.comments.length, 1);
});

test('nothing stored and nothing local exits 2; wrong key refuses to restore', async () => {
  const a = setup();
  assert.equal(await a.quiet('sync'), 2);

  const b = setup();
  fs.writeFileSync(path.join(b.home, 'auth.json'), NEW);
  await b.quiet('save');
  const c = setup();
  c.comments.push(...b.comments);
  process.env.CODEX_AUTH_KEY = 'a-different-key';
  assert.equal(await c.quiet('restore'), 2);
  assert.ok(!fs.existsSync(path.join(c.home, 'auth.json')), 'failed decrypt must not write a local file');
});
