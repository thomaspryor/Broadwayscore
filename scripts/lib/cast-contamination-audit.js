#!/usr/bin/env node
/**
 * Audit data/cast/*.json for contamination signals — cast files where the
 * web-search backfill grabbed the wrong show's cast or corrupted the role
 * field with TV-show / opera-production titles.
 *
 * Background: scripts/backfill-cast-web.js does SERP → LLM extraction. When
 * the SERP returns a generic page (BWW article about an unrelated production,
 * a similarly-named musical, an actor's biography), the LLM dutifully extracts
 * whatever cast is on that page. Result: data/cast/{show-id}.json ends up
 * with names + roles from a different production. These rows lack
 * ibdbPersonId (we can't IBDB-match opera singers or wrong-show cast), so
 * they're currently hidden by build-cast-manifest.js — but they're stored,
 * and any future change to surface orphans would ship the bad data.
 *
 * Usage:
 *   node scripts/audit-cast-contamination.js          # human-readable report
 *   node scripts/audit-cast-contamination.js --json   # machine-readable
 *
 * Signals (file is flagged if it has orphans AND at least one signal):
 *   OPERA_ROLES:N        — N roles match opera-title list
 *   TV_ROLES:N           — N roles match TV-show / film / "known for" patterns
 *   NAME_SWAP:N          — N names look LASTNAME-FIRSTNAME
 *   ROLE_IS_COLUMN_HEADER:N — N roles are bare "Original"/"Replacement"/etc.
 *   SRC_URL_NO_TITLE     — sourceUrl doesn't contain any token from the show ID
 *   SHOW_NOT_IN_DB       — showId not present in shows.json (orphaned file)
 *
 * See feedback_orphan_cast_invisible_by_design.md and Notion card
 * 369637c5-416f-8103-ba73-f958627f3a5e.
 */

const fs = require('fs');
const { foldDiacritics } = require('./title-match');
const path = require('path');
const {
  OPERA_TITLES,
  TV_PATTERNS,
  COLUMN_HEADER_RE,
  KNOWN_SWAP_SURNAMES,
  isOperaSourceUrl,
  detectVenueMismatch,
} = require('./cast-extraction-guards');
const {
  shouldBlockCastContaminationGate,
  countSwappedNames,
  countPeople,
  GATE_SIGNALS,
  columnHeaderRows,
} = require('./cast-contamination-gate');

const ROOT = path.join(__dirname, '../..');
const CAST_DIR = path.join(ROOT, 'data', 'cast');
const SHOWS_FILE = path.join(ROOT, 'data', 'shows.json');

function loadShowIds(showsFile = SHOWS_FILE) {
  try {
    return new Set(JSON.parse(fs.readFileSync(showsFile, 'utf-8')).shows.map(s => s.id));
  } catch {
    return null;
  }
}

function loadShowVenues(showsFile = SHOWS_FILE) {
  try {
    return new Map(JSON.parse(fs.readFileSync(showsFile, 'utf-8')).shows.map(s => [s.id, s.venue]));
  } catch {
    return new Map();
  }
}

/** Ids shows.json types as an opera: the id alone misses "El ultimo sueno de Frida y Diego" at the Met (BRO-10201). */
function loadOperaIds(showsFile = SHOWS_FILE) {
  try {
    return new Set(JSON.parse(fs.readFileSync(showsFile, 'utf-8')).shows.filter(s => s.type === 'opera' || s.genre === 'opera').map(s => s.id));
  } catch {
    return new Set();
  }
}

function titleTokensFromShowId(showId) {
  return showId
    .replace(/-(off-)?(broadway|west-end)-(20\d{2})$/, '')
    .replace(/-globe-west-end-(20\d{2})$/, '')
    .split('-')
    .filter(t => t.length >= 4);
}

// True when the URL spells the show's slug with its separators removed
// ("kramerfauci" in ".../Kramer/Fauci-335948/cast"). Slug must be >=6 chars so
// short ids cannot match by accident.
function urlCarriesShowSlug(lowerUrl, showId) {
  const slug = foldDiacritics(showId)
    .replace(/-(off-)?(broadway|west-end|off-west-end)-(20\d{2})$/, '')
    .replace(/-globe$/, '')
    .replace(/[^a-z0-9]/g, '');
  if (slug.length < 6) return false;
  return foldDiacritics(lowerUrl).replace(/[^a-z0-9]/g, '').includes(slug);
}

