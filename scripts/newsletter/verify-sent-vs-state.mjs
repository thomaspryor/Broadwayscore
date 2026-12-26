// verify-sent-vs-state.mjs — self-heal data/newsletter-state.json's
// featuredShowIds against what was ACTUALLY sent in Resend.
//
// WHY THIS EXISTS (2026-08-16, #the-pass duplicate)
// generate.mjs writes HTML to disk AND commits featuredShowIds to
// data/newsletter-state.json in the same run. create-broadcast-draft.mjs
// separately PATCHes that HTML up to the live Resend draft. Those two steps
// are usually chained by refresh-drafts.sh, but nothing enforces it — a
// regeneration that updates state.json without a matching PATCH (or a PATCH
// that fails silently) leaves the two out of sync. On 2026-08-03 this
// happened: the LAST regeneration for the Broadway edition swapped "The
// Pass" out of featuredShowIds, but the Resend draft was never re-PATCHed to
// match, so subscribers got an email containing "The Pass" that state.json
// had no record of. The following week's anti-repeat guard (which trusts
// state.json, not Resend) saw no prior feature and let it re-air.
//
// This script re-derives ground truth from the actual SENT broadcast HTML
// (every /show/{slug} link in it) and reconciles state.json's featuredShowIds
// for that issue to match. Run --check in CI/cron to catch drift early;
// --fix to correct data/newsletter-state.json in place.
//
// BRO-8561: it also records the SENT subject line and opening paragraph
// (sentSubject / sentLede) on the issue, next to the draft generate.mjs wrote,
// and prints a draft-vs-sent report of the owner's edits. subject-writer.mjs
// reads those pairs back as style examples (scripts/lib/newsletter-sent-edits.js).
// Recording sent copy is not drift: it never makes the run exit 1.
//
// Usage:
//   node scripts/newsletter/verify-sent-vs-state.mjs [--fix] [--edition=broadway|west-end]
// Exit 0: no drift found (or --fix applied and now consistent).
// Exit 1: drift found and not fixed (no --fix), or a fetch/read error.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { isMainModule } from '../lib/is-main-module.mjs';

