#!/usr/bin/env node
/**
 * check-creative-credits.js — read-only acceptance check for a show's
 * creativeTeam in data/shows.json (BRO-9119: Just in Time credited Violet's
 * writers, invented by the pre-2026-05-26 LLM fallback in auto-fix-show-data.js).
 *
 * Usage:
 *   node scripts/check-creative-credits.js --show=ID [--absent=name,name] [--present=name,name]
 *
 * Names are matched case-insensitively against creativeTeam[].name, with
 * hyphens standing for spaces (jeanine-tesori matches "Jeanine Tesori"), so
 * the command stays a single safe-form token per flag.
 * Exit: 0 when every --absent name is missing and every --present name is
 * credited; 1 otherwise; 2 on bad usage or an unknown show id.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { hasHelpFlag } = require('./lib/cli-help.js');

const USAGE = 'Usage: node scripts/check-creative-credits.js --show=ID [--absent=name,name] [--present=name,name]';

/** 'jeanine-tesori' -> 'jeanine tesori' */
function normName(s) {
  return String(s || '').toLowerCase().replace(/[-_.]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * @param {object} show - a shows.json entry
 * @param {{absent?: string[], present?: string[]}} want
 * @returns {{ok: boolean, problems: string[]}}
 */
function checkCredits(show, { absent = [], present = [] } = {}) {
  const names = new Set((Array.isArray(show && show.creativeTeam) ? show.creativeTeam : []).map((m) => normName(m && m.name)));
  const problems = [];
  for (const n of absent) if (names.has(normName(n))) problems.push(`still credited: ${normName(n)}`);
  for (const n of present) if (!names.has(normName(n))) problems.push(`not credited: ${normName(n)}`);
  return { ok: problems.length === 0, problems };
}

function main(argv) {
  if (hasHelpFlag(argv)) { console.log(USAGE); return 0; }
  const get = (k) => { const a = argv.find((x) => x.startsWith(`--${k}=`)); return a ? a.slice(k.length + 3) : null; };
  const list = (k) => (get(k) || '').split(',').map((s) => s.trim()).filter(Boolean);
  const showId = get('show');
  const want = { absent: list('absent'), present: list('present') };
  if (!showId || (want.absent.length + want.present.length) === 0) { console.error(USAGE); return 2; }
  const raw = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'shows.json'), 'utf8'));
  const shows = Array.isArray(raw) ? raw : (raw.shows || Object.values(raw));
  const show = shows.find((s) => s && s.id === showId);
  if (!show) { console.error(`unknown show id: ${showId}`); return 2; }
  const { ok, problems } = checkCredits(show, want);
  console.log(ok ? `PASS ${showId}: creative credits as expected` : `FAIL ${showId}: ${problems.join('; ')}`);
  return ok ? 0 : 1;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { checkCredits, normName };
