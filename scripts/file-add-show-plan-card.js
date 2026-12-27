#!/usr/bin/env node
/**
 * file-add-show-plan-card.js (BRO-9062)
 *
 * add-requested-show.js exits 3 when it built a ready add-show plan from
 * Playbill. In CI that used to turn the job red with the plan only in the job
 * summary. add-requested-show.yml now runs this on rc=3: it files ONE Linear
 * card carrying the plan JSON and the new-fix-plan.js command, so the plan
 * reaches the board instead of a generic red run.
 *
 * Usage: node scripts/file-add-show-plan-card.js <actions.json> [--title="request text"]
 * Exit 0: card filed, or an open card already exists for this show id.
 * Exit 1: could not file (workflow stays red, plan stays in the job summary).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const FENCE = '```';

/** One bounded line: request text is untrusted user input and must not add lines (e.g. a fake VERIFY:) to the card. */
function oneLine(v) { return String(v || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 120); }
const shq = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;

/** PURE. The card title/notes for one add-show action. Show id is in the title so
 *  two requests for different shows never collide in linear-brain's dedupe. */
function buildCard({ action, requestTitle, runUrl, actionsFile }) {
  const show = action.show || {};
  const id = show.id;
  if (!id) throw new Error('action has no show.id');
  const date = show.openingDate || show.previewsStartDate || 'date unknown';
  const name = oneLine(show.title || requestTitle || id);
  const title = `Add-show plan ready: ${id} (${name})`;
  const summary = `Add ${name} (${show.category}, ${date}) requested through feedback`;
  requestTitle = oneLine(requestTitle);
  const body = JSON.stringify([action], null, 2);
  const notes = [
    `A user requested "${requestTitle || show.title}". add-requested-show.js found no roundup, read the Playbill /production/ page and built this ready add-show action (BRO-5678). Nothing was written to shows.json.`,
    runUrl ? `Run: ${runUrl}` : null,
    '',
    '## What to do',
    '1. Save the JSON below to a scratch file (the runner file is gone).',
    `2. node scripts/new-fix-plan.js --id=bro-N --summary=${shq(summary)} --actions=<that file>`,
    '3. Land the plan, then dispatch execute-approved-fix.yml (CLOUD.md approved-fix plans).',
    `Done when ${id} is in data/shows.json on main.`,
    // Not validate-show-venue.js: it reads Playbill, which the Done gate's sandbox refuses (BRO-9661).
    `VERIFY: node scripts/lib/verify-data-backfill.js --show=${id}`,
    '',
    '## Plan action',
    FENCE + 'json',
    body,
    FENCE,
    actionsFile ? `(runner file: ${path.basename(actionsFile)})` : null,
  ].filter((l) => l !== null).join('\n');
  return { title, notes, id };
}

/** Run linear-brain create. Returns 0 when filed or already open (exit 8), else 1. */
function fileCard(card, { run = spawnSync, log = console.log } = {}) {
  const r = run(process.execPath, [
    path.join(__dirname, 'linear-brain.js'), 'create', card.title,
    '--dispatch', '--source', 'add-requested-show', '--model', 'sonnet', '--notes', card.notes,
  ], { encoding: 'utf8', env: process.env });
  if (r.error) log(`could not run linear-brain.js: ${r.error.message}`);
  if (r.stdout) log(r.stdout);
  if (r.stderr) log(r.stderr);
  if (r.status === 0) return 0;
  // ALREADY-OPEN: an open card already carries a plan for this show id (the title holds the id).
  if (r.status === 8) { log(`An open card already exists for ${card.id}; not filing a second.`); return 0; }
  return 1;
}

function main() {
  const file = process.argv[2];
  const tArg = process.argv.find((a) => a.startsWith('--title='));
  if (!file || !fs.existsSync(file)) { console.error(`actions file not found: ${file}`); process.exit(1); }
  const actions = JSON.parse(fs.readFileSync(file, 'utf8'));
  const runUrl = process.env.GITHUB_SERVER_URL && process.env.GITHUB_RUN_ID
    ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` : '';
  const list = Array.isArray(actions) ? actions : (actions.actions || (actions.plan && actions.plan.actions) || []);
  const card = buildCard({ action: list[0], requestTitle: tArg ? tArg.slice(8) : '', runUrl, actionsFile: file });
  // --dry-run: print the card that would be filed, file nothing (BRO-9062 live check).
  if (process.argv.includes('--dry-run')) { console.log(`DRY RUN: would file "${card.title}"\n${card.notes}`); process.exit(0); }
  process.exit(fileCard(card));
}

if (require.main === module) main();
module.exports = { buildCard, fileCard, oneLine };
