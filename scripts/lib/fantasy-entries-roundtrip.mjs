// Fantasy League leg of scripts/test-ugc-roundtrip.mjs (BRO-5424).
//
// From April to October 2026 every draft submission failed: the draft route
// asked PostgREST for the new row back (INSERT ... RETURNING), and anon has no
// SELECT policy on fantasy_entries, so the insert was refused. Nothing checked
// the live insert path, so nobody noticed for six months. This drives the same
// insert the route makes (service key, no RETURNING), against the live project,
// under a probe season no leaderboard reads, then deletes the probe rows. It
// also checks that the public key is refused everywhere: the league tables are
// for our own server only (20261224c_fantasy_server_only.sql).
//
// A failure to save is urgent only while the draft is open (players are being
// turned away); the database guards from
// 20261016_fantasy_entries_insert_hardening.sql are never urgent.

import { readFileSync } from 'node:fs';

const season = JSON.parse(readFileSync(new URL('../../src/config/fantasy-season.json', import.meta.url), 'utf-8'));
const PROBE_SEASON = 'roundtrip-probe';

function draftIsOpen(now = new Date()) {
  const ny = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  return ny >= season.draftOpens && now <= new Date(season.draftDeadline);
}

/**
 * @param {object} ctx
 * @param {Function} ctx.rest       (method, path, token, body, prefer) => {status, ok, json, text}
 * @param {Function} ctx.check      (name, ok, detail, opts) => boolean
 * @param {string}   ctx.anonKey
 * @param {string}   ctx.serviceKey
 * @param {object}   ctx.notUrgent  the NOT_URGENT opts marker
 */
export async function runFantasyEntryChecks({ rest, check, anonKey, serviceKey, notUrgent }) {
  const stamp = Date.now();
  const email = `bfl-roundtrip-${stamp}@example.com`;
  // 6 chars like the real codes (the insert policy checks the length); the
  // 'zz' prefix keeps it clear of real invite codes in practice.
  const leagueCode = `zz${stamp.toString(36).slice(-4)}`;
  const saveUrgency = draftIsOpen() ? {} : notUrgent;
  try {
    const ins = await rest('POST', 'fantasy_entries', serviceKey, {
      email,
      picks: ['hamilton-2015'],
      total_cost: 1,
      season: PROBE_SEASON,
      created_at: '2020-01-01T00:00:00Z',
    }, 'return=minimal');
    const saved = check('fantasy: a draft saves (as /api/fantasy/draft makes it)', ins.status === 201,
      `HTTP ${ins.status} ${ins.text.slice(0, 160)}`, saveUrgency);

    if (saved) {
      const row = await rest('GET', `fantasy_entries?email=eq.${encodeURIComponent(email)}&season=eq.${PROBE_SEASON}&select=created_at`, serviceKey);
      const createdAt = Array.isArray(row.json) ? row.json[0]?.created_at : null;
      const recent = !!createdAt && Date.now() - Date.parse(createdAt) < 60 * 60 * 1000;
      check('fantasy: a client-sent created_at is replaced by the server clock (no backdated drafts)', recent,
        `stored ${createdAt ?? 'nothing'}`, notUrgent);
    }

    const bad = await rest('POST', 'fantasy_entries', serviceKey, {
      email: `bfl-roundtrip-bad-${stamp}@example.com`,
      picks: [{ x: 1 }],
      total_cost: 0,
      season: PROBE_SEASON,
    }, 'return=minimal');
    check('fantasy: a malformed pick is refused (it would crash the leaderboard)', !bad.ok, `HTTP ${bad.status}`, notUrgent);

    // The same insert /api/fantasy/leagues makes, then the lookup the league page does.
    const leagueIns = await rest('POST', 'fantasy_leagues', serviceKey, {
      code: leagueCode, name: 'Round-trip probe league', created_by: email,
    }, 'return=minimal');
    check('fantasy: a private league saves (as /api/fantasy/leagues makes it)', leagueIns.status === 201,
      `HTTP ${leagueIns.status} ${leagueIns.text.slice(0, 160)}`, saveUrgency);
    const leagueRead = await rest('GET', `fantasy_leagues?code=eq.${leagueCode}&select=code,name`, serviceKey);
    check('fantasy: the server reads a league by its invite code', Array.isArray(leagueRead.json) && leagueRead.json.length === 1,
      `HTTP ${leagueRead.status}`, saveUrgency);

    // The public key gets nothing. Migrations made only of GRANT/REVOKE have no
    // other live check. An empty list is not enough: it must be refused.
    const refused = [
      ['read entries', 'GET', `fantasy_entries?season=eq.${PROBE_SEASON}&select=email`],
      ['read the masked entries', 'GET', `fantasy_entries_public?season=eq.${PROBE_SEASON}&select=id`],
      ['list private leagues', 'GET', 'fantasy_leagues?select=code&limit=1'],
      ['look an entry up by email', 'POST', 'rpc/find_fantasy_entry_by_email', { p_email: email, p_season: PROBE_SEASON }],
      ['call the masked list', 'POST', 'rpc/fantasy_entries_masked', {}],
      ['add an entry', 'POST', 'fantasy_entries', { email: `bfl-roundtrip-anon-${stamp}@example.com`, picks: ['hamilton-2015'], total_cost: 1, season: PROBE_SEASON }, 'return=minimal'],
      ['add a league', 'POST', 'fantasy_leagues', { code: leagueCode.replace(/^zz/, 'zy'), name: 'Round-trip probe league', created_by: email }, 'return=minimal'],
    ];
    for (const [what, method, path, body, prefer] of refused) {
      const r = await rest(method, path, anonKey, body, prefer);
      // 404: PostgREST hides a function the caller may not run.
      check(`fantasy: the public key cannot ${what}`, [401, 403, 404].includes(r.status), `HTTP ${r.status}`, notUrgent);
    }
  } finally {
    // A network error in one delete must not skip the other, nor abort the
    // caller's own cleanup.
    const failed = (e) => ({ ok: false, status: 0, text: String(e?.message ?? e) });
    const del = await rest('DELETE', `fantasy_entries?season=eq.${PROBE_SEASON}`, serviceKey, null, 'return=minimal').catch(failed);
    if (!del.ok) console.warn(`fantasy probe cleanup: HTTP ${del.status} ${del.text.slice(0, 160)}`);
    // created_by too: real invite codes are random 6-char [a-z0-9], so the
    // probe code can (rarely) equal a real one; never delete a player's league.
    const delLeague = await rest('DELETE', `fantasy_leagues?code=in.(${leagueCode},${leagueCode.replace(/^zz/, 'zy')})&created_by=eq.${encodeURIComponent(email)}`, serviceKey, null, 'return=minimal').catch(failed);
    if (!delLeague.ok) console.warn(`fantasy league probe cleanup: HTTP ${delLeague.status} ${delLeague.text.slice(0, 160)}`);
  }
}
