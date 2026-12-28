#!/usr/bin/env node
/**
 * write-follow-events.js (BRO-9678)
 *
 * Records newly seen memberships of followable things (NYT Critic's Pick, Critical
 * Gold, new Broadway shows, a New York theater, a performer, a critic's new review) as follow_events rows, which the iOS app's
 * "followed" alert reads. The pure decision is planFollowEvents in
 * scripts/lib/follow-membership.js; the table's unique key (key, show_id) is the
 * diff, so there is no baseline file to go stale (the show_events pattern,
 * scripts/write-show-events.js).
 *
 * Source: follow-membership.json, built at prebuild (generate-follow-membership.js)
 * and served by the live site, because its inputs (cast, theaters) need the
 * private data a plain CI checkout does not have. Prints counts only.
 *
 * Usage:
 *   node scripts/write-follow-events.js [--dry-run] [--file=path | --url=URL]
 * Env: NEXT_PUBLIC_SUPABASE_URL (or SUPABASE_URL), SUPABASE_SERVICE_ROLE_KEY
 */

require('./lib/cli-help').exitOnHelp(module);
const fs = require('fs');
const { planFollowEvents, validateMembership, SCHEMA_VERSION, BASELINE_SHOW, isMarkerShow } = require('./lib/follow-membership');
const { planCriticEvents } = require('./lib/follow-critics');
const { loadOldShowIds, mergeOldIds } = require('./lib/show-renames');

const PAGE = 1000;
const INSERT_BATCH = 1000;
const FETCH_TIMEOUT_MS = 60_000;
const DEFAULT_URL = 'https://broadwayscorecard.com/data/follow-membership.json';
/** The site rebuilds many times a day; a file this old means the pipeline is stuck. */
const MAX_AGE_MS = 2 * 24 * 60 * 60 * 1000;
/**
 * A missing follow_events table is "setup not finished" (a warning) only until this
 * date; after it, a missing table is a real failure so a dropped table cannot go quiet.
 */
const SETUP_DEADLINE = Date.parse('2027-01-31T00:00:00Z');

/** Setup not finished yet (site file not deployed, or table not created): warn, don't page. */
class NotReady extends Error {}

function arg(name) {
  const hit = process.argv.slice(2).find(a => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return null;
  return hit.includes('=') ? hit.slice(hit.indexOf('=') + 1) : true;
}

/** @param {boolean} baselineDone  once the first run finished, a missing site file is a real failure */
async function loadMembership(baselineDone) {
  const file = arg('file');
  let m;
  if (file) {
    m = JSON.parse(fs.readFileSync(file, 'utf8'));
  } else {
    const res = await fetch(arg('url') || DEFAULT_URL, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (res.status === 404 && !baselineDone) throw new NotReady('follow-membership.json is not on the live site yet (first deploy pending)');
    if (!res.ok) throw new Error(`follow-membership.json fetch failed: HTTP ${res.status}`);
    m = await res.json();
  }
  if (m?.v !== SCHEMA_VERSION) throw new Error(`follow-membership.json has version ${m?.v}, expected ${SCHEMA_VERSION}`);
  const ts = Date.parse(m._ts || '');
  if (Number.isNaN(ts) || Date.now() - ts > MAX_AGE_MS) {
    throw new Error(`follow-membership.json is stale or undated (_ts=${m._ts || 'missing'}); not recording events`);
  }
  return m;
}

function rest(base, key) {
  const headers = { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
  return {
    /** Every recorded pair, as `key|show_id`. */
    async existing() {
      const pairs = new Set();
      for (let offset = 0; ; offset += PAGE) {
        // limit/offset (not a Range header): an ignored header would return page one forever.
        const res = await fetch(`${base}/rest/v1/follow_events?select=key,show_id&order=id&limit=${PAGE}&offset=${offset}`, {
          headers,
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        if (res.status === 404) {
          const msg = 'follow_events table does not exist (migration 20261220_follows.sql not applied)';
          if (Date.now() < SETUP_DEADLINE) throw new NotReady(msg);
          throw new Error(msg);
        }
        if (!res.ok) throw new Error(`reading follow_events failed: HTTP ${res.status}`);
        const page = await res.json();
        for (const r of page) pairs.add(`${r.key}|${r.show_id}`);
        if (page.length < PAGE) return pairs;
      }
    },
    async insert(rows) {
      // on_conflict + ignore-duplicates: a rerun, or a second run racing this one, is harmless.
      for (let i = 0; i < rows.length; i += INSERT_BATCH) {
        const res = await fetch(`${base}/rest/v1/follow_events?on_conflict=key,show_id`, {
          method: 'POST',
          headers: { ...headers, Prefer: 'resolution=ignore-duplicates,return=minimal' },
          body: JSON.stringify(rows.slice(i, i + INSERT_BATCH)),
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        if (!res.ok) throw new Error(`writing follow_events failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
      }
    },
  };
}

async function main() {
  const dryRun = !!arg('dry-run');
  const base = (process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL || '').replace(/\/$/, '');
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!base || !key) throw new Error('NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY not set');

  const db = rest(base, key);
  const existing = await db.existing();
  const baselineDone = existing.has(`site|${BASELINE_SHOW}`);
  const membership = await loadMembership(baselineDone);
  const existingSiteShows = [...existing].filter(p => p.startsWith('site|') && !isMarkerShow(p.slice('site|'.length))).length;
  const invalid = validateMembership(membership, { existingSiteShows });
  if (invalid) throw new Error(`follow-membership.json looks incomplete: ${invalid}; not recording events`);
  const oldIds = mergeOldIds(loadOldShowIds(), membership.oldIds);
  const plan = planFollowEvents({ existingPairs: existing, membership, oldIds });
  // Critics are planned apart, so a brake on one never silences the other.
  const critic = planCriticEvents({ existingPairs: existing, reviews: membership.reviews, oldIds });
  // PostgREST needs the same columns on every row of a batch.
  plan.rows = [...plan.rows.map(r => ({ ...r, score: null })), ...critic.rows];
  plan.alerting += critic.alerting;
  plan.warnings.push(...critic.warnings);

  // Followable rows first, then the site rows, then the baseline marker: a run that dies
  // midway never marks a show "seen" before its followable rows are written, and a first
  // run is not finished until its marker is.
  const isSite = r => r.key === 'site';
  const isMarker = r => isSite(r) && isMarkerShow(r.show_id);
  const rows = [...plan.rows.filter(r => !isSite(r)), ...plan.rows.filter(r => isSite(r) && !isMarker(r)), ...plan.rows.filter(isMarker)];
  const kinds = ['tag:', 'theater:', 'person:', 'critic:'].map(p => `${p.slice(0, -1)} ${plan.rows.filter(r => !r.seeded && r.key.startsWith(p)).length}`);
  const line = `follow_events: ${existing.size} on file, ${rows.length} new, ${plan.alerting} alerting (${kinds.join(', ')})` +
    `${plan.firstRun ? ', first run: all seeded (no alerts)' : ''}${dryRun ? ' [dry run, nothing written]' : ''}`;
  console.log(line);
  for (const r of plan.rows.filter(x => !x.seeded).slice(0, 40)) console.log(`  news: ${r.key} -> ${r.show_id}${r.credit ? ` (${r.credit})` : ''}`);
  for (const w of plan.warnings) console.log(`::warning::${w}`);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
  if (!dryRun && rows.length > 0) await db.insert(rows);
}

main().catch(err => {
  if (err instanceof NotReady) {
    console.log(`::warning::follow events skipped: ${err.message}`);
    return;
  }
  console.error(`::error::${err.message}`);
  process.exit(1);
});
