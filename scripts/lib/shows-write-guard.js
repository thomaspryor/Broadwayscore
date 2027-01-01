/**
 * Single choke point for reading and writing data/shows.json.
 *
 * Problem: 50+ scripts each do their own `JSON.parse(fs.readFileSync(...))`
 * then `fs.writeFileSync(...)` on data/shows.json, with no coordination. Two
 * scripts running concurrently (locally, or a local run overlapping a cron)
 * can both load the file, both mutate their own in-memory copy, and the
 * second one to save clobbers whatever the first one wrote — including
 * fields the first writer never touched. Caught in the wild 2026-04-30 (see
 * card notes) when enrich-off-broadway-dates.js's saveShows() was seconds
 * away from silently overwriting a manually-committed priorRuns fixture.
 *
 * Fix, three parts:
 *   1. An advisory file lock (mkdir-based — atomic on POSIX, no dependency)
 *      serializes writers so no write is ever torn or interleaved.
 *   2. A re-read-and-merge-by-id step: saveShows() re-reads shows.json AFTER
 *      acquiring the lock, diffs the caller's data against the snapshot it
 *      loaded (tracked by object identity), and applies just the caller's
 *      added/changed/removed show entries on top of the fresh file — so a
 *      concurrent writer's changes to OTHER shows survive.
 *   3. The actual write goes through atomic-shows-write.js (rename-based,
 *      symlink-safe, refuses a >5% line-count shrink) rather than a bare
 *      writeFileSync — that module already covers half-write corruption
 *      and accidental mass-deletion; this one adds the missing lock+merge
 *      layer its own docstring flagged as still unaddressed ("this helper
 *      only protects against half-write corruption, not concurrent
 *      writers").
 *
 * This is now a thin wrapper around the file-shape-agnostic factory in
 * json-write-guard.js — shows.json's `{ shows: [{id, ...}] }` array shape
 * was generalized to also cover commercial.json/audience-buzz.json's
 * `{ shows: { [id]: {...} } }` map shape (see commercial-write-guard.js /
 * audience-buzz-write-guard.js and json-write-guard.js's own docstring).
 * Shows-specific invariants are applied after merging, before every write.
 *
 * Usage (drop-in replacement for the loadShows/saveShows pair every script
 * already defines locally):
 *   const { loadShows, saveShows } = require('./lib/shows-write-guard');
 *   const data = loadShows();
 *   data.shows.find(s => s.id === id).status = 'open';
 *   saveShows(data);
 *
 * Merge is whole-show-object granularity keyed by `id`, not field-level: if
 * two concurrent writers both touch the SAME show, the second save wins for
 * that show (still no worse than before). Different shows never collide.
 * The merge only fires when `data` is the exact object `loadShows()`
 * returned (or a value derived by mutating it in place) — the common
 * pattern in every caller in this codebase. If a script builds a fresh
 * object instead (no snapshot found), saveShows() still takes the lock and
 * writes safely, just without merge — no worse than the pre-lock behavior.
 */

const fs = require('fs');
const path = require('path');
const { createJsonWriteGuard, mergeArrayRecords } = require('./json-write-guard');
const { syncStaleTheaterAddresses } = require('./venue-address-sync');
const { restoreHumanCorrectedOpeningDates } = require('./opening-date-guard');
const { sanitizeVenueForWrite } = require('./venue-classification');

const { hasStoredStaleUpcomingTag, stripUpcomingTag } = require('./opening-night-completeness');
const { newDuplicateFindings, newRowFragmentFindings, formatFinding } = require('./shows-duplicate-rule');
const { typeForListedShow } = require('./announced-promotion');
const { typeExempt } = require('./market-expansion-validator');
const { healShowTitles, undoNormalizedTitle } = require('./show-title-normalize');
const { resolveTitleGapRevivals } = require('./revival-title-gap');
const { holdUncheckedLongRuntimes } = require('./runtime-check-guard');
const { holdNewlySharedIbdbUrls } = require('./fix-shared-ibdb-urls');
const { newSiblingTypeMismatches } = require('./sibling-type-mismatch');

const SHOWS_PATH = path.join(__dirname, '..', '..', 'data', 'shows.json');

