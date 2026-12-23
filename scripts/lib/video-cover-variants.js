/**
 * Small covers for the Video Critic Score shelf (BRO-9800).
 *
 * The shelf shows each cover in a 112x168 CSS px slot (128x192 from 640px up),
 * but the saved frames are 540x960 or 1280x720 JPEGs of 45-330KB: about 750KB
 * on a show page with five videos. Each public/images/video-reviews/<file> gets
 * a webp at sm/<name>.<first 8 hex of the original's md5><COVER_REVISION>.webp, sized for that
 * slot at 3x. The hash is in the name because a creator's cover is
 * replaced in place when a better video is picked: a cover of the old video then
 * matches nothing and the page serves the original, until
 * scripts/video-reviews/backfill-thumbnails.js (the weekly video job, which
 * commits this folder) makes the new one and deletes the old.
 * src/lib/data-video-reviews.ts mirrors the naming (tested for equality).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const COVER_DIR = path.join(__dirname, '..', '..', 'public', 'images', 'video-reviews');
const SLOT = { width: 384, height: 576 }; // 128x192 CSS px at 3x
const COVER_REVISION = 'a'; // change with SLOT or COVER_WEBP: the files are cached for a year by name
const COVER_WEBP = { quality: 72, effort: 6, smartSubsample: true };
const ORIGINAL = /^(.+)\.(jpe?g|png|webp)$/i;

function coverNameFor(filename, buf) {
  const m = ORIGINAL.exec(filename);
  return m ? `${m[1]}.${crypto.createHash('md5').update(buf).digest('hex').slice(0, 8)}${COVER_REVISION}.webp` : null;
}

/**
 * Same picture the slot's object-cover shows. Landscape frames lose only the
 * sides the slot already crops (centered); tall frames keep their full height,
 * because the page picks top or center itself. Never enlarges.
 */
async function encodeCover(buf) {
  const sharp = require('sharp');
  const { data, info } = await sharp(buf).rotate()
    .resize({ ...SLOT, fit: 'outside', withoutEnlargement: true })
    .png({ compressionLevel: 0 }) // lossless between the two steps
    .toBuffer({ resolveWithObject: true });
  let img = sharp(data);
  const slotWidth = Math.round(info.height * SLOT.width / SLOT.height);
  if (info.width > slotWidth) img = img.extract({ left: Math.floor((info.width - slotWidth) / 2), top: 0, width: slotWidth, height: info.height });
  return img.webp(COVER_WEBP).toBuffer();
}

/** Create missing covers and delete ones whose original changed or is gone. */
async function syncVideoCovers(dir = COVER_DIR) {
  const tally = {};
  const bump = (k) => { tally[k] = (tally[k] || 0) + 1; };
  if (!fs.existsSync(dir)) return tally;
  const smDir = path.join(dir, 'sm');
  const wanted = new Set();
  const queue = fs.readdirSync(dir).filter((f) => ORIGINAL.test(f));
  const work = async () => {
    for (let f = queue.shift(); f; f = queue.shift()) {
      const buf = fs.readFileSync(path.join(dir, f));
      const name = coverNameFor(f, buf);
      wanted.add(name);
      if (fs.existsSync(path.join(smDir, name))) { bump('skipped'); continue; }
      let small;
      try { small = await encodeCover(buf); } catch { bump('unreadable'); continue; }
      if (small.length >= buf.length) { bump('not-smaller'); continue; }
      fs.mkdirSync(smDir, { recursive: true });
      fs.writeFileSync(path.join(smDir, name), small);
      bump('written');
    }
  };
  await Promise.all(Array.from({ length: 4 }, work));
  if (fs.existsSync(smDir)) for (const f of fs.readdirSync(smDir)) if (!wanted.has(f)) { fs.rmSync(path.join(smDir, f)); bump('pruned'); }
  return tally;
}

module.exports = { coverNameFor, encodeCover, syncVideoCovers, SLOT, COVER_REVISION, COVER_DIR };
