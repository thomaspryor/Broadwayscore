#!/usr/bin/env node
// Try the AI subject writer on a real week WITHOUT touching any Resend draft
// or the committed issue ledger (BRO-7168). Runs generate.mjs per edition into
// a temp dir with a temp copy of newsletter-state.json, then prints what the
// writer chose, the runners-up, the opening paragraph and the writer's log.
//
//   node scripts/cloud-run-script.js scripts/newsletter/ai-subject-dry-run.mjs 2026-11-02
//
// --ab (BRO-8561): run each edition twice, with and without the owner's recent
// draft-vs-sent edits as style examples (NEWSLETTER_OWNER_EDITS_DISABLED=1).
//   node scripts/cloud-run-script.js scripts/newsletter/ai-subject-dry-run.mjs 2026-11-30 --ab
//
// Needs ANTHROPIC_API_KEY and OPENAI_API_KEY (run-script.yml has both).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const week = process.argv[2];
if (!/^\d{4}-\d{2}-\d{2}$/.test(week || '')) { console.error('usage: ai-subject-dry-run.mjs <weekStart YYYY-MM-DD> [broadway|west-end]'); process.exit(2); }
const _args = process.argv.slice(3);
const AB = _args.includes('--ab');
const _ed = _args.find(a => !a.startsWith('--'));
const editions = _ed ? [_ed] : ['broadway', 'west-end'];
const arms = AB ? [['owner edits ON', ''], ['owner edits OFF', '1']] : [[null, process.env.NEWSLETTER_OWNER_EDITS_DISABLED || '']];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-subject-'));
const state = path.join(tmp, 'state.json');
try { fs.copyFileSync(path.join(repo, 'data/newsletter-state.json'), state); } catch { fs.writeFileSync(state, '{"issues":[]}'); }

for (const edition of editions) for (const [armName, editsOff] of arms) {
  const out = path.join(tmp, `${edition}${armName ? '-' + (editsOff ? 'off' : 'on') : ''}`);
  fs.mkdirSync(out);
  // Each arm gets its own copy of the ledger so the first run's writes can't feed the second.
  const armState = path.join(out, 'state.json');
  // Drop this week's cached AI copy so every arm actually runs the writer
  // (generate.mjs reuses a cached subject before reading the A/B switch).
  const _st = JSON.parse(fs.readFileSync(state, 'utf8'));
  for (const i of _st.issues || []) if (i && i.weekStart === week && (i.edition || 'broadway') === edition) delete i.ai;
  fs.writeFileSync(armState, JSON.stringify(_st));
  // No RESEND key: the writer can't see or touch drafts; recent subjects come from the ledger.
  const r = spawnSync('node', [path.join(repo, 'scripts/newsletter/generate.mjs'), week], {
    cwd: repo, encoding: 'utf8', timeout: 10 * 60 * 1000,
    env: { ...process.env, NEWSLETTER_EDITION: edition, NEWSLETTER_OUT_DIR: out, NEWSLETTER_STATE_PATH: armState, RESEND_API_KEY: '', NEWSLETTER_OWNER_EDITS_DISABLED: editsOff },
  });
  console.log(`\n===== ${edition} · week of ${week}${armName ? ` · ${armName}` : ''} =====`);
  for (const l of (r.stderr || '').split('\n')) if (/subject|AI |owner's recent edits/.test(l)) console.log(l);
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(out, `A-${week}.meta.json`), 'utf8'));
    console.log(`WRITER: ${JSON.stringify(meta.subjectWriter)}`);
    console.log(`SUBJECT: ${meta.subject}`);
    for (const a of meta.subjectAlternates || []) console.log(`  ALT (${a.angle}): ${a.subject} | ${a.preheader}`);
    console.log(`OPENING: ${String(meta.lede || '').replace(/<[^>]+>/g, '')}`);
  } catch (e) { console.log(`no meta: ${e.message}; exit ${r.status}`); }
}
fs.rmSync(tmp, { recursive: true, force: true });
