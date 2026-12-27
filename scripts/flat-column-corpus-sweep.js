#!/usr/bin/env node
'use strict';
// BRO-9027: read-only. Runs scoreTimeColumnSection over EVERY stored Washington Post text that takes the flat
// (single-line) column path and prints one line per file: "<showId>/<file> <isolated|reason> words=N". With
// --baseline=<git sha> it also loads the extractor as it was at that commit (written beside it as a throwaway copy)
// and prints "old=... new=..." plus a CHANGED line for every file whose outcome differs, so one run shows what an
// extractor change did to the whole corpus. It never prints review text and never writes review data.
// Cloud use: node scripts/cloud-run-script.js --review-texts --timeout=30 scripts/flat-column-corpus-sweep.js --baseline=<sha>
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { scoreTimeColumnSection } = require('./lib/column-section-extract');
const { exitFlushed } = require('./lib/exit-flushed');

const ROOT = path.join(__dirname, '..');
const TEXTS = process.env.REVIEW_TEXTS_DIR || path.join(ROOT, 'data', 'review-texts');
const SHOWS = process.env.SHOWS_PATH || path.join(ROOT, 'data', 'shows.json');

function loadBaseline(sha) {
  if (!/^[0-9a-f]{7,40}$/i.test(sha)) throw new Error(`--baseline must be a git sha, got "${sha}"`);
  const show = () => execFileSync('git', ['show', `${sha}:scripts/lib/column-section-extract.js`], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 24, stdio: ['ignore', 'pipe', 'pipe'] });
  let src;
  try { src = show(); } catch (e) {
    // Shallow checkout (cloud-run-script runner): the sha is not in the clone yet. Fetch it by sha, then retry once.
    // GitHub only serves full 40-char shas by name; an abbreviated sha falls back to deepening main's history.
    try { execFileSync('git', ['fetch', '--quiet', '--depth=1', 'origin', sha], { cwd: ROOT, stdio: 'ignore' }); }
    catch (_) { execFileSync('git', ['fetch', '--quiet', '--depth=1000', 'origin', 'main'], { cwd: ROOT, stdio: 'ignore' }); }
    src = show();
  }
  const tmp = path.join(__dirname, 'lib', `.baseline-column-section-extract-${process.pid}.js`);
  fs.writeFileSync(tmp, src);
  try { return require(tmp).scoreTimeColumnSection; } finally { fs.unlinkSync(tmp); }
}

function summarize(r) {
  return r.isolated ? { out: 'isolated', words: (r.text.match(/\S+/g) || []).length } : { out: r.reason, words: 0 };
}

function main(argv) {
  if (argv.includes('--help') || argv.includes('-h')) { console.log('Usage: node scripts/flat-column-corpus-sweep.js [--baseline=<git sha>]  (read-only; needs data/review-texts)'); return 0; }
  const baseArg = (argv.find((a) => a.startsWith('--baseline=')) || '').slice('--baseline='.length);
  const baselineScore = baseArg ? loadBaseline(baseArg) : null;
  if (!fs.existsSync(TEXTS)) { console.error(`ERROR: review texts dir not found: ${TEXTS}`); return 1; }
  const raw = JSON.parse(fs.readFileSync(SHOWS, 'utf8'));
  const allShows = Array.isArray(raw) ? raw : raw.shows || [];
  const tally = {}; let changes = 0;
  for (const show of allShows) {
    const dir = path.join(TEXTS, show.id);
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir).filter((x) => /\.json$/.test(x))) {
      let d;
      try { d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
      let host = '';
      try { host = new URL(d.url).hostname; } catch { continue; }
      if (!/(^|\.)washingtonpost\.com$/i.test(host)) continue;
      const text = String(d.fullText || '');
      const paras = text.split(/\n+/).map((s) => s.trim()).filter(Boolean);
      if (paras.length >= 4 || text.length < 1500) continue; // not the flat path
      const { out, words } = summarize(scoreTimeColumnSection({ url: d.url, text, show, allShows }));
      tally[out] = (tally[out] || 0) + 1;
      if (!baselineScore) { console.log(`${show.id}/${f} ${out} words=${words}`); continue; }
      const old = summarize(baselineScore({ url: d.url, text, show, allShows }));
      const changed = old.out !== out || old.words !== words;
      if (changed) changes++;
      console.log(`${changed ? 'CHANGED ' : ''}${show.id}/${f} old=${old.out}/${old.words} new=${out}/${words}`);
    }
  }
  console.log(`SUMMARY ${JSON.stringify(tally)} changed=${changes}`);
  return 0;
}
exitFlushed(main(process.argv.slice(2)));