/**
 * Drops every 'upcoming' tag (any case) from rows whose status is in
 * PAST_UPCOMING_STATUSES, in place. upcoming/announced rows are untouched.
 * @param {Object[]} shows
 * @returns {string[]} ids of rows that lost the tag
 */
function stripStaleUpcomingTags(shows) {
  const ids = [];
  for (const s of shows || []) {
    if (hasStoredStaleUpcomingTag(s) && stripUpcomingTag(s)) ids.push(s.id);
  }
  return ids;
}

/**
 * BRO-7130: a row past 'announced' with no type gets one on every write, from
 * whichever writer flipped it (update-show-status, discovery-reconcile's
 * press-night flip, enrich-ob-dates, a fix plan...). Only a confident type
 * (typeForListedShow -> knownShowType: the title says musical): guessing
 * 'play' would mistype circus, dance and family shows for good and hide them
 * from validate-market-expansion, the one check that points at them. A row
 * still untyped that the validator will fail on is returned as `unresolved`
 * so the save logs it; the per-step Data Validation alert carries it from
 * there. Kill switch: SHOWS_TYPE_GUARD_DISABLED=true.
 * @param {Object[]} shows mutated in place
 * @returns {{typed: {id: string, status: string, type: string}[], unresolved: {id: string, status: string}[]}}
 */
function fillListedShowTypes(shows, env = process.env) {
  const typed = [];
  const unresolved = [];
  if (env && env.SHOWS_TYPE_GUARD_DISABLED === 'true') return { typed, unresolved };
  for (const s of shows || []) {
    if (!s || s.type) continue;
    const type = typeForListedShow(s, s.status);
    if (type) {
      s.type = type;
      typed.push({ id: s.id, status: s.status, type });
    } else if (s.status && !typeExempt(s)) {
      unresolved.push({ id: s.id, status: s.status });
    }
  }
  return { typed, unresolved };
}

