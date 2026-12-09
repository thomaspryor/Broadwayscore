#!/usr/bin/env node
/**
 * Read-only scan for CMS account handles stored as critic names (BRO-5317):
 * "Sam - Admin", "Ri-admin", "Vivantadmin", "OperaWireAdmin2". Walks every show
 * directory under the review-texts corpus (including _pending) and lists each
 * file whose criticName matches CMS_ADMIN_HANDLE_RE, with its flags, so a fix
 * plan can be written per outlet.
 *
 * Usage:
 *   node scripts/audit-cms-handle-critics.js             # report, exit 0
 *   node scripts/audit-cms-handle-critics.js --max=N     # exit 1 when live (non-_pending, not excluded) rows > N
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { CMS_ADMIN_HANDLE_RE } = require('./lib/byline-recovery');
const { resolveReviewTextsDir } = require('./lib/review-texts-dir');

const EXCLUDE_FLAGS = ['wrongProduction', 'wrongShow', 'isRoundupArticle', 'unverifiableWebSearchRow'];

function scan(dir) {
  const rows = [];
  let total = 0;
  for (const show of fs.readdirSync(dir)) {
    const showDir = path.join(dir, show);
    let st;
    try { st = fs.statSync(showDir); } catch { continue; }
    if (!st.isDirectory()) continue;
    for (const f of fs.readdirSync(showDir)) {
      if (!f.endsWith('.json') || f === 'failed-fetches.json') continue;
      total++;
      let j;
      try { j = JSON.parse(fs.readFileSync(path.join(showDir, f), 'utf8')); } catch { continue; }
      const name = j && typeof j.criticName === 'string' ? j.criticName.trim() : '';
      if (!name || !CMS_ADMIN_HANDLE_RE.test(name)) continue;
      const excluded = EXCLUDE_FLAGS.filter(k => j[k]);
      rows.push({
        file: `${show}/${f}`,
        pending: show === '_pending',
        criticName: name,
        prior: j._priorCriticName || null,
        outlet: j.outlet || j.outletId || null,
        url: j.url || null,
        excluded,
        textLen: (j.fullText || '').length,
      });
    }
  }
  return { rows, total };
}

function main() {
  const maxArg = process.argv.slice(2).find(a => a.startsWith('--max='));
  const dir = resolveReviewTextsDir();
  if (!dir || !fs.existsSync(dir)) { console.error('no review-texts corpus'); process.exit(2); }
  const { rows, total } = scan(dir);
  if (total < 1000) { console.error(`corpus too small (${total} files)`); process.exit(2); }
  for (const r of rows) {
    console.log(`${r.pending ? 'PENDING' : 'LIVE   '} ${r.file} | ${r.criticName} | prior=${r.prior || '-'} | ${r.outlet || '-'} | excl=${r.excluded.join(',') || '-'} | len=${r.textLen} | ${r.url || '-'}`);
  }
  const live = rows.filter(r => !r.pending && !r.excluded.length);
  console.log(`\n${rows.length} admin-handle rows in ${total} files; ${live.length} live and not excluded; ${rows.filter(r => r.pending).length} pending.`);
  if (maxArg) process.exit(live.length > Number(maxArg.slice(6)) ? 1 : 0);
}

if (require.main === module) main();
module.exports = { scan };