const require_ = createRequire(import.meta.url);
const { parseShowsText, parseStateText, fixRefusal } = require_('../lib/newsletter-sent-reconcile.js');
const { extractSentLede, recordSentCopy, ownerEditPairs, editDiffReport } = require_('../lib/newsletter-sent-edits.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(__dirname, '..', '..');

export const NAME_PREFIXES = {
  broadway: 'Scorecard Weekly — ',
  'west-end': 'West End Weekly — ',
};

const STATE_PATH = path.join(repo, 'data/newsletter-state.json');
const SHOWS_PATH = path.join(repo, 'data/shows.json');

// Every /show/{slug} link in the sent HTML, query-string stripped, deduped.
export function extractSentSlugs(html) {
  const slugs = new Set();
  const re = /\/show\/([a-z0-9-]+)(?:[?"'\/>])/gi;
  let m;
  while ((m = re.exec(html))) slugs.add(m[1].toLowerCase());
  return slugs;
}

/**
 * Reconcile one edition against its latest SENT broadcast. Mutates `state`.
 * `all` is the broadcast list; `getFull(id)` returns one broadcast (subject + html).
 * Returns { drift, fixed, recorded, error }: `fixed`/`recorded` mean state changed.
 */
export async function reconcileEdition({ edition, all, getFull, state, slugToId, doFix, log = console.log, warn = console.error }) {
  const prefix = NAME_PREFIXES[edition];
  if (!prefix) { warn(`Unknown edition: ${edition}`); return { error: true }; }

  // The most recently SENT broadcast for this edition, by sent_at.
  const sentBroadcasts = (all || [])
    .filter((b) => b && b.status === 'sent' && b.name && b.name.startsWith(prefix))
    .sort((a, b) => (b.sent_at || '').localeCompare(a.sent_at || ''));
  const latest = sentBroadcasts[0];
  if (!latest) { log(`[${edition}] no sent broadcast found — nothing to verify`); return {}; }

  const weekStartMatch = latest.name.match(/(\d{4}-\d{2}-\d{2})\s*$/);
  const weekStart = weekStartMatch ? weekStartMatch[1] : null;
  if (!weekStart) { warn(`[${edition}] could not parse weekStart from broadcast name "${latest.name}"`); return { error: true }; }

  const full = await getFull(latest.id);
  const html = String(full.html || '');
  const sentSlugs = extractSentSlugs(html);
  const sentIds = new Set([...sentSlugs].map((s) => slugToId.get(s)).filter(Boolean));
  const unmappedSlugs = [...sentSlugs].filter((s) => !slugToId.has(s));

  const issueIdx = state.issues.findIndex(
    (i) => i && i.weekStart === weekStart && (i.edition || 'broadway') === edition
  );

  // What was actually sent: subject + opening paragraph (BRO-8561). Recorded
  // on the issue the generator wrote; only with --fix, which writes the file.
  let recorded = false;
  const sentCopy = { subject: full.subject || latest.subject || null, lede: extractSentLede(html), broadcastId: latest.id, sentAt: latest.sent_at || null };
  if (!sentCopy.lede) warn(`[${edition}] ${weekStart}: could not find the opening paragraph in the sent HTML (no LEDE_START marker or lede div)`);
  if (issueIdx !== -1) {
    if (doFix) recorded = recordSentCopy(state.issues[issueIdx], sentCopy);
    else log(`[${edition}] ${weekStart}: sent subject "${sentCopy.subject}"${sentCopy.lede ? '' : ' (no opening found)'}`);
  }

  const stateIds = new Set(issueIdx === -1 ? [] : (state.issues[issueIdx].featuredShowIds || []));
  const missing = [...sentIds].filter((id) => !stateIds.has(id));   // sent but not recorded
  const extra = [...stateIds].filter((id) => !sentIds.has(id));     // recorded but never sent

  if (!missing.length && !extra.length) {
    log(`[${edition}] ${weekStart}: state.json matches what was actually sent (${sentIds.size} shows). Clean.`);
    return { recorded };
  }

  log(`[${edition}] ${weekStart}: DRIFT vs actual sent broadcast (id=${latest.id})`);
  if (missing.length) log(`  missing from state.json (sent but not recorded — will re-air next issue): ${missing.join(', ')}`);
  if (extra.length) log(`  in state.json but never sent (phantom suppression): ${extra.join(', ')}`);
  if (unmappedSlugs.length) log(`  note: ${unmappedSlugs.length} /show/ slug(s) in the HTML had no shows.json match: ${unmappedSlugs.join(', ')}`);

  const refusal = fixRefusal({ sentSlugCount: sentSlugs.size, mappedCount: sentIds.size, stateCount: stateIds.size });
  if (doFix && refusal) {
    warn(`  REFUSED (${edition} ${weekStart}): ${refusal}`);
    return { drift: true, recorded, error: true };
  }
  if (!doFix) return { drift: true, recorded };

  const corrected = [...sentIds];
  if (issueIdx === -1) {
    const entry = { weekStart, edition, moverShowIds: [], announcedClosingShowIds: [], featuredShowIds: corrected };
    recorded = recordSentCopy(entry, sentCopy) || recorded;
    state.issues.push(entry);
  } else {
    state.issues[issueIdx].featuredShowIds = corrected;
  }
  log(`  FIXED: featuredShowIds now matches the ${sentIds.size} shows actually sent.`);
  return { drift: true, fixed: true, recorded };
}

async function main() {
  const KEY = process.env.RESEND_API_KEY;
  if (!KEY) { console.error('No RESEND_API_KEY'); process.exit(1); }
  const argv = process.argv.slice(2);
  const doFix = argv.includes('--fix');
  const editionArg = (argv.find((a) => a.startsWith('--edition=')) || '').split('=')[1];
  const EDITIONS = editionArg ? [editionArg] : ['broadway', 'west-end'];

  async function resendGet(url) {
    const r = await fetch(url, { headers: { Authorization: `Bearer ${KEY}` }, signal: AbortSignal.timeout(20_000) });
    if (!r.ok) throw new Error(`Resend GET ${url} failed: ${r.status} ${await r.text()}`);
    return r.json();
  }

  // Never fall back to an empty list here (2026-11-15): an unreadable
  // shows.json mapped 0 sent slugs and --fix wiped featuredShowIds.
  const slugToId = parseShowsText(fs.readFileSync(SHOWS_PATH, 'utf8'), SHOWS_PATH);

  const state = parseStateText(fs.existsSync(STATE_PATH) ? fs.readFileSync(STATE_PATH, 'utf8') : null, STATE_PATH);
  let anyDrift = false;
  let changed = false;

  // ?limit=100: default page is 20 (see scripts/lib/resend-draft-upsert.js).
  const broadcastsBody = await resendGet('https://api.resend.com/broadcasts?limit=100');
  const all = (broadcastsBody && broadcastsBody.data) || [];
  const getFull = (id) => resendGet(`https://api.resend.com/broadcasts/${id}`);

  const reports = [];
  for (const edition of EDITIONS) {
    const r = await reconcileEdition({ edition, all, getFull, state, slugToId, doFix });
    if (r.error) process.exitCode = 1;
    if (r.drift) anyDrift = true;
    if (r.fixed || r.recorded) changed = true;
    if (NAME_PREFIXES[edition]) reports.push(editDiffReport(ownerEditPairs(state, edition), edition));
  }

  // Weekly visibility of the owner's edits (draft vs sent).
  const report = reports.join('\n');
  console.log(report);
  if (process.env.GITHUB_STEP_SUMMARY) {
    try { fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Newsletter: draft vs sent\n\n\`\`\`\n${report}\n\`\`\`\n`); } catch { /* summary is best-effort */ }
  }

  if (changed) {
    fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2) + '\n');
    console.log(`Wrote ${STATE_PATH}`);
  }

  if (anyDrift && !doFix) process.exit(1);
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => { console.error(e.stack || e); process.exit(1); });
}
