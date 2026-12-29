#!/usr/bin/env node
/**
 * Creative Team Audit Script
 *
 * Re-scrapes IBDB for each show and compares ALL creative team roles
 * against shows.json. Reports discrepancies for manual review.
 *
 * This catches wrong directors, choreographers, designers, composers,
 * lyricists — not just directors (which are the only roles mentioned in reviews).
 *
 * Usage:
 *   node scripts/audit-creative-team.js [options]
 *
 * Options:
 *   --show=SLUG       Only audit a specific show
 *   --status=STATUS   Filter by show status (open, previews, closed)
 *   --limit=N         Process at most N shows
 *   --offset=N        Skip first N shows
 *   --checkpoint      Enable checkpointing (save every 25 shows)
 *   --dry-run         Don't save audit results
 *   --unsourced       Only Broadway shows with an ibdbUrl whose creativeTeam has
 *                     members lacking _source provenance (the IBDB half of the
 *                     retro audit; the SERP half is audit-creative-team-serp.js).
 *                     BRO-9119: Just in Time kept an LLM-invented team because
 *                     neither audit covered it. Active shows only, unless
 *                     --closed-within-days=N or --show.
 *   --closed-within-days=N  With --unsourced: also closed runs that closed in
 *                     the last N days.
 */

require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
const fs = require('fs');
const path = require('path');
const { lookupIBDBDates } = require('./lib/ibdb-dates');
const { cleanup } = require('./lib/scraper');

const SHOWS_FILE = path.join(__dirname, '..', 'data', 'shows.json');
const AUDIT_FILE = path.join(__dirname, '..', 'data', 'audit', 'creative-team-audit.json');
const CHECKPOINT_INTERVAL = 25;

// Parse arguments
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const checkpoint = args.includes('--checkpoint');

const showArg = args.find(a => a.startsWith('--show='));
const showSlug = showArg ? showArg.split('=')[1] : null;

const statusArg = args.find(a => a.startsWith('--status='));
const statusFilter = statusArg ? statusArg.split('=')[1] : null;

const limitArg = args.find(a => a.startsWith('--limit='));
const limit = limitArg ? parseInt(limitArg.split('=')[1]) : null;

const unsourced = args.includes('--unsourced');
const closedWithinArg = args.find(a => a.startsWith('--closed-within-days='));
const closedWithinDays = closedWithinArg ? Number(closedWithinArg.split('=')[1]) : 0;
if (!Number.isInteger(closedWithinDays) || closedWithinDays < 0) {
  console.error(`--closed-within-days needs a whole number of days >= 0, got "${closedWithinArg}"`);
  process.exit(2);
}

const offsetArg = args.find(a => a.startsWith('--offset='));
const offset = offsetArg ? parseInt(offsetArg.split('=')[1]) : 0;

// Key creative roles to compare (most impactful for data quality)
const KEY_ROLES = new Set([
  'Director', 'Choreographer',
  'Book', 'Playwright', 'Written By', 'Writer', 'Book Writer',
  'Music', 'Composer', 'Music & Lyrics',
  'Lyrics', 'Lyricist', 'Book & Lyrics', 'Book, Music & Lyrics',
  'Scenic Design', 'Costume Design', 'Lighting Design', 'Sound Design',
  'Orchestrations', 'Music Supervision', 'Music Direction', 'Original Score'
]);

// Normalize role names for comparison
function normalizeRole(role) {
  const map = {
    'Playwright': 'Book/Playwright',
    'Book': 'Book/Playwright',
    'Written By': 'Book/Playwright',
    'Writer': 'Book/Playwright',
    'Book Writer': 'Book/Playwright',
    'Music': 'Music/Composer',
    'Composer': 'Music/Composer',
    'Lyrics': 'Lyrics/Lyricist',
    'Lyricist': 'Lyrics/Lyricist',
  };
  return map[role] || role;
}