function audit({ castDir = CAST_DIR, showsFile = SHOWS_FILE } = {}) {
  const showIds = loadShowIds(showsFile);
  const showVenues = loadShowVenues(showsFile);
  const operaIds = loadOperaIds(showsFile);
  const files = fs.readdirSync(castDir).filter(f => f.endsWith('.json'));
  const issues = [];

  for (const f of files) {
    let d;
    try { d = JSON.parse(fs.readFileSync(path.join(castDir, f), 'utf-8')); }
    catch { continue; }
    const showId = d.showId || f.replace(/\.json$/, '');
    const all = [
      ...(d.openingNightCast || []),
      ...(d.currentCast || []),
      ...(d.replacements || []),
    ];
    const orphans = all.filter(m => m && !m.ibdbPersonId);
    if (orphans.length === 0) continue;

    const flags = [];

    const operaHits = orphans.filter(m => m.role && OPERA_TITLES.some(o => m.role.toLowerCase().includes(o)));
    if (countPeople(operaHits) >= 2) flags.push(`OPERA_ROLES:${countPeople(operaHits)}`);

    const tvHits = orphans.filter(m => m.role && TV_PATTERNS.some(t => m.role.toLowerCase().includes(t)));
    if (countPeople(tvHits) >= 2) flags.push(`TV_ROLES:${countPeople(tvHits)}`);

    const swapped = countSwappedNames(orphans, KNOWN_SWAP_SURNAMES);
    if (swapped >= 2) flags.push(`NAME_SWAP:${swapped}`);

    const colHits = columnHeaderRows(orphans, COLUMN_HEADER_RE, all);
    if (colHits.length >= 1) flags.push(`ROLE_IS_COLUMN_HEADER:${colHits.length}`);

    if (d.sourceUrl) {
      const tokens = titleTokensFromShowId(showId);
      const url = d.sourceUrl.toLowerCase();
      // BRO-5277: compare run-together too. BWW paths spell "Kramer/Fauci-335948"
      // and "Ai-Yah-Goy-Vey!-335828" for ids kramerfauci / ai-yah-goy-vey, where
      // no hyphen-split token is both >=4 chars and present. `sourceVerified` is
      // a human stamp for a source that cannot carry the title at all (a social
      // post): the cast was read against independent press and recorded.
      const hasTitle = tokens.some(t => url.includes(t)) || urlCarriesShowSlug(url, showId);
      if (!hasTitle && !(d.sourceVerified && d.sourceVerified.by)) flags.push('SRC_URL_NO_TITLE');

      // Opera-publication source for a non-opera show. Showing this as a
      // distinct signal lets future contamination be triaged faster.
      const showIsOpera = operaIds.has(showId) || /\bopera\b|the met\b/.test(showId.toLowerCase());
      if (!showIsOpera && isOperaSourceUrl(d.sourceUrl)) flags.push('SRC_URL_OPERA_DOMAIN');

      // Another venue's own site (e.g. rsc.org.uk for a Globe show). Soft
      // signal: rides the digest, not the per-push gate (CLAUDE.md §19).
      if (detectVenueMismatch(d.sourceUrl, showVenues.get(showId))) flags.push('SRC_URL_OTHER_VENUE');
    }

    if (showIds && !showIds.has(showId)) flags.push('SHOW_NOT_IN_DB');

    if (flags.length > 0) {
      // fail = carries a wrong-show contamination signal (the per-push gate
      // class); warn = soft heuristic only (SRC_URL_NO_TITLE / SHOW_NOT_IN_DB).
      const severity = flags.some(f => GATE_SIGNALS.has(f.split(':')[0])) ? 'fail' : 'warn';
      issues.push({
        showId,
        orphans: orphans.length,
        source: d.source || null,
        sourceUrl: d.sourceUrl || null,
        severity,
        flags,
      });
    }
  }

  return issues.sort((a, b) => b.orphans - a.orphans);
}

function main() {
  const issues = audit();
  const json = process.argv.includes('--json');
  // --gate: per-push trunk catastrophe floor (test.yml). Blocks only on the
  // wrong-show contamination class (severity:'fail'); soft heuristics ride the
  // digest. The block/pass decision is the pure scripts/lib/cast-contamination-
  // gate.js (CLAUDE.md §15). The FULL report (fails + warns) runs daily and
  // non-blocking in check-corpus-drift.yml.
  const gate = process.argv.includes('--gate');

  if (json) {
    process.stdout.write(JSON.stringify(issues, null, 2) + '\n');
    return;
  }

  const fails = issues.filter(i => i.severity === 'fail').length;
  const warns = issues.filter(i => i.severity === 'warn').length;
  console.log(`[audit-cast-contamination] flagged ${issues.length} cast files (${fails} fail, ${warns} warn)\n`);
  for (const i of issues) {
    console.log(`  [${i.severity}] ${i.showId} (${i.orphans} orphans, source=${i.source || '?'})`);
    console.log(`     flags: ${i.flags.join(', ')}`);
    if (i.sourceUrl) console.log(`     src:   ${i.sourceUrl}`);
  }

  if (gate) {
    // Fail LOUD if the source-of-truth is absent: loadShowIds() swallows a
    // missing data/shows.json to null, which would suppress SHOW_NOT_IN_DB and
    // let the gate pass green on a broken checkout (non-review-gate philosophy).
    if (loadShowIds() === null) {
      console.error('\n❌ GATE: data/shows.json missing or unparseable — cannot run the cast contamination gate (would falsely pass).');
      process.exit(1);
    }
    if (shouldBlockCastContaminationGate({ gateHits: fails })) {
      console.error(`\n❌ GATE: ${fails} cast file(s) with wrong-show contamination (opera/TV roles, name swaps, column-header roles).`);
      console.error('These must be deleted or re-sourced, then re-run the backfill. See feedback_orphan_cast_invisible_by_design.md.');
      process.exitCode = 1;
    } else {
      console.log(`\n✓ GATE: no wrong-show cast contamination; soft heuristics surfaced in digest.`);
    }
    return;
  }

  // Default (drift monitor): any flagged file is reported as drift.
  if (issues.length > 0) process.exitCode = 1;
}

module.exports = { audit, urlCarriesShowSlug, main };
