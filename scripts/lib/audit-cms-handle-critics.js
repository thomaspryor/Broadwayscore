#!/usr/bin/env node
/**
 * Read-only scan for CMS account handles stored as critic names (BRO-5317):
 * "Sam - Admin", "Ri-admin", "Vivantadmin", "OperaWireAdmin2". Walks every show
 * directory under the review-texts corpus (including _pending) and lists each
 * file whose criticName matches CMS_ADMIN_HANDLE_RE, with its flags, so a fix
 * plan can be written per outlet.
 *
 * Usage:
 *   node scripts/lib/audit-cms-handle-critics.js             # report, exit 0
 *   node scripts/lib/audit-cms-handle-critics.js --max=N     # exit 1 when live (non-_pending, not excluded) rows > N
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { CMS_ADMIN_HANDLE_RE } = require('./byline-recovery');
const { resolveReviewTextsDir } = require('./review-texts-dir');
const { isReviewTextFile } = require('./review-text-sidecars');

const EXCLUDE_FLAGS = ['wrongProduction', 'wrongShow', 'isRoundupArticle', 'unverifiableWebSearchRow'];

function walk(dir, rel, out) {
  let names;
  try { names = fs.readdirSync(dir); } catch (e) { out.errors.push(`${rel || '.'}: ${e.code}`); return; }
  for (const name of names) {
    if (name === '.git' || name === 'node_modules') continue;
    const full = path.join(dir, name);
    let st;
    try { st = fs.lstatSync(full); } catch (e) { out.errors.push(`${rel ? rel + '/' : ''}${name}: ${e.code}`); continue; }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) walk(full, rel ? `${rel}/${name}` : name, out);
    else if (isReviewTextFile(name)) out.files.push([rel ? `${rel}/${name}` : name, full]);
  }
}

function scan(dir) {
  const rows = [];
  const acc = { files: [], errors: [] };
  walk(dir, '', acc);
  const files = acc.files;
  const errors = acc.errors;
  for (const [rel, full] of files) {
    let j;
    try { j = JSON.parse(fs.readFileSync(full, 'utf8')); } catch (e) { errors.push(`${rel}: ${e.code || 'bad JSON'}`); continue; }
    const name = j && typeof j.criticName === 'string' ? j.criticName.trim() : '';
    if (!name || !CMS_ADMIN_HANDLE_RE.test(name)) continue;
    rows.push({
      file: rel,
      pending: rel.startsWith('_pending/'),
      live: /^[^_\/][^/]*\/[^/]+$/.test(rel), // <show>/<file>; deeper or _-prefixed paths never reach the site
      criticName: name,
      prior: j._priorCriticName || null,
      outlet: j.outlet || j.outletId || null,
      url: j.url || null,
      excluded: EXCLUDE_FLAGS.filter(k => j[k] && !j[`${k}ManualClear`]),
      textLen: (j.fullText || '').length,
    });
  }
  return { rows, total: files.length, errors };
}

function main() {
  const args = process.argv.slice(2);
  const maxArg = args.find(a => a === '--max' || a.startsWith('--max='));
  if (maxArg && !/^--max=\d+$/.test(maxArg)) { console.error(`Invalid ${maxArg} (use --max=N)`); process.exit(2); }
  const dir = resolveReviewTextsDir();
  if (!dir || !fs.existsSync(dir)) { console.error('no review-texts corpus'); process.exit(2); }
  console.log(`corpus: ${dir}`);
  const { rows, total, errors } = scan(dir);
  if (total < 1000) { console.error(`corpus too small (${total} files)`); process.exit(2); }
  for (const r of rows) {
    console.log(`${r.pending ? 'PENDING' : r.live ? 'LIVE   ' : 'OTHER  '} ${r.file} | ${r.criticName} | prior=${r.prior || '-'} | ${r.outlet || '-'} | excl=${r.excluded.join(',') || '-'} | len=${r.textLen} | ${r.url || '-'}`);
  }
  const live = rows.filter(r => r.live && !r.excluded.length);
  console.log(`\n${rows.length} admin-handle rows in ${total} files; ${live.length} live and not excluded; ${rows.filter(r => r.pending).length} pending.`);
  if (errors.length) { console.error(`${errors.length} unreadable file(s), the count above may be low:\n${errors.slice(0, 20).join('\n')}`); process.exit(2); }
  if (maxArg) process.exit(live.length > Number(maxArg.slice(6)) ? 1 : 0);
}

if (require.main === module) main();
module.exports = { scan };
