#!/usr/bin/env node
/**
 * BRO-10189: moves diary entries from a diary-catalogue copy of a show to that show's page.
 *
 * Pages are added all the time (a tour, a regional run, an old London run), and until now a visit
 * logged before the page existed kept opening "outside our coverage area". Runs nightly in
 * update-mezzanine.yml. Only show_id changes; the database function records every move.
 *
 *   node scripts/refile-diary-entries.js                 list what would move (no writes)
 *   node scripts/refile-diary-entries.js --apply [--limit=2] [--allow-many]
 *   node scripts/refile-diary-entries.js --undo=<batch>
 *
 * Prints show ids and counts, never anything about a person.
 */
const fs = require('fs');
const path = require('path');
const { hasHelpFlag } = require('./lib/cli-help');
if (hasHelpFlag(process.argv.slice(2))) {
  console.log('Usage: node scripts/refile-diary-entries.js [--apply [--limit=N] [--allow-many]] | --undo=<batch>');
  process.exit(0);
}
const { selectAllRows, rpc } = require('./lib/supabase-service-rest');
const { partitionShowRows } = require('./lib/show-row-guard');
const { isPublishedShowFile } = require('./lib/markets');
const { buildPageMap } = require('./lib/diary-page-map');
const { planRefiles, NIGHTLY_LIMIT } = require('./lib/diary-refile');

const SITE = 'https://broadwayscorecard.com';
const arg = name => (process.argv.find(a => a.startsWith(`--${name}=`)) || '').split('=')[1];
const flag = name => process.argv.includes(`--${name}`);
const read = f => JSON.parse(fs.readFileSync(path.join(__dirname, '../data', f), 'utf8'));

/** The page must be on the live site before anything points at it. */
async function isLive(slug) {
  const res = await fetch(`${SITE}/show/${slug}`, { method: 'HEAD', redirect: 'follow', signal: AbortSignal.timeout(20000) }).catch(() => null);
  return !!res && res.ok && new URL(res.url).pathname === `/show/${slug}`; // not a redirect to somewhere else
}

async function main() {
  const undo = arg('undo');
  if (undo) {
    console.log(`Put back ${await rpc('undo_diary_refiles', { p_batch: undo })} entries of batch ${undo}`);
    return;
  }

  const shows = partitionShowRows(read('shows.json').shows).valid.filter(s => isPublishedShowFile(s.category));
  const diary = read('diary-shows.json').shows;
  if (shows.length < 5000 || diary.length < 20000) throw new Error(`show lists look incomplete (${shows.length} pages, ${diary.length} diary rows)`);
  const map = buildPageMap({ shows, tours: read('tour-schedules.json').tours });
  const slugOf = new Map(shows.map(s => [s.id, s.slug || s.id]));
  const diaryById = new Map(diary.map(d => [d.id, d]));

  const entries = [];
  for (const [table, columns] of [['reviews', 'id,show_id,date_seen'], ['watchlist', 'id,show_id'], ['list_items', 'id,show_id']]) {
    entries.push(...(await selectAllRows(table, `select=${columns}&order=id.asc`)).map(r => ({ ...r, table })));
  }
  const onCopies = entries.filter(e => diaryById.has(e.show_id) && !slugOf.has(e.show_id));
  const recorded = new Set((await selectAllRows('diary_refiles', 'select=source_table,row_id&order=id.asc')).map(r => `${r.source_table}:${r.row_id}`));
  // Each entry moves once. One the reader or an operator put back stays put.
  const moves = planRefiles(onCopies, diaryById, map).filter(m => !recorded.has(`${m.table}:${m.id}`));
  console.log(`${entries.length} entries read, ${onCopies.length} on diary-only shows, ${moves.length} have a page`);

  const apply = flag('apply');
  const limit = Number(arg('limit')) || moves.length;
  if (apply && Math.min(limit, moves.length) > NIGHTLY_LIMIT && !flag('allow-many')) {
    throw new Error(`${moves.length} moves in one run is over the limit of ${NIGHTLY_LIMIT}; read the list, then use --allow-many`);
  }
  const live = new Map();
  const tally = {};
  const batch = `${new Date().toISOString().slice(0, 19)}-${process.pid}`;
  if (apply) console.log(`Batch ${batch} (undo: --undo=${batch})`);
  for (const m of moves.slice(0, limit)) {
    const slug = slugOf.get(m.to);
    if (!live.has(slug)) live.set(slug, await isLive(slug));
    let result = live.get(slug) ? 'would-move' : 'page-not-live';
    if (apply && live.get(slug)) {
      result = await rpc('refile_diary_entry', {
        p_batch: batch, p_table: m.table, p_row: m.id, p_from: m.from, p_to: m.to, p_reason: m.reason, p_seen: m.dateSeen,
      });
    }
    tally[result] = (tally[result] || 0) + 1;
    console.log(`  ${result}  ${m.table}  ${m.from} -> ${m.to}  (${m.reason})`);
  }
  console.log(`${apply ? `Batch ${batch}` : 'Dry run'}: ${JSON.stringify(tally)}`);
}

main().catch(e => { console.error(`refile-diary-entries: ${e.message}`); process.exit(1); });
