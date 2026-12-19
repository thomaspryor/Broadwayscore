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

/** Local file for a show's source image, or null (remote, missing). */
function sourceAbsPath(show) {
  const src = sourceImagePath(show);
  if (!src || /^https?:\/\//.test(src)) return null;
  const abs = path.join(PUBLIC_DIR, src.replace(/^\//, '').split('?')[0]);
  return fs.existsSync(abs) ? abs : null;
}

/**
 * A crop is named after the bytes of the image it was cut from
 * (email/poster-<md5 8>.jpg), so a replaced poster never shows its old crop,
 * and a URL in an email already sent keeps pointing at the same picture
 * (BRO-9344 review: a fixed name served stale art and broke on rollback).
 */
function sourceHash(abs) {
  return crypto.createHash('md5').update(fs.readFileSync(abs)).digest('hex').slice(0, 8);
}
function cropRelPath(showId, hash) {
  return `/images/shows/${showId}/email/poster-${hash}.jpg`;
}
function cropAbsPath(showId, hash) {
  return path.join(SHOWS_IMG_DIR, showId, 'email', `poster-${hash}.jpg`);
}
/** The current crop for a show, or null when there is none for today's poster. */
function currentCropAbs(show) {
  const abs = show && show.id ? sourceAbsPath(show) : null;
  if (!abs) return null;
  const out = cropAbsPath(show.id, sourceHash(abs));
  return fs.existsSync(out) ? out : null;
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
 * The email tile image: { url, exact }. exact=true means the picture is a
 * 2:3 crop, so the tile can be a fixed 2:3 box. Without a crop the source is
 * used at its own shape (a fixed box would stretch it: Gmail ignores
 * object-fit). url is null when the show has no image.
 */
function emailPoster(show) {
  if (!show) return { url: null, exact: false };
  const crop = currentCropAbs(show);
  if (crop) return { url: `${SITE}${cropRelPath(show.id, path.basename(crop).slice(7, 15))}`, exact: true };
  return { url: absUrl(sourceImagePath(show)), exact: false };
}
function emailPosterUrl(show) {
  return emailPoster(show).url;
}

/**
 * Make the show's crop match its current poster.
 * Returns 'written' | 'kept' | 'not-needed' | 'no-image' | 'remote' | 'unreadable'.
 * Crops cut from an earlier poster are kept: emails already sent still link
 * to them (a few KB each; posters rarely change).
 */
async function writeEmailPoster(show) {
  const src = sourceImagePath(show);
  if (!src) return 'no-image';
  if (/^https?:\/\//.test(src)) return 'remote';
  const abs = sourceAbsPath(show);
  if (!abs) return 'unreadable';
  const sharp = require('sharp');
  let meta;
  try { meta = await sharp(abs).metadata(); } catch { return 'unreadable'; }
  // EXIF orientations 5-8 swap width and height once rotated.
  const [w, h] = (meta.orientation || 1) >= 5 ? [meta.height, meta.width] : [meta.width, meta.height];
  if (isTwoByThree(w, h)) return 'not-needed';
  const name = `poster-${sourceHash(abs)}.jpg`;
  const out = path.join(SHOWS_IMG_DIR, show.id, 'email', name);
  if (fs.existsSync(out)) return 'kept';
  let buf;
  try {
    buf = await sharp(abs).rotate()
      .resize({ width: CROP_WIDTH, height: CROP_HEIGHT, fit: 'cover', position: 'attention' })
      .flatten({ background: '#2a2a38' })
      .jpeg({ quality: 80, mozjpeg: true })
      .toBuffer();
  } catch { return 'unreadable'; }
  // Disk errors (full, read-only) throw: a run must not report them as a bad image.
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, buf);
  return 'written';
}

/**
 * Square tile image for emails that use square thumbnails (the money email, owner 2026-12-16:
 * "Do thumbnails. It's tighter"). The site's thumbnail when it is a local file that is really
 * square; else a pre-cut square crop of the show's own art (<show>/email/square-<md5 8>.jpg,
 * written by `node scripts/build-email-posters.js --square`). Gmail ignores object-fit, so a
 * non-square picture cannot be cropped inside the email. null when neither exists; the caller
 * then draws the square no-image box.
 */
const SQUARE_SIZE = 112; // 2x the 56px tile
function squareSourceAbs(show) {
  const im = (show && show.images) || {};
  for (const p of [im.thumbnail, im.poster, im.hero]) { // email-design-ok: square tiles read the thumbnail on purpose
    if (!p || /^https?:\/\//.test(p)) continue;
    const abs = path.join(PUBLIC_DIR, p.replace(/^\//, '').split('?')[0]);
    if (fs.existsSync(abs)) return { rel: p, abs };
  }
  return null;
}
const squareCropRel = (showId, hash) => `/images/shows/${showId}/email/square-${hash}.jpg`;
async function squareThumbUrl(show) {
  const src = squareSourceAbs(show);
  if (!src) return null;
  let m;
  try { m = await require('sharp')(src.abs).metadata(); } catch { return null; }
  if (m.width && m.width === m.height) return absUrl(src.rel);
  if (!show.id) return null;
  const rel = squareCropRel(show.id, sourceHash(src.abs));
  return fs.existsSync(path.join(PUBLIC_DIR, rel.slice(1))) ? absUrl(rel) : null;
}
/** Write the square crop squareThumbUrl falls back to. 'written' | 'kept' | 'not-needed' | 'no-image' | 'unreadable'. */
async function writeEmailSquare(show) {
  const src = squareSourceAbs(show);
  if (!src || !show.id) return 'no-image';
  const sharp = require('sharp');
  let m;
  try { m = await sharp(src.abs).metadata(); } catch { return 'unreadable'; }
  if (m.width && m.width === m.height) return 'not-needed';
  const out = path.join(PUBLIC_DIR, squareCropRel(show.id, sourceHash(src.abs)).slice(1));
  if (fs.existsSync(out)) return 'kept';
  let buf;
  try {
    buf = await sharp(src.abs).rotate().resize({ width: SQUARE_SIZE, height: SQUARE_SIZE, fit: 'cover', position: 'attention' })
      .flatten({ background: '#2a2a38' }).jpeg({ quality: 80, mozjpeg: true }).toBuffer();
  } catch { return 'unreadable'; }
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, buf);
  return 'written';
}

module.exports = {
  squareThumbUrl,
  writeEmailSquare,
  POSTER_RATIO,
  RATIO_TOLERANCE,
  CROP_WIDTH,
  CROP_HEIGHT,
  sourceImagePath,
  cropRelPath,
  cropAbsPath,
  currentCropAbs,
  sourceAbsPath,
  sourceHash,
  isTwoByThree,
  emailPoster,
  emailPosterUrl,
  writeEmailPoster,
};
