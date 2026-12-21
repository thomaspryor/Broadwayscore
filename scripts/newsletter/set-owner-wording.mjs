// Store the owner's wording for an unsent weekly newsletter draft (BRO-9699).
// NEVER SENDS and makes no network call: it only edits the issue entry in
// data/newsletter-state.json. generate.mjs then puts the words in the draft on
// this run and every later run for the issue (scripts/lib/newsletter-owner-wording.js).
//
// Normally run by newsletter-draft-refresh.yml when it is dispatched with
// subject / preheader / lede inputs (one run, about 5 minutes, no land):
//   gh api -X POST repos/thomaspryor/Broadwayscore/actions/workflows/newsletter-draft-refresh.yml/dispatches \
//     -f ref=main -f 'inputs[edition]=broadway' -f 'inputs[subject]=New subject here'
//
// Usage:
//   node scripts/newsletter/set-owner-wording.mjs <weekStart> --edition=broadway|west-end \
//     [--subject="..."] [--preheader="..."] [--lede="..."]
//   node scripts/newsletter/set-owner-wording.mjs <weekStart> --edition=... --applied
// Values can also come from OWNER_WORDING_SUBJECT / OWNER_WORDING_PREHEADER /
// OWNER_WORDING_LEDE (the workflow passes them that way, never through a shell
// string). A value of "(clear)" removes that field's stored wording.
// --applied: the draft PATCH succeeded; the request is no longer newer than a
// subject typed in Resend (clears `pending`).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(__dirname, '..', '..');
const require_ = createRequire(import.meta.url);
const { setOwnerWording, markOwnerWordingApplied } = require_('../lib/newsletter-owner-wording.js');

const argv = process.argv.slice(2);
const weekStart = argv.find((a) => !a.startsWith('--'));
const flags = {};
for (const a of argv.filter((x) => x.startsWith('--'))) {
  const eq = a.indexOf('=');
  if (eq === -1) flags[a.slice(2)] = true; else flags[a.slice(2, eq)] = a.slice(eq + 1);
}
const edition = String(flags.edition || process.env.NEWSLETTER_EDITION || '').trim();

// Same tmpdir fence as generate.mjs: only a sandbox path overrides the ledger.
let statePath = path.join(repo, 'data/newsletter-state.json');
const override = (process.env.NEWSLETTER_STATE_PATH || '').trim();
if (override) {
  const resolved = path.resolve(override);
  const roots = [os.tmpdir()];
  try { roots.push(fs.realpathSync(os.tmpdir())); } catch { /* raw root only */ }
  if (roots.some((r) => resolved.startsWith(r + path.sep))) statePath = resolved;
  else console.error(`ignoring NEWSLETTER_STATE_PATH=${override} (only a path under ${os.tmpdir()} is honoured)`);
}

function fail(msg) {
  console.error(`set-owner-wording: ${msg}`);
  process.exit(1);
}

let state;
try { state = JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch (e) { fail(`cannot read ${statePath}: ${e.message}`); }

if (flags.applied) {
  let changed;
  try { changed = markOwnerWordingApplied(state, weekStart, edition); } catch (e) { fail(e.message); }
  if (changed) fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n');
  console.log(changed ? `owner wording for ${edition} ${weekStart} marked applied` : 'nothing pending');
} else {
  const pick = (f, env) => (flags[f] !== undefined && flags[f] !== true ? flags[f] : process.env[env]);
  let res;
  try {
    res = setOwnerWording(state, {
      weekStart, edition,
      subject: pick('subject', 'OWNER_WORDING_SUBJECT'),
      preheader: pick('preheader', 'OWNER_WORDING_PREHEADER'),
      lede: pick('lede', 'OWNER_WORDING_LEDE'),
    });
  } catch (e) { fail(e.message); }
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n');
  const ow = res.issue.ownerWording;
  for (const f of res.changed) console.log(`${f}: ${ow[f]}`);
  for (const f of res.cleared) console.log(`${f}: (cleared, back to the generated wording)`);
}
