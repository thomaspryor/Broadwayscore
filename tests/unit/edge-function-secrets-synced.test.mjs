// BRO-9587 class guard: every secret an edge function reads is pushed to
// Supabase by supabase-functions.yml, and every workflow that renews one in
// GitHub hands it on to Supabase.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const lib = require('../../scripts/lib/edge-function-secrets.js');
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const deploy = fs.readFileSync(path.join(root, '.github/workflows/supabase-functions.yml'), 'utf8');
const read = lib.secretsReadByFunctions(path.join(root, 'supabase/functions'));

test('reads both lookup forms and skips platform secrets', () => {
  const names = lib.secretsReadBy("Deno.env.get('A_KEY'); env('B_KEY'); Deno.env.get('SUPABASE_URL')");
  assert.deepEqual([...names].sort(), ['A_KEY', 'B_KEY']);
});

test('a name in a comment is not a push', () => {
  assert.equal(lib.secretsPushedBy('      # pushes "FOO_KEY" to api.supabase.com/v1/projects/x/secrets\n').has('FOO_KEY'), false);
});

test('a name listed for a check but not sent is not a push', () => {
  const step = '      - name: x\n        run: |\n          const names = ["A_KEY", "B_KEY"];\n          fetch("https://api.supabase.com/v1/projects/r/secrets", { body: JSON.stringify([{ name: "A_KEY", value: 1 }]) })\n';
  const pushed = lib.secretsPushedBy(step);
  assert.equal(pushed.has('A_KEY'), true);
  assert.equal(pushed.has('B_KEY'), false);
});

test('a switched-off or echo-only dispatch does not count as a sync', () => {
  assert.equal(lib.syncsToSupabase('      - name: x\n        if: false\n        run: gh workflow run supabase-functions.yml\n'), false);
  assert.equal(lib.syncsToSupabase('      - name: x\n        run: echo "run supabase-functions.yml by hand"\n'), false);
  assert.equal(lib.syncsToSupabase('      - name: x\n        run: gh workflow run supabase-functions.yml --ref main\n'), true);
});

test('the live functions read the secrets we know about', () => {
  for (const n of ['MEZZANINE_APP_ID', 'MEZZANINE_SESSION_TOKEN', 'ANTHROPIC_API_KEY', 'APPLE_PRIVATE_KEY']) assert.ok(read.has(n), n);
});

test('every secret an edge function reads is pushed by supabase-functions.yml', () => {
  const pushed = lib.secretsPushedBy(deploy);
  const missing = [...read].filter((n) => !pushed.has(n));
  assert.deepEqual(missing, [], `edge functions read ${missing.join(', ')} but supabase-functions.yml never pushes it to Supabase, so it goes stale when GitHub's copy changes`);
});

test('a workflow renewing an edge-function secret in GitHub also syncs Supabase', () => {
  const dir = path.join(root, '.github/workflows');
  const bad = [];
  for (const f of fs.readdirSync(dir).filter((x) => /\.ya?ml$/.test(x) && x !== 'supabase-functions.yml')) {
    const yaml = fs.readFileSync(path.join(dir, f), 'utf8');
    const renewed = [...lib.githubSecretsSetBy(yaml)].filter((n) => read.has(n));
    if (renewed.length && !lib.syncsToSupabase(yaml)) bad.push(`${f} (${renewed.join(', ')})`);
  }
  assert.deepEqual(bad, [], `these renew an edge-function secret in GitHub only: ${bad.join('; ')}`);
});
