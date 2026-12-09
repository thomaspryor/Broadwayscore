#!/usr/bin/env node
// BRO-9027 read-only: why scoreTimeColumnSection refuses a stored column. Titles, offsets, counts only.
// Usage: node scripts/diagnose-column-sections.js --shows=id1,id2 [--outlet=washingtonpost]
'use strict';
const fs = require('fs'); const path = require('path');
const { scoreTimeColumnSection, knownTitleVariants } = require('./lib/column-section-extract');
const { normSectionText: norm } = require('./lib/multi-show-section-extract');
const lane = require('./lib/opening-night-lane/lane-guards');
const arg = (n, d = '') => (process.argv.find((a) => a.startsWith(`--${n}=`)) || `--${n}=${d}`).slice(n.length + 3);
const root = path.join(__dirname, '..'); const dirs = process.env.REVIEW_TEXTS_DIR || path.join(root, 'data', 'review-texts');
const raw = JSON.parse(fs.readFileSync(path.join(root, 'data', 'shows.json'), 'utf8')); const ALL = raw.shows || raw;
const out = arg('shows').split(',').filter(Boolean).map((id) => {
  const show = ALL.find((s) => s.id === id); const d = path.join(dirs, id);
  if (!show || !fs.existsSync(d)) return { id, error: 'missing show or texts' };
  const known = lane.nearbyShowTitles(show, ALL, { raw: true });
  const rows = fs.readdirSync(d).filter((f) => f.startsWith(`${arg('outlet', 'washingtonpost')}--`) && f.endsWith('.json')).map((f) => {
    const j = JSON.parse(fs.readFileSync(path.join(d, f), 'utf8')); const text = j.fullText || '';
    const res = scoreTimeColumnSection({ url: j.url, text, show, allShows: ALL });
    const paras = text.split(/\n+/).map((s) => s.trim()).filter(Boolean).map((s, i) => ({ i, w: s.split(/\s+/).length, n: norm(s) }));
    const hits = (t) => knownTitleVariants(t).map((v) => paras.filter((p) => ` ${p.n} `.includes(` ${v} `)).map((p) => `${p.i}@${` ${p.n} `.indexOf(` ${v} `)}/${p.w}w`).join(',')).filter(Boolean);
    return { f, chars: text.length, nl: paras.length, res: res.isolated ? { ok: res.text.length, sec: res.sectionCount } : res, target: hits(show.title), others: known.map((t) => [t, hits(t)]).filter((x) => x[1].length) };
  });
  return { id, title: show.title, known, rows };
});
console.log(JSON.stringify(out, null, 1));
