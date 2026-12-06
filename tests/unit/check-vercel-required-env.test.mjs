import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// require() the real modules, never copies (CLAUDE.md rule 15).
const { RUNTIME_ENV, requiredNames, checkEnv, scanApiRouteEnv } = require('../../scripts/lib/check-vercel-required-env.js');
const { parseEnvFile } = require('../../scripts/lib/load-env.js');
const { planUpsert, parseNames, SENSITIVE } = require('../../scripts/lib/sync-vercel-env.js');
const { pageTitle } = require('../../scripts/lib/probe-dispatch-link.js');
const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');

const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '..');

test('every process.env name a listed route reads is declared required or optional', () => {
  for (const [file, { required, optional }] of Object.entries(RUNTIME_ENV)) {
    const src = fs.readFileSync(path.join(root, file), 'utf8');
    const read = [...src.matchAll(/process\.env\.([A-Z0-9_]+)/g)].map(m => m[1]);
    assert.ok(read.length > 0, `${file} reads no env; drop it from RUNTIME_ENV`);
    for (const name of read) {
      assert.ok(required.includes(name) || optional.includes(name),
        `${file} reads process.env.${name} but RUNTIME_ENV does not list it`);
    }
  }
});

const CRITIC_ENV = 'NEXT_PUBLIC_SUPABASE_URL="u"\nNEXT_PUBLIC_SUPABASE_ANON_KEY="a"\nSUPABASE_SERVICE_ROLE_KEY="s"\nOWNER_EMAIL="o@x.com"\nRESEND_API_KEY="r"\n';

test('autonomous-action needs both the HMAC secret and the Linear key (BRO-5170)', () => {
  assert.deepEqual(requiredNames(), ['APPROVAL_HMAC_SECRET', 'GH_DISPATCH_TOKEN', 'GMAIL_CLIENT_ID', 'LINEAR_API_KEY', 'NEXT_PUBLIC_SUPABASE_ANON_KEY', 'NEXT_PUBLIC_SUPABASE_URL', 'OWNER_EMAIL', 'RESEND_API_KEY', 'SUPABASE_SERVICE_ROLE_KEY']);
  assert.deepEqual(RUNTIME_ENV['src/app/api/autonomous-action/route.ts'].required, ['APPROVAL_HMAC_SECRET', 'LINEAR_API_KEY']);
});

test('the BRO-5170 state (no LINEAR_API_KEY line) is reported missing', () => {
  const env = parseEnvFile(CRITIC_ENV + 'APPROVAL_HMAC_SECRET="abc"\nGH_DISPATCH_TOKEN="g"\nGMAIL_CLIENT_ID="c"\nNEXT_PUBLIC_FEATURES="x"\n');
  assert.deepEqual(checkEnv(env, requiredNames()), { missing: ['LINEAR_API_KEY'], empty: [] });
});

test('a sensitive var pulled with an empty value counts as present', () => {
  const env = parseEnvFile(CRITIC_ENV + 'APPROVAL_HMAC_SECRET=""\nGH_DISPATCH_TOKEN="g"\nGMAIL_CLIENT_ID="c"\nLINEAR_API_KEY="lin_api_x"\n');
  assert.deepEqual(checkEnv(env, requiredNames()), { missing: [], empty: ['APPROVAL_HMAC_SECRET'] });
});

test('sync patches an existing production entry and keeps its id', () => {
  const existing = [
    { id: 'e1', key: 'LINEAR_API_KEY', target: ['preview'] },
    { id: 'e2', key: 'LINEAR_API_KEY', target: ['production', 'preview'] },
  ];
  assert.deepEqual(planUpsert(existing, 'LINEAR_API_KEY', 'v'), { action: 'patch', id: 'e2', body: { value: 'v' } });
});

test('sync creates a production entry when only a preview one exists', () => {
  const plan = planUpsert([{ id: 'e1', key: 'LINEAR_API_KEY', target: ['preview'] }], 'LINEAR_API_KEY', 'v');
  assert.equal(plan.action, 'create');
  assert.deepEqual(plan.body.target, ['production']);
});

test('sync only accepts allowlisted names', () => {
  assert.deepEqual(parseNames([]), ['LINEAR_API_KEY']);
  assert.deepEqual(parseNames(['--names=LINEAR_API_KEY']), ['LINEAR_API_KEY']);
  assert.throws(() => parseNames(['--names=VERCEL_TOKEN']), /allowlist/);
  assert.throws(() => parseNames(['--names=PATH']), /allowlist/);
});

test('critic claims env syncs (BRO-6895): service role key is sensitive, OWNER_EMAIL is not', () => {
  assert.deepEqual(parseNames(['--names=OWNER_EMAIL,SUPABASE_SERVICE_ROLE_KEY']), ['OWNER_EMAIL', 'SUPABASE_SERVICE_ROLE_KEY']);
  assert.equal(planUpsert([], 'SUPABASE_SERVICE_ROLE_KEY', 'v').body.type, 'sensitive');
  assert.equal(planUpsert([], 'OWNER_EMAIL', 'v').body.type, 'encrypted');
  assert.equal(planUpsert([], 'LINEAR_API_KEY', 'v').body.type, 'encrypted');
  assert.ok(!SENSITIVE.has('VERCEL_TOKEN'));
  assert.throws(() => parseNames(['--names=RESEND_API_KEY']), /allowlist/);
});

