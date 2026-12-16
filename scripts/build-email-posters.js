#!/usr/bin/env node
// shared-art-guard-ok: writes email crops derived from each show's own poster (BRO-9344)
/**
 * Write a 2:3 email crop (<show>/email/poster-<source md5>.jpg) for every show whose
 * poster is not already 2:3, so every email tile has the same shape
 * (BRO-9344; see scripts/lib/email-poster.js).
 *
 *   node scripts/build-email-posters.js              # write missing/stale crops
 *   node scripts/build-email-posters.js --show=ID    # one show
 *   node scripts/build-email-posters.js --check      # list shows needing a crop, exit 1 if any
 *   node scripts/build-email-posters.js --square     # square crops for money-email shows (commercial.json)
 *                                                      whose thumbnail is not square (owner 2026-12-16)
 */
const fs = require('fs');
const path = require('path');
const { writeEmailPoster, writeEmailSquare, sourceImagePath, currentCropAbs, isTwoByThree } = require('./lib/email-poster');

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage: node scripts/build-email-posters.js [--show=ID] [--check] [--square]');
    return;
  }
  const raw = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'shows.json'), 'utf8'));
  let shows = Array.isArray(raw) ? raw : raw.shows;
  const one = (args.find(a => a.startsWith('--show=')) || '').split('=')[1];
  if (one) shows = shows.filter(s => s.id === one);

  if (args.includes('--check')) {
    const sharp = require('sharp');
    const missing = [];
    for (const s of shows) {
      const src = sourceImagePath(s);
      if (!src || /^https?:/.test(src)) continue;
      const abs = path.join(__dirname, '..', 'public', src.replace(/^\//, '').split('?')[0]);
      if (!fs.existsSync(abs)) continue;
      let m; try { m = await sharp(abs).metadata(); } catch { continue; }
      const [w, h] = (m.orientation || 1) >= 5 ? [m.height, m.width] : [m.width, m.height];
      if (!isTwoByThree(w, h) && !currentCropAbs(s)) missing.push(s.id);
    }
    console.log(`${missing.length} show(s) need an email poster crop${missing.length ? ': ' + missing.slice(0, 20).join(', ') : ''}`);
    if (missing.length) { console.log('Fix: node scripts/build-email-posters.js'); process.exit(1); }
    return;
  }

  if (args.includes('--square')) {
    const commercial = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'commercial.json'), 'utf8'));
    const tracked = commercial.shows || commercial;
    const sq = {};
    for (const s of shows.filter((x) => x.slug && tracked[x.slug] && x.market !== 'west-end' && /open|previews/.test(x.status || ''))) { const r = await writeEmailSquare(s); sq[r] = (sq[r] || 0) + 1; }
    console.log(JSON.stringify(sq));
    return;
  }

  const counts = {};
  for (const s of shows) {
    const r = await writeEmailPoster(s);
    counts[r] = (counts[r] || 0) + 1;
  }
  console.log(JSON.stringify(counts));
}

main().catch(e => { console.error(e); process.exit(1); });
