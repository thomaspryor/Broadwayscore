// The league tables hold players' email addresses and unopened rosters, and the
// public database key is in every page. So only our own server may touch them:
// no migration after 20261224c may hand any of it back, and no site or script
// file may reach them with the public key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const migDir = join(root, 'supabase/migrations');
const CLOSED_BY = '20261224c_fantasy_server_only.sql';

function reopens(sql) {
  const bare = sql.replace(/--[^\n]*/g, '');
  return bare.split(';').filter((stmt) => /fantasy_|find_fantasy_entry/.test(stmt)
    && (/\bGRANT\b[\s\S]*\bTO\b[\s\S]*\b(anon|authenticated|public)\b\s*$/i.test(stmt.trim())
      || /\bCREATE\s+POLICY\b/i.test(stmt)));
}

test('the scanner sees the grants that used to be there', () => {
  const old = readFileSync(join(migDir, '20261019_fantasy_hide_rosters_until_draft_closes.sql'), 'utf8');
  assert.ok(reopens(old).length > 0);
  assert.deepEqual(reopens(readFileSync(join(migDir, CLOSED_BY), 'utf8')), []);
});

test('no later migration opens the league tables to the public key', () => {
  const later = readdirSync(migDir).filter((f) => f.endsWith('.sql') && f > CLOSED_BY);
  const bad = later.filter((f) => reopens(readFileSync(join(migDir, f), 'utf8')).length);
  assert.deepEqual(bad, [], 'read and write the league tables from a server route with getServiceSupabaseClient()');
});

test('a function made again keeps its grants, but a dropped one starts open: re-close it', () => {
  // Supabase grants every new function and view to the public key by default.
  const later = readdirSync(migDir).filter((f) => f.endsWith('.sql') && f > CLOSED_BY);
  const bad = later.filter((f) => {
    const sql = readFileSync(join(migDir, f), 'utf8').replace(/--[^\n]*/g, '');
    const makes = /DROP\s+(FUNCTION|VIEW|TABLE)[^;]*fantasy/i.test(sql) || /CREATE\s+(TABLE|VIEW)[^;(]*fantasy/i.test(sql);
    return makes && !/REVOKE\s+ALL[^;]*fantasy[^;]*\banon\b/i.test(sql);
  });
  assert.deepEqual(bad, [], 'add REVOKE ALL ... FROM PUBLIC, anon, authenticated');
});

test('every fantasy route uses the service key', () => {
  const dir = join(root, 'src/app/api/fantasy');
  const files = readdirSync(dir, { recursive: true }).map(String).filter((f) => f.endsWith('route.ts'));
  assert.ok(files.length >= 5);
  for (const f of files) {
    const src = readFileSync(join(dir, f), 'utf8');
    assert.doesNotMatch(src, /getServerSupabaseClient|NEXT_PUBLIC_SUPABASE_ANON_KEY/, `${f} must use getServiceSupabaseClient()`);
  }
});

test('nothing else in the site or scripts reaches the league tables with the public key', () => {
  const hits = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules') continue;
      const p = join(dir, name);
      if (statSync(p).isDirectory()) { walk(p); continue; }
      if (!/\.(ts|tsx|js|mjs)$/.test(name) || /\.test\./.test(name)) continue;
      const src = readFileSync(p, 'utf8');
      if (/['"`/](fantasy_entries|fantasy_leagues|fantasy_entries_public)\b/.test(src)
        && /ANON_KEY|getServerSupabaseClient|getSupabaseClient/.test(src)) hits.push(p.slice(root.length));
    }
  };
  walk(join(root, 'src')); walk(join(root, 'scripts'));
  assert.deepEqual(hits, []);
});
