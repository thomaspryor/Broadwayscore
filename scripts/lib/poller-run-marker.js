'use strict';
/**
 * Run-title grammar of opening-night-poller.yml (BRO-9020). One place, so no consumer re-parses it.
 *   Opening Night Poller[ [collect_existing]][ [<dispatch_marker>]] — <show|auto>
 * The markers sit BEFORE the em dash so every parser keyed on the trailing "— <show>" keeps working.
 * Markers never contain an em dash.
 */
const PREFIX = 'Opening Night Poller';
const SWEEP_TAG = '[collect_existing]';
const DASH = '—';

const titleOf = (run) => String((run && run.displayTitle) || '').trim();

/** A poller run for this show (any markers). */
function isPollerRunFor(run, showId) {
  const t = titleOf(run);
  return t.startsWith(PREFIX) && t.endsWith(` ${showId}`);
}

/** Exact-or-marked title of a dispatch aimed at showId (the watchdog's "did GitHub accept it" check). */
function isTargetedPollerTitle(title, showId) {
  return isPollerRunFor({ displayTitle: title }, showId) && String(title).includes(` ${DASH} `) && !isSweepRun({ displayTitle: title });
}

/** The post-lane sweep's runs carry collect_existing=true, which the run-name renders as a tag. */
function isSweepRun(run) { return titleOf(run).startsWith(PREFIX) && titleOf(run).includes(` ${SWEEP_TAG}`); }

/** Per-dispatch marker: letters, digits and hyphens only. */
function makeMarker(runId, iteration, n) { return `o${runId}-${iteration}-${n}`.replace(/[^A-Za-z0-9-]/g, ''); }

/**
 * The run THIS dispatcher started: oldest id > pre whose title carries [marker] and ends with "— suffix".
 * runs = [{databaseId, displayTitle}]. Returns the id or null. Pure.
 */
function pickOwnRun(runs, { pre = 0, marker, suffix }) {
  if (!marker) return null;
  const tag = ` [${marker}]`;
  const hits = (runs || [])
    .filter((r) => Number(r.databaseId) > Number(pre || 0))
    .filter((r) => titleOf(r).includes(tag) && titleOf(r).endsWith(`${DASH} ${suffix}`))
    .map((r) => Number(r.databaseId))
    .sort((a, b) => a - b);
  return hits.length ? hits[0] : null;
}

module.exports = { PREFIX, SWEEP_TAG, isPollerRunFor, isTargetedPollerTitle, isSweepRun, makeMarker, pickOwnRun };

if (require.main === module) {
  // CLI for the orchestrator's find_new_run: stdin = gh run list JSON; args: <pre> <marker> <suffix>
  const [pre, marker, suffix] = process.argv.slice(2);
  let raw = '';
  process.stdin.on('data', (c) => { raw += c; }).on('end', () => {
    let runs = [];
    try { runs = JSON.parse(raw); } catch { /* unreadable list: no pick */ }
    const id = pickOwnRun(runs, { pre, marker, suffix });
    if (id) console.log(id);
  });
}