// Fuzzy name key: strip Jr/Sr/III, punctuation, extra spacing.
function normalizeNameForCompare(n) {
  return n
    .replace(/\s+(jr|sr|iii|ii|iv)\.?$/i, '')
    .replace(/[.,]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// Compare two creative teams and return discrepancies
function compareCreativeTeams(showTeam, ibdbTeam, showTitle) {
  const discrepancies = [];

  if (!showTeam || showTeam.length === 0) {
    if (ibdbTeam && ibdbTeam.length > 0) {
      discrepancies.push({
        type: 'missing-all',
        message: `shows.json has empty creativeTeam, IBDB has ${ibdbTeam.length} role(s)`,
        ibdbRoles: ibdbTeam
      });
    }
    return discrepancies;
  }

  if (!ibdbTeam || ibdbTeam.length === 0) {
    // BRO-9119: an empty IBDB extraction is inconclusive, never a match.
    discrepancies.push({
      type: 'ibdb-empty',
      message: 'IBDB returned no creative team; nothing compared (inconclusive)',
      severity: 'info'
    });
    return discrepancies;
  }

  // Build role→names maps for both sides
  // Group by normalized role
  const showByRole = {};
  for (const entry of showTeam) {
    const nRole = normalizeRole(entry.role);
    if (!showByRole[nRole]) showByRole[nRole] = [];
    showByRole[nRole].push(entry.name.toLowerCase().trim());
  }

  const ibdbByRole = {};
  for (const entry of ibdbTeam) {
    const nRole = normalizeRole(entry.role);
    if (!ibdbByRole[nRole]) ibdbByRole[nRole] = [];
    ibdbByRole[nRole].push(entry.name.toLowerCase().trim());
  }

  // Compare key roles
  const allRoles = new Set([...Object.keys(showByRole), ...Object.keys(ibdbByRole)]);

  for (const role of allRoles) {
    const showNames = showByRole[role] || [];
    const ibdbNames = ibdbByRole[role] || [];

    // Check for Music & Lyrics consolidation
    // If IBDB has "Music & Lyrics" but shows.json has separate "Music/Composer" and "Lyrics/Lyricist"
    // with the same person, that's not a discrepancy
    if (role === 'Music & Lyrics') continue; // handled by individual roles

    // Skip design roles for now — IBDB extraction for these is less reliable
    if (role.includes('Design') || role === 'Orchestrations' || role === 'Music Supervision' || role === 'Music Direction') continue;

    if (showNames.length === 0 && ibdbNames.length > 0) {
      discrepancies.push({
        type: 'missing-role',
        role: role,
        message: `Missing in shows.json: ${role}`,
        ibdbNames: ibdbNames,
        severity: role === 'Director' ? 'high' : 'medium'
      });
      continue;
    }

    if (ibdbNames.length === 0) continue; // IBDB didn't extract this role

    // Check for name mismatches in the same role
    // Use fuzzy matching: strip Jr/Sr/III, normalize spacing
    const showNormalized = showNames.map(normalizeNameForCompare);
    const ibdbNormalized = ibdbNames.map(normalizeNameForCompare);

    // Find names in IBDB but not in shows.json
    for (let i = 0; i < ibdbNormalized.length; i++) {
      const ibdbName = ibdbNormalized[i];
      const match = showNormalized.some(sn =>
        sn === ibdbName ||
        sn.includes(ibdbName) ||
        ibdbName.includes(sn)
      );

      if (!match) {
        // This is a potential wrong-person error
        discrepancies.push({
          type: 'name-mismatch',
          role: role,
          message: `${role}: IBDB has "${ibdbNames[i]}" but shows.json has "${showNames.join(', ') || 'nobody'}"`,
          showNames: showNames,
          ibdbName: ibdbNames[i],
          severity: role === 'Director' ? 'high' : 'medium'
        });
      }
    }
  }

  // BRO-9119: the per-role loop above only checks IBDB's names against
  // shows.json, so an invented credit IBDB does not list at all passed as a
  // match (Just in Time's "Jeanine Tesori, Composer": IBDB has no composer
  // role for a jukebox show). Flag every key-role shows.json name that matches
  // no IBDB name in any role. Design/orchestration roles stay skipped, as above.
  const allIbdb = ibdbTeam.map((e) => normalizeNameForCompare(String(e.name || '').toLowerCase())).filter(Boolean); // '' would match every name
  for (const entry of showTeam) {
    const role = normalizeRole(entry.role);
    if (/Design|Orchestrations|Music Supervision|Music Direction/.test(role)) continue;
    // "A, B & C" style multi-name entries: every part must be on IBDB.
    const parts = String(entry.name || '').toLowerCase().replace(/,\s*(jr|sr|iii|ii|iv)\.?(?=\s|,|&|$)/g, '').split(/\s*(?:,|&|\band\b)\s*/).map(normalizeNameForCompare).filter(Boolean);
    const missing = parts.filter((p) => !allIbdb.some((n) => n === p || n.includes(p) || p.includes(n)));
    if (missing.length > 0) {
      discrepancies.push({
        type: 'not-on-ibdb',
        role,
        message: `${entry.role}: shows.json credits "${entry.name}" but IBDB lists no such person${entry._source ? '' : ' (unsourced)'}`,
        showName: entry.name,
        severity: entry._source ? 'medium' : 'high'
      });
    }
  }

  return discrepancies;
}

function loadExistingAudit() {
  try {
    return JSON.parse(fs.readFileSync(AUDIT_FILE, 'utf8'));
  } catch {
    return { lastRun: null, shows: {} };
  }
}

function saveAudit(audit) {
  const dir = path.dirname(AUDIT_FILE);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(AUDIT_FILE, JSON.stringify(audit, null, 2) + '\n');
}

async function main() {
  console.log('='.repeat(60));
  console.log('CREATIVE TEAM AUDIT');
  console.log('='.repeat(60));
  console.log(`Mode: ${dryRun ? 'DRY RUN' : 'LIVE'}`);
  if (showSlug) console.log(`Show filter: ${showSlug}`);
  if (statusFilter) console.log(`Status filter: ${statusFilter}`);
  if (limit) console.log(`Limit: ${limit}`);
  if (offset) console.log(`Offset: ${offset}`);
  console.log('');

  const data = JSON.parse(fs.readFileSync(SHOWS_FILE, 'utf8'));
  let shows = data.shows;

  // Apply filters
  if (unsourced) {
    // BRO-9119: same scope helper as the SERP audit, so the two never both skip a show.
    const { isIbdbCreativeAuditTarget } = require('./lib/creative-team-audit-targets');
    shows = shows.filter(s => isIbdbCreativeAuditTarget(s, { closedWithinDays, showId: showSlug }));
    console.log(`Unsourced filter: Broadway shows with an ibdbUrl and unsourced creativeTeam members`);
  }
  if (showSlug) {
    shows = shows.filter(s => s.slug === showSlug || s.id === showSlug);
  }
  if (statusFilter) {
    shows = shows.filter(s => s.status === statusFilter);
  }

  // Apply offset/limit
  if (offset) shows = shows.slice(offset);
  if (limit) shows = shows.slice(0, limit);

  console.log(`Shows to audit: ${shows.length}`);
  console.log('');

  if (shows.length === 0) {
    console.log('No shows to audit.');
    return;
  }

  // Load existing audit for checkpoint resume
  const audit = loadExistingAudit();
  audit.lastRun = new Date().toISOString();

  let processed = 0;
  let matches = 0;
  let discrepancyCount = 0;
  let failedLookups = 0;
  const allDiscrepancies = [];

  for (let i = 0; i < shows.length; i++) {
    const show = shows[i];
    const showKey = show.slug || show.id;

    // Skip if already audited in this run (checkpoint resume)
    if (!showSlug && audit.shows[showKey] && audit.shows[showKey].auditDate === audit.lastRun) {
      console.log(`  ⏭️  [${i + 1}/${shows.length}] Skipping ${show.title} (already audited)`);
      continue;
    }

    console.log(`\n📌 [${i + 1}/${shows.length}] Auditing "${show.title}" (${showKey})...`);

    const openingYear = show.openingDate ? parseInt(show.openingDate.split('-')[0]) : null;

    // Lookup IBDB — use stored URL if available, otherwise fresh search
    const ibdb = await lookupIBDBDates(show.title, {
      openingYear,
      venue: show.venue,
      ibdbUrl: show.ibdbUrl || null
    });

    if (!ibdb.found) {
      console.log(`  ❌ IBDB lookup failed for "${show.title}"`);
      audit.shows[showKey] = {
        auditDate: audit.lastRun,
        status: 'lookup-failed',
        discrepancies: []
      };
      failedLookups++;
    } else {
      // Compare creative teams
      const discrepancies = compareCreativeTeams(
        show.creativeTeam,
        ibdb.creativeTeam,
        show.title
      );

      if (discrepancies.length === 0) {
        console.log(`  ✅ Creative team matches IBDB`);
        matches++;
      } else {
        console.log(`  ⚠️  ${discrepancies.length} discrepancy(ies) found:`);
        for (const d of discrepancies) {
          console.log(`     [${d.severity || 'info'}] ${d.message}`);
        }
        discrepancyCount += discrepancies.length;
        allDiscrepancies.push({
          show: show.title,
          slug: showKey,
          status: show.status,
          ibdbUrl: ibdb.ibdbUrl,
          discrepancies
        });
      }

      audit.shows[showKey] = {
        auditDate: audit.lastRun,
        status: discrepancies.length > 0 ? 'discrepancy' : 'match',
        ibdbUrl: ibdb.ibdbUrl,
        discrepancies
      };
    }

    processed++;

    // Checkpoint save
    if (checkpoint && processed % CHECKPOINT_INTERVAL === 0) {
      console.log(`\n💾 Checkpoint: saving audit progress (${processed} shows processed)...`);
      if (!dryRun) saveAudit(audit);
    }

    // Rate limit
    if (i < shows.length - 1) {
      await new Promise(r => setTimeout(r, 1500));
    }
  }

  // Final save
  if (!dryRun) {
    saveAudit(audit);
    console.log(`\n💾 Audit results saved to ${AUDIT_FILE}`);
  }

  // Summary
  console.log('\n' + '='.repeat(60));
  console.log('AUDIT SUMMARY');
  console.log('='.repeat(60));
  console.log(`Shows audited:    ${processed}`);
  console.log(`Matches:          ${matches}`);
  console.log(`Discrepancies:    ${discrepancyCount} across ${allDiscrepancies.length} show(s)`);
  console.log(`Failed lookups:   ${failedLookups}`);

  if (allDiscrepancies.length > 0) {
    console.log('\n📋 ALL DISCREPANCIES:');
    console.log('-'.repeat(60));

    // Sort: high severity first, then by show name
    const sorted = allDiscrepancies.sort((a, b) => {
      const aHigh = a.discrepancies.some(d => d.severity === 'high');
      const bHigh = b.discrepancies.some(d => d.severity === 'high');
      if (aHigh && !bHigh) return -1;
      if (!aHigh && bHigh) return 1;
      return a.show.localeCompare(b.show);
    });

    for (const item of sorted) {
      const highCount = item.discrepancies.filter(d => d.severity === 'high').length;
      const marker = highCount > 0 ? '🔴' : '🟡';
      console.log(`\n${marker} ${item.show} (${item.slug}) [${item.status}]`);
      if (item.ibdbUrl) console.log(`  IBDB: ${item.ibdbUrl}`);
      for (const d of item.discrepancies) {
        console.log(`  [${d.severity || 'info'}] ${d.message}`);
      }
    }
  }

  // GitHub Actions output
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `shows_audited=${processed}\n`);
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `discrepancy_count=${discrepancyCount}\n`);
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `shows_with_discrepancies=${allDiscrepancies.length}\n`);
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `failed_lookups=${failedLookups}\n`);
  }
}

if (require.main !== module) {
  module.exports = { compareCreativeTeams };
} else main()
  .catch(e => {
    console.error('Audit failed:', e);
    process.exit(1);
  })
  .finally(() => {
    cleanup().catch(() => {});
  });
