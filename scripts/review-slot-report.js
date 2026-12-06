#!/usr/bin/env node
'use strict';
// Read-only: metadata (never text) of the review files in a show folder whose
// filename, url or critic contains --match. For cloud triage via
// cloud-run-script.js --review-texts (BRO-8504). Usage: --show=ID [--match=text]
const fs = require('fs');
const path = require('path');
const arg = (n) => (process.argv.find((a) => a.startsWith(`--${n}=`)) || '').slice(n.length + 3);
const show = arg('show');
const match = arg('match').toLowerCase();
const terms = arg('terms').split(',').map((t) => t.trim().toLowerCase()).filter(Boolean); // counts only, never text
if (!show) { console.error('Usage: node scripts/review-slot-report.js --show=ID [--match=text]'); process.exit(2); }
const dir = path.join(process.env.REVIEW_TEXTS_DIR || path.join(__dirname, '..', 'data', 'review-texts'), show);
if (!fs.existsSync(dir)) { console.log(`no folder ${dir}`); process.exit(0); }
const ALL = process.argv.includes('--all-meta'); // every scalar field except the text, values capped at 160 chars
const KEYS = ['outletId', 'criticName', 'url', 'publishDate', 'wrongProduction', 'wrongShow', 'wrongAttribution', 'duplicateOf', 'rejectionReason', 'isNonReview', 'isRoundupArticle', 'nonReviewManualClear', 'wrongProductionManualClear', 'showId', 'contentTier', 'ingestSource'];
for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json')).sort()) {
  let d; try { d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { console.log(`${f}: unreadable`); continue; }
  if (match && !`${f} ${d.url || ''} ${d.criticName || ''}`.toLowerCase().includes(match)) continue;
  const o = {};
  if (ALL) { for (const [k, v] of Object.entries(d)) if (!/text|body|excerpt|summary|quote/i.test(k) && v != null && v !== false && ['string', 'number', 'boolean'].includes(typeof v)) o[k] = typeof v === 'string' ? v.slice(0, 160) : v; }
  else for (const k of KEYS) if (d[k] != null && d[k] !== false) o[k] = d[k];
  o.textChars = typeof d.fullText === 'string' ? d.fullText.length : 0;
  if (terms.length) { const t = String(d.fullText || '').toLowerCase(); o.termCounts = Object.fromEntries(terms.map((x) => [x, t.split(x).length - 1])); }
  console.log(`${f}: ${JSON.stringify(o)}`);
}
