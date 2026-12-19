'use strict';
/**
 * BRO-9587: Supabase edge functions read their own copies of secrets. A
 * secret a function reads but no workflow pushes to Supabase goes stale when
 * GitHub's copy is renewed (MEZZANINE_SESSION_TOKEN, Oct-Dec 2026: every
 * "search the wider catalog" failed). These helpers back the class guard in
 * tests/unit/edge-function-secrets-synced.test.mjs.
 */
const fs = require('fs');
const path = require('path');

/** Supabase injects these into every function itself. */
const PLATFORM_SECRETS = new Set(['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY', 'SUPABASE_DB_URL']);

/** Names a function reads: Deno.env.get('X') and injected env('X') lookups. */
function secretsReadBy(source) {
  const names = new Set();
  const re = /(?:Deno\.env\.get|\benv)\(\s*['"]([A-Z][A-Z0-9_]+)['"]\s*\)/g;
  let m;
  while ((m = re.exec(source))) if (!PLATFORM_SECRETS.has(m[1])) names.add(m[1]);
  return names;
}

function listSources(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listSources(p));
    else if (/\.(ts|mjs|js)$/.test(e.name) && !/\.test\./.test(e.name)) out.push(p);
  }
  return out;
}

function secretsReadByFunctions(functionsDir) {
  const names = new Set();
  for (const f of listSources(functionsDir)) for (const n of secretsReadBy(fs.readFileSync(f, 'utf8'))) names.add(n);
  return names;
}

/** YAML with comment lines removed, so a mention in a comment never counts. */
function stripComments(yaml) {
  return yaml.split('\n').filter((l) => !/^\s*#/.test(l)).map((l) => l.replace(/\s+#\s.*$/, '')).join('\n');
}

/**
 * Names the deploy workflow pushes to Supabase. Only three shapes count, so a
 * name merely mentioned near the API call is never taken as sent:
 *  - CLI: `secrets set "X=..."`
 *  - Management API JSON body: `name: "X"`
 *  - Management API body built from a list: `const names = [...]` in a step
 *    whose body is `names.map((name) => ({ name, value: ... }))`.
 */
function secretsPushedBy(workflowYaml) {
  const body = stripComments(workflowYaml);
  const names = new Set();
  for (const m of body.matchAll(/secrets set\s+["']?([A-Z][A-Z0-9_]+)=/g)) names.add(m[1]);
  for (const step of body.split(/\n\s*- name:/)) {
    if (!/api\.supabase\.com\/v1\/projects\/[^\n]*\/secrets/.test(step)) continue;
    for (const m of step.matchAll(/\bname:\s*"([A-Z][A-Z0-9_]+)"/g)) names.add(m[1]);
    const list = step.match(/const names = \[([^\]]*)\]/);
    if (list && /body:\s*JSON\.stringify\(names\.map\(\(name\) => \(\{ name, value:/.test(step)) {
      for (const m of list[1].matchAll(/"([A-Z][A-Z0-9_]+)"/g)) names.add(m[1]);
    }
  }
  return names;
}

/** Names a workflow saves with `gh secret set X`. */
function githubSecretsSetBy(workflowYaml) {
  const names = new Set();
  for (const m of stripComments(workflowYaml).matchAll(/gh secret set\s+([A-Z][A-Z0-9_]+)/g)) names.add(m[1]);
  return names;
}

/** True when a workflow hands a renewed secret on to Supabase. */
function syncsToSupabase(workflowYaml) {
  const body = stripComments(workflowYaml);
  // A real dispatch of the deploy workflow in a step that is not switched off.
  return body.split(/\n\s*- name:/).some((step) => /gh workflow run supabase-functions\.yml/.test(step) && !/\bif:\s*(false|\$\{\{\s*false\s*\}\})/.test(step));
}

module.exports = { PLATFORM_SECRETS, secretsReadBy, secretsReadByFunctions, secretsPushedBy, githubSecretsSetBy, syncsToSupabase, stripComments };
