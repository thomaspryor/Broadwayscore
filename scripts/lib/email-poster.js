// shared-art-guard-ok: writes an email crop derived from a show's own poster (BRO-9344)
/**
 * One poster shape for every email (BRO-9344).
 *
 * Tom (2026-12-14): "Why do some emails use poster images and some
 * thumbnails?" Each generator picked its own image field (thumbnail-first in
 * the opening digest and welcome emails, poster-first in the newsletter) and
 * drew it at its own size with height:auto, so a square thumbnail sat next to
 * a tall poster in the same list. About 38% of thumbnails are square crops
 * and about 12% of posters are not 2:3.
 *
 * The rule now: every email show tile is a 2:3 poster. Source is the poster
 * (thumbnail, then hero, only when a show has no poster). Gmail ignores
 * object-fit, so a non-2:3 source cannot be cropped inside the email; those
 * shows get a pre-cropped 2:3 JPEG at <show>/email/poster.jpg
 * (scripts/build-email-posters.js). posterImg() in email-components.js is the
 * only place that turns a show into a tile.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SITE = 'https://broadwayscorecard.com';
const PUBLIC_DIR = path.join(__dirname, '..', '..', 'public');
const SHOWS_IMG_DIR = path.join(PUBLIC_DIR, 'images', 'shows');

/** Tile shape: height = 1.5 x width. */
const POSTER_RATIO = 1.5;
/** A source within this much of 2:3 is used as is (under 4% stretch is invisible). */
const RATIO_TOLERANCE = 0.04;
/** Crop output: 2x the largest email tile (80px wide). */
const CROP_WIDTH = 160;
const CROP_HEIGHT = Math.round(CROP_WIDTH * POSTER_RATIO);

/** The image a tile is cut from: poster, then thumbnail, then hero. */
function sourceImagePath(show) {
  const im = (show && show.images) || {};
  return im.poster || im.thumbnail || im.hero || null;
}

function cropRelPath(showId) {
  return `/images/shows/${showId}/email/poster.jpg`;
}

function cropAbsPath(showId) {
  return path.join(SHOWS_IMG_DIR, showId, 'email', 'poster.jpg');
}

function isTwoByThree(width, height) {
  if (!width || !height) return false;
  return Math.abs(height / width - POSTER_RATIO) / POSTER_RATIO <= RATIO_TOLERANCE;
}

function absUrl(p) {
  if (!p) return null;
  if (/^https?:\/\//.test(p)) return p;
  return `${SITE}${p.startsWith('/') ? '' : '/'}${p}`;
}

/**
 * Absolute URL for a show's email tile, or null when the show has no image.
 * Prefers the 2:3 crop when one exists; its ?v= is a content hash, so a new
 * crop busts Gmail's image cache.
 */
function emailPosterUrl(show) {
  if (!show) return null;
  if (show.id) {
    const abs = cropAbsPath(show.id);
    if (fs.existsSync(abs)) {
      const v = crypto.createHash('md5').update(fs.readFileSync(abs)).digest('hex').slice(0, 8);
      return `${SITE}${cropRelPath(show.id)}?v=${v}`;
    }
  }
  return absUrl(sourceImagePath(show));
}

/**
 * Write <show>/email/poster.jpg when the show's source image is not 2:3.
 * Returns 'written' | 'not-needed' | 'no-image' | 'remote' | 'unreadable' | 'kept'.
 * A crop that is no longer needed (the poster was replaced by a 2:3 one) is removed.
 */
async function writeEmailPoster(show, { force = false } = {}) {
  const src = sourceImagePath(show);
  const out = cropAbsPath(show.id);
  if (!src) return 'no-image';
  if (/^https?:\/\//.test(src)) return 'remote';
  const abs = path.join(PUBLIC_DIR, src.replace(/^\//, '').split('?')[0]);
  if (!fs.existsSync(abs)) return 'unreadable';
  const sharp = require('sharp');
  let meta;
  try { meta = await sharp(abs).metadata(); } catch { return 'unreadable'; }
  if (isTwoByThree(meta.width, meta.height)) {
    if (fs.existsSync(out)) fs.rmSync(out);
    return 'not-needed';
  }
  if (!force && fs.existsSync(out) && fs.statSync(out).mtimeMs >= fs.statSync(abs).mtimeMs) return 'kept';
  try {
    const buf = await sharp(abs).rotate()
      .resize({ width: CROP_WIDTH, height: CROP_HEIGHT, fit: 'cover', position: 'attention' })
      .flatten({ background: '#2a2a38' })
      .jpeg({ quality: 80, mozjpeg: true })
      .toBuffer();
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, buf);
    return 'written';
  } catch { return 'unreadable'; }
}

module.exports = {
  POSTER_RATIO,
  RATIO_TOLERANCE,
  CROP_WIDTH,
  CROP_HEIGHT,
  sourceImagePath,
  cropRelPath,
  cropAbsPath,
  isTwoByThree,
  emailPosterUrl,
  writeEmailPoster,
};
