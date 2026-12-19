#!/usr/bin/env node
'use strict';
// BRO-9027: read-only. For each show id, runs scoreTimeColumnSection over its washingtonpost review texts and prints
// why the section was not isolated: the reason, the column's paragraph openers (80 chars) and which known show
// titles each paragraph names. Prints short openers only, never the review body, and only paragraphs that name a known show. Never writes.
// Cloud use: node scripts/cloud-run-script.js --review-texts scripts/lib/column-section-diagnose.js <showId...>
const fs = require('fs');
const path = require('path');
const { scoreTimeColumnSection, knownTitleVariants, flatSectionReport } = require('./column-section-extract');
const { normSectionText } = require('./multi-show-section-extract');
const { nearbyShowTitles } = require('./opening-night-lane/lane-guards');
const { exitFlushed } = require('./exit-flushed');

const ROOT = path.join(__dirname, '..', '..');
const TEXTS = process.env.REVIEW_TEXTS_DIR || path.join(ROOT, 'data', 'review-texts');
const SHOWS = process.env.SHOWS_PATH || path.join(ROOT, 'data', 'shows.json');

// Same matching as the scorer: normalized text and knownTitleVariants (colon tails count), whole-word.
function mentionsIn(para, titles) {
  const n = normSectionText(para);
  return titles.filter((t) => knownTitleVariants(t).some((v) => v && (` ${n} `).includes(` ${v} `)));
}

function diagnose(text, show, allShows) {
  const known = nearbyShowTitles(show, allShows, { raw: true });
  const paras = String(text || '').split(/\n+/).map((s) => s.trim()).filter(Boolean);
  const lines = paras.map((p, i) => ({
    i, words: (p.match(/\S+/g) || []).length, head: p.slice(0, 60).replace(/\s+/g, ' '),
    atOpening: mentionsIn(p.slice(0, 160), [show.title, ...known]),
    names: mentionsIn(p, [show.title, ...known]),
  }));
  return { paragraphs: paras.length, knownCount: known.length, flat: paras.length < 4 && String(text || '').length >= 1500, lines };
}

function main(argv) {
  const ids = argv.filter((a) => !a.startsWith('--'));
  if (!ids.length) { console.error('usage: column-section-diagnose.js <showId...>'); return 2; }
  if (!fs.existsSync(TEXTS)) { console.error(`ERROR: review texts dir not found: ${TEXTS}`); return 1; }
  const raw = JSON.parse(fs.readFileSync(SHOWS, 'utf8'));
  const allShows = Array.isArray(raw) ? raw : raw.shows || [];
  let bad = 0;
  for (const id of ids) {
    const show = allShows.find((s) => s && s.id === id);
    const dir = path.join(TEXTS, id);
    if (!show || !fs.existsSync(dir)) { console.log(`## ${id}: ${show ? 'no review-texts dir' : 'show not in shows.json'}`); bad++; continue; }
    // The outlet id in the file name varies (washington-post, wapo, ...), so match on the review URL host.
    const files = fs.readdirSync(dir).filter((x) => {
      if (!/\.json$/.test(x)) return false;
      try { return /(^|\.)washingtonpost\.com$/i.test(new URL(JSON.parse(fs.readFileSync(path.join(dir, x), 'utf8')).url).hostname); } catch { return false; }
    });
    if (!files.length) { console.log(`## ${id}: no washingtonpost rows`); bad++; continue; }
    for (const f of files) {
      let d;
      try { d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { console.log(`## ${id}/${f}: unreadable`); bad++; continue; }
      const text = d.fullText || '';
      const r = scoreTimeColumnSection({ url: d.url, text, show, allShows });
      console.log(`## ${id}/${f} title="${show.title}" chars=${text.length} => ${r.isolated ? 'isolated' : r.reason}`);
      const dg = diagnose(text, show, allShows);
      console.log(`   paragraphs=${dg.paragraphs} flatSinglePath=${dg.flat} nearbyKnownTitles=${dg.knownCount}`);
      if (dg.flat) {
        const rep = flatSectionReport(text, show.title, { knownTitles: nearbyShowTitles(show, allShows, { raw: true }) });
        console.log(`   flat: footers=${rep.footers} targetVariants=${JSON.stringify(rep.targetVariants)}`);
        rep.sections.forEach((sc, i) => console.log(`   sec${i} codes=${sc.headCodes} introLen=${sc.introLen} introKeys=${JSON.stringify(sc.introKeys)} w=${sc.words} window=${JSON.stringify(sc.window)} counts=${JSON.stringify(sc.counts)} targetAt=${JSON.stringify(sc.targetAt)} q1=${JSON.stringify(sc.firstQuoted)} oneWordQ=${sc.quotedOneWordAt} snip=${JSON.stringify(sc.snippet)} :: ${sc.head}`));
      }
      for (const l of dg.lines) if (l.names.length) console.log(`   [${l.i}] w=${l.words} opener=${JSON.stringify(l.atOpening)} names=${JSON.stringify(l.names)} :: ${l.head}`);
    }
  }
  return bad ? 1 : 0;
}

if (require.main === module) exitFlushed(main(process.argv.slice(2)));
module.exports = { diagnose };