/** The rows currently on disk, or [] when there is no file yet. */
function readOnDiskShows(filePath) {
  let raw;
  try { raw = fs.readFileSync(filePath, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  const parsed = JSON.parse(raw);
  return Array.isArray(parsed && parsed.shows) ? parsed.shows : [];
}

/**
 * Heal the stored titles of the rows THIS save adds or changes (BRO-8054).
 *
 * Why here: every shows.json writer ends in this guard, so a title artifact a
 * feed hands one writer (a trailing " by <playwright>", a "(Venue)" tail) is
 * repaired for all of them, with the same normalizeShowTitle() validate-data.js
 * asks. Only added/changed rows are touched: a row this save did not change
 * keeps its title until validate-data / fix-show-titles.js says so, so an
 * unrelated cron can never silently re-title a show because the corpus oracle
 * moved. A row whose creativeTeam gains its playwright in this save (the
 * backfill-playwright-credits lane) counts as changed, so a byline the oracle
 * could not prove at ingestion is stripped the moment it can.
 *
 * `onDiskRows` is a thunk (the rows being replaced). Returns the heal records;
 * pass `{ dryRun: true }` to report without leaving the rows mutated.
 */
function healChangedTitles(shows, onDiskRows, { dryRun = false } = {}) {
  if (process.env.SHOWS_TITLE_HEAL_DISABLED === 'true') return [];
  // "Changed" means the inputs of the byline decision differ from disk (the row is new, or its
  // title, venue or credited team moved), not that the guard's own earlier steps touched the row.
  const key = (s) => JSON.stringify([s.title, s.venue, s.creativeTeam]);
  const before = new Map();
  for (const s of onDiskRows()) if (s && s.id) before.set(s.id, key(s));
  const healed = healShowTitles(shows, { only: (show) => before.get(show.id) !== key(show) });
  if (dryRun) for (const h of healed.slice().reverse()) undoNormalizedTitle(shows.find((x) => x.id === h.id), h);
  return healed;
}

/**
 * Build a loadShows/saveShows pair bound to a specific shows.json path.
 * The default export below is this, bound to the real data/shows.json —
 * tests use this factory directly to point at a throwaway fixture file
 * instead (real concurrent-writer simulation needs an isolated file).
 *
 * @param {string} showsPath
 * @param {object} [options]
 * @param {boolean} [options.dryRun=false] - When true, saveShows() never
 *   writes to disk: no lock, no merge, no write. The duplicate check reports
 *   new pairs against the current file. Each call is recorded
 *   on the returned `suppressedWrites` ledger instead (`{ reason, showCount,
 *   at }`), so a caller with several write sites (validate-data.js has four
 *   auto-fix sites) can report "N writes suppressed" and which site each came
 *   from. Callers name the site via the `reason` save option, which is
 *   stripped before a real write so atomicWriteJson never sees it.
 *   Refusals add `wouldRefuse: true` and formatted `duplicates` to the ledger.
 */
function createShowsWriteGuard(showsPath, options = {}) {
  const dryRun = !!(options && options.dryRun);
  // Set per saveShows() call; save() is synchronous, so no call sees another's.
  let allowDuplicates = false;
  const guard = createJsonWriteGuard(showsPath, {
    recordsKey: 'shows',
    shape: 'array',
    idKey: 'id',
    metaKey: '_meta',
    beforeWrite: (finalData) => {
      finalData._meta.totalShows = finalData.shows.length;
      // Apply the shared venue guard after merging, so every writer and any
      // concurrent additions are covered (BRO-5579). Keep absent fields absent.
      for (const show of finalData.shows) {
        if (show.venue !== undefined) show.venue = sanitizeVenueForWrite(show.venue);
      }
      // A venue change must carry its address (BRO-5136); only provably stale
      // addresses (another known venue's canonical one) are rewritten.
      const synced = syncStaleTheaterAddresses(finalData.shows);
      // validate-data's >5 cap doubled as a tripwire for a wrong mass venue
      // edit; keep that signal loud now that the addresses follow along.
      if (synced.length) console.log(`${synced.length > 5 ? '::warning::' : ''}shows-write-guard: synced theaterAddress to venue for ${synced.length} show(s): ${synced.map((c) => `${c.id} (${c.venue})`).join(', ')}`);
      // 'upcoming' is derived from status, never stored past it (BRO-5271):
      // whichever writer flips a show to open/previews/closed, the tag cannot
      // survive the save. fix-stale-upcoming-tags.js --check stays as audit.
      const unTagged = stripStaleUpcomingTags(finalData.shows);
      if (unTagged.length) console.log(`shows-write-guard: dropped stale 'upcoming' tag from ${unTagged.length} show(s): ${unTagged.join(', ')}`);
      // A listed row needs a type (BRO-7130): fill it when the title says so.
      const types = fillListedShowTypes(finalData.shows);
      if (types.typed.length) console.log(`shows-write-guard: set type on ${types.typed.length} listed show(s): ${types.typed.map((t) => `${t.id} (${t.status} -> ${t.type})`).join(', ')}`);
      if (types.unresolved.length) console.log(`::warning::shows-write-guard: ${types.unresolved.length} listed show(s) have no type and nothing says which (validate-market-expansion will fail; set it by a fix plan): ${types.unresolved.map((t) => `${t.id} (${t.status})`).join(', ')}`);
      // A person's openingDate correction outlives every writer (BRO-4911).
      const restored = restoreHumanCorrectedOpeningDates(finalData.shows);
      if (restored.length) console.log(`::warning::shows-write-guard: kept human-corrected openingDate for ${restored.map((r) => `${r.id} (${r.from} -> ${r.to})`).join(', ')}`);
      // Rows this save adds or changes get their title artifacts repaired
      // (BRO-8054). After the type fill (a "(musical)" tail is the type hint
      // fillListedShowTypes reads, BRO-6268) and before the duplicate check
      // (a heal can make two rows share a title; see the undo below).
      let onDisk;
      const readBefore = () => (onDisk === undefined ? (onDisk = readOnDiskShows(guard.filePath)) : onDisk);
      const healed = healChangedTitles(finalData.shows, readBefore);
      if (healed.length) console.log(`shows-write-guard: healed title on ${healed.length} show(s): ${healed.map((h) => `${h.id} ("${h.from}" -> "${h.to}" [${h.steps.join(' + ')}])`).join('; ')}`);
      // Every importer compares with siblings here. A title match cannot safely overwrite the type:
      // the source-backed settler reads these even when a previous synopsis check said "stands" (BRO-10466).
      const typeMismatches = newSiblingTypeMismatches(readBefore(), finalData.shows);
      if (typeMismatches.length) console.log(`::warning::shows-write-guard: ${typeMismatches.length} new sibling type mismatch(es) await settle-show-types: ${typeMismatches.map(m => m.show.id).join(', ')}`);
      // A runtime over 3.5h is held for the model check (settle-long-runtimes.js), never published straight
      // from a scraper (BRO-9258: Rope was published as "5h"). Kill switch:
      // RUNTIME_CHECK_GUARD_DISABLED=true.
      const heldRuntimes = holdUncheckedLongRuntimes(finalData.shows, readBefore);
      if (heldRuntimes.length) console.log(`::warning::shows-write-guard: held ${heldRuntimes.length} runtime(s) over 3.5h for a check (set runtimeVerified by a fix plan to publish): ${heldRuntimes.map((h) => `${h.id} (${h.value}; kept ${h.kept || 'none'})`).join(', ')}`);
      // An IBDB production page belongs to one show (validate-data.js "Shared ibdbUrl", BRO-8228):
      // a row this save gives another row's ibdbUrl keeps its on-disk url instead. Rows the save did
      // not change are never rewritten. Kill switch: SHOWS_IBDB_SHARE_GUARD_DISABLED=true.
      const heldIbdb = holdNewlySharedIbdbUrls(finalData.shows, readBefore);
      if (heldIbdb.length) console.log(`::warning::shows-write-guard: kept the stored ibdbUrl on ${heldIbdb.length} show(s); the new url belongs to another show: ${heldIbdb.map((h) => `${h.id} (${h.value} held by ${h.heldBy}; kept ${h.kept || 'none'})`).join(', ')}`);
      // A row the prebuild duplicate gate would fail on never reaches disk
      // (BRO-6578: one census stub blocked every Vercel build for 3h). Only
      // pairs this save creates are refused; the lock is held, so the file
      // read here is the state being replaced.
      // Kill switch for a misfire: SHOWS_DUP_GUARD_DISABLED=true (the prebuild gate still runs).
      if (!allowDuplicates && process.env.SHOWS_DUP_GUARD_DISABLED !== 'true') {
        const findDuplicates = () => [
          ...newDuplicateFindings(readBefore, finalData.shows),
          // BRO-7080: title-fragment stubs the key rule never pairs.
          ...newRowFragmentFindings(readBefore, finalData.shows),
        ];
        let added = findDuplicates();
        const involved = new Set(added.flatMap((f) => [f.show && f.show.id, f.existing && f.existing.id]));
        const toUndo = healed.filter((h) => involved.has(h.id));
        if (toUndo.length) {
          // The heal may have created the pair. Keep the unhealed titles (only those rows) and let
          // validate-data / fix-show-titles.js flag them: an unrelated cron's save must not fail
          // because of a title repair it did not ask for.
          for (const h of toUndo.slice().reverse()) undoNormalizedTitle(finalData.shows.find((x) => x.id === h.id), h);
          console.log(`::warning::shows-write-guard: undid ${toUndo.length} title heal(s) because they created a duplicate row; titles left as written`);
          added = findDuplicates();
        }
        if (added.length) {
          throw new Error(`shows-write-guard: refusing to write ${added.length} new duplicate show row(s); the prebuild gate would fail the build:\n${added.map((f) => `  - ${formatFinding(f)}`).join('\n')}\nUse the existing row instead of adding one; for a genuinely distinct production list the other id in the row's distinctFrom.`);
        }
      }
      // A live show whose same-title, same-market production was itself a
      // revival, or ran 3+ years earlier, is a revival (BRO-7354,
      // revival-title-gap.js): set it here, at every writer's
      // save, instead of a daily sweep card per show. Kill switch:
      // REVIVAL_TITLE_GAP_DISABLED=true (the revival-unverified sweep still reports).
      // Last, so it reads the restored dates and healed titles it will save.
      if (process.env.REVIVAL_TITLE_GAP_DISABLED !== 'true') {
        const revived = resolveTitleGapRevivals(finalData.shows);
        if (revived.length) console.log(`${revived.length > 5 ? '::warning::' : ''}shows-write-guard: set isRevival on ${revived.length} show(s) from an earlier same-title production: ${revived.map((r) => `${r.id} (${r.rule}: after ${r.priorId}, ${r.gapYears}y)`).join(', ')}`);
      }
    },
  });

  // Dry-run ledger: one entry per saveShows() call that was swallowed.
  const suppressedWrites = [];

  /**
   * @param {object} data - The file's object, as returned by loadShows().
   * @param {object} [saveOptions]
   * @param {string} [saveOptions.reason] - Which validator/site is saving.
   *   Recorded on the dry-run ledger; never forwarded to the real write.
   * @param {boolean} [saveOptions.allowDuplicates] - Skip the duplicate-row
   *   refusal for this save (a deliberate distinct production). Never forwarded.
   * @param {boolean} [saveOptions.allowShrink] - Forwarded to the real write
   *   (see json-write-guard.js save()).
   */
  function saveShows(data, saveOptions = {}) {
    const { reason, allowDuplicates: allowDup, ...writeOptions } = saveOptions || {};
    if (!dryRun) {
      allowDuplicates = !!allowDup;
      try { return guard.save(data, writeOptions); } finally { allowDuplicates = false; }
    }
    const showCount = data && Array.isArray(data.shows) ? data.shows.length : null;
    const entry = { reason: reason || null, showCount, at: new Date().toISOString() };
    // Same heal as the real save, reported but not applied (BRO-8054).
    if (data && Array.isArray(data.shows)) {
      const healedTitles = healChangedTitles(data.shows, () => readOnDiskShows(guard.filePath), { dryRun: true });
      if (healedTitles.length) entry.titleHeals = healedTitles.map((h) => ({ id: h.id, from: h.from, to: h.to, steps: h.steps }));
    }
    // Same ibdbUrl hold as the real save (BRO-8228), reported on copies, never applied.
    if (data && Array.isArray(data.shows)) {
      const heldIbdb = holdNewlySharedIbdbUrls(data.shows.map((x) => (x && typeof x === 'object' ? { ...x } : x)), () => readOnDiskShows(guard.filePath));
      if (heldIbdb.length) entry.ibdbUrlHolds = heldIbdb;
    }
    if (!allowDup && process.env.SHOWS_DUP_GUARD_DISABLED !== 'true') {
      let onDisk;
      const readBefore = () => (onDisk === undefined ? (onDisk = readOnDiskShows(guard.filePath)) : onDisk);
      // Same two rules as the real save, so a clean dry run means a clean save.
      const added = [
        ...newDuplicateFindings(readBefore, data && data.shows),
        ...newRowFragmentFindings(readBefore, data && data.shows),
      ];
      if (added.length) {
        entry.wouldRefuse = true;
        entry.duplicates = added.map(formatFinding);
        console.warn(`shows-write-guard: dry run would refuse ${added.length} new duplicate show row(s):\n${entry.duplicates.map(f => `  - ${f}`).join('\n')}`);
      }
    }
    suppressedWrites.push(entry);
    return { wrote: false, dryRun: true, ...entry };
  }

  return {
    loadShows: guard.load,
    saveShows,
    showsPath: guard.filePath,
    lockDir: guard.lockDir,
    dryRun,
    suppressedWrites,
  };
}

/** Back-compat wrapper: old call signature was `mergeShows(snapshot, mutated, fresh)`. */
function mergeShows(snapshot, mutated, fresh) {
  return mergeArrayRecords(snapshot.shows, mutated.shows, fresh.shows, 'id');
}

const defaultGuard = createShowsWriteGuard(SHOWS_PATH);

module.exports = {
  SHOWS_PATH,
  loadShows: defaultGuard.loadShows,
  saveShows: defaultGuard.saveShows,
  // Exposed for tests:
  createShowsWriteGuard,
  mergeShows,
  stripStaleUpcomingTags,
  fillListedShowTypes,
  healChangedTitles,
  LOCK_DIR: defaultGuard.lockDir,
};
