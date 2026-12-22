#!/usr/bin/env node
/**
 * build-weekly-extras.js (BRO-9305): Google search, ticket commission and
 * calendar notes for the Monday traffic email (scripts/lib/weekly-extras.js).
 * Never exits non-zero: a failed source is written as {error} and the email
 * names it, so this step can never stop the email.
 *
 * Usage: node scripts/build-weekly-extras.js --out=traffic-analysis/weekly-extras.json [--now=YYYY-MM-DD]
 */
const fs = require('fs');
const path = require('path');
require('./lib/cli-help').exitOnHelp(module);
require('./lib/load-env').loadEnv();
const { extrasMarkdown } = require('./lib/weekly-extras');
const { buildExtras } = require('./lib/weekly-extras-gather');

const args = Object.fromEntries(process.argv.slice(2).filter((a) => a.startsWith('--')).map((a) => { const [k, v] = a.slice(2).split('='); return [k, v ?? true]; }));

(async () => {
  const out = typeof args.out === 'string' ? args.out : 'traffic-analysis/weekly-extras.json';
  const now = typeof args.now === 'string' ? new Date(`${args.now}T12:00:00Z`) : new Date();
  // The bot devices the traffic report left out (stored and found this run), so both halves of the
  // email count the same visitors. Not there: the known list in posthog-query.js still applies.
  let bots = [];
  try { const raw = JSON.parse(fs.readFileSync(path.join(path.dirname(out), 'traffic-sources-raw.json'), 'utf8')); bots = [...((raw.history || {}).botFingerprints || []), ...(raw.detectedBots || [])]; } catch { console.error('[extras] no bot list from the traffic report; using the known list'); }
  let x;
  try { x = await buildExtras({ now, bots }); } catch (e) { x = { builtAt: new Date().toISOString(), search: { error: `the extras step crashed (${String(e.message).slice(0, 80)})` } }; }
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(x, null, 2));
  // Exit now: a query that ran past its limit must not hold the step (and the email) open.
  process.stdout.write(`${extrasMarkdown(x) || '(nothing to add)'}\n`, () => process.exit(0));
})();