test('probe reads the route page title', () => {
  assert.equal(pageTitle('<html><title>Configuration Error - Broadway Scorecard</title>'), 'Configuration Error');
  assert.equal(pageTitle('<title>Already Being Fixed - Broadway Scorecard</title>'), 'Already Being Fixed');
});

test('the API-route scan finds the autonomous-action names', () => {
  const found = scanApiRouteEnv(root);
  assert.ok(found.LINEAR_API_KEY?.has('src/app/api/autonomous-action/route.ts'));
  assert.ok(found.APPROVAL_HMAC_SECRET);
});

// BRO-8056: run the real mint step's shell script with fake gh/node/openssl on PATH.
function runMintStep(t, { names, have, listed = '', listFails = false }) {
  const { execFileSync } = require('node:child_process');
  const yaml = require('js-yaml');
  const wf = yaml.load(fs.readFileSync(path.join(root, '.github/workflows/sync-vercel-env.yml'), 'utf8'));
  const step = wf.jobs.sync.steps.find(s => s.id === 'mint');
  const dir = makeTmpDir(t, 'mint-');
  const bin = path.join(dir, 'bin'); fs.mkdirSync(bin);
  const log = path.join(dir, 'calls.log');
  const fake = (name, body) => { fs.writeFileSync(path.join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 }); };
  fake('gh', `if [ "$2" = list ]; then ${listFails ? 'echo "HTTP 401: Bad credentials" >&2; exit 1' : `printf '%s' "${listed}"; exit 0`}; fi\necho "gh $* stdin=$(cat)" >> "${log}"`);
  fake('node', `echo "node $* value=$SHOW_REFRESH_REVALIDATE_SECRET" >> "${log}"`);
  fake('openssl', 'echo 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef');
  const out = path.join(dir, 'out'); const env = path.join(dir, 'env');
  fs.writeFileSync(out, ''); fs.writeFileSync(env, '');
  let code = 0; let stdout = '';
  try {
    stdout = execFileSync('bash', ['-e', '-c', step.run], {
      env: { PATH: `${bin}:${process.env.PATH}`, NAMES: names, HAVE: have, GITHUB_REPOSITORY: 'o/r', RUNNER_TEMP: dir, GITHUB_OUTPUT: out, GITHUB_ENV: env },
      encoding: 'utf8',
    });
  } catch (e) { code = e.status; stdout = String(e.stdout); }
  const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
  return { code, stdout, calls, output: fs.readFileSync(out, 'utf8'), envFile: fs.readFileSync(env, 'utf8') };
}

test('BRO-8056: the show-refresh revalidate secret syncs as sensitive', () => {
  assert.deepEqual(parseNames(['--names=SHOW_REFRESH_REVALIDATE_SECRET']), ['SHOW_REFRESH_REVALIDATE_SECRET']);
  assert.equal(planUpsert([], 'SHOW_REFRESH_REVALIDATE_SECRET', 'v').body.type, 'sensitive');
});

test('BRO-8056: mint step saves then syncs the same value and never leaks it to outputs', (t) => {
  const v = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const r = runMintStep(t, { names: 'LINEAR_API_KEY, SHOW_REFRESH_REVALIDATE_SECRET', have: 'false' });
  assert.equal(r.code, 0, r.stdout);
  const lines = r.calls.trim().split('\n');
  assert.match(lines[0], new RegExp(`^gh secret set SHOW_REFRESH_REVALIDATE_SECRET --repo o/r stdin=${v}$`));
  assert.match(lines[1], new RegExp(`^node scripts/lib/sync-vercel-env.js --names=SHOW_REFRESH_REVALIDATE_SECRET value=${v}$`));
  assert.equal(r.output.trim(), 'synced=true');
  assert.ok(!r.output.includes(v) && !r.envFile.includes(v));
  assert.ok(!r.stdout.includes(v.slice(0, 16)) || r.stdout.includes(`::add-mask::${v}`), 'value printed unmasked');
});

test('BRO-8056: a failing secret list stops the mint and surfaces gh\'s error', (t) => {
  const r = runMintStep(t, { names: 'SHOW_REFRESH_REVALIDATE_SECRET', have: 'false', listFails: true });
  assert.equal(r.code, 1);
  assert.equal(r.calls, '');
  assert.match(r.stdout, /::error::cannot list repo secrets with REVIEW_TEXTS_TOKEN: HTTP 401: Bad credentials/);
});

test('BRO-8056: mint step does nothing when not asked or already set, and refuses a value saved after job start', (t) => {
  assert.equal(runMintStep(t, { names: 'LINEAR_API_KEY', have: 'false' }).calls, '');
  assert.equal(runMintStep(t, { names: 'SHOW_REFRESH_REVALIDATE_SECRET', have: 'true' }).calls, '');
  const late = runMintStep(t, { names: 'SHOW_REFRESH_REVALIDATE_SECRET', have: 'false', listed: 'SHOW_REFRESH_REVALIDATE_SECRET\t2026-12-06\n' });
  assert.equal(late.code, 1);
  assert.equal(late.calls, '');
});
