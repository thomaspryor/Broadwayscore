// shared-art-guard-ok: writes sm/ variants derived from a show's own file (BRO-7390 coverage test)
/**
 * Maximum pixel widths for the per-show images in public/images/shows (BRO-5990).
 * Cards render posters at 112-176 CSS px and thumbnails at 96-112 CSS px, so
 * these caps already cover 2-3x retina. Ingest scripts (compress-image.js,
 * fetch-tour-images.js, the venue-image path in fetch-show-images-auto.js) and
 * the audit/resizer (scripts/resize-show-images.js) share this one table.
 */
const IMAGE_WIDTH_CAPS = { poster: 480, thumbnail: 540, hero: 1920 };

const RESIZE_QUALITY = 80;

/**
 * Small list/card variants (BRO-6277, widened BRO-9800). On phones, card posters
 * render at 112 CSS px and list thumbs at 96, and most phones are 3x: 336 and
 * 288 real pixels. A variant any narrower makes those phones skip it and pull
 * the 480-540px original (1.4MB of posters on the homepage). List thumbs are
 * square files in a slot that stretches with its row, to about 142 CSS px tall,
 * so they need 142 * 3 = 426 pixels or the art looks soft. Each canonical
 * `<show>/poster.<ext>` / `<show>/thumbnail.<ext>` gets a webp sibling at
 * `<show>/sm/<role>.<ext>.webp` (e.g. sm/poster.jpg.webp). One variant per source
 * file, because 78 show dirs hold both a poster.jpg and a poster.webp and the
 * site may reference either. A subfolder with a double extension, so the
 * path-based scanners (check-image-aspect FILENAME_RE) and the dir listings
 * (listImageFiles) never see the variants.
 * src/lib/images.ts mirrors these numbers (tested for equality).
 */
const VARIANT_WIDTHS = { poster: 336, thumbnail: 432 };
// Card art fills its slot by height too (object-cover): posters 168 CSS px tall,
// list thumbs up to 142, at 3x. Art wider than its slot needs more width than
// VARIANT_WIDTHS to stay sharp, so those files are made wider.
const VARIANT_MIN_HEIGHTS = { poster: 504, thumbnail: 426 };
const VARIANT_DIR = 'sm';
const VARIANT_WEBP = { quality: 72, effort: 6, smartSubsample: true };

/** Canonical (unsuffixed) role files only: poster.webp / thumbnail.jpg, not hero or thumbnail-v2. */
function variantRoleFromFilename(filename) {
  const m = /^(poster|thumbnail)\.(webp|jpe?g|png)$/i.exec(filename);
  return m ? m[1].toLowerCase() : null;
}

/** Variant file name for an original file name: poster.jpg -> poster.jpg.webp, or null. */
function variantNameFor(filename) {
  return variantRoleFromFilename(filename) ? `${filename.toLowerCase()}.webp` : null;
}

/** Absolute path of the variant for an original at `absPath` (always .webp). */
function variantPathFor(absPath) {
  const path = require('path');
  const name = variantNameFor(path.basename(absPath));
  return name ? path.join(path.dirname(absPath), VARIANT_DIR, name) : null;
}

/** Pixel width the variant of a `width`x`height` original should have (never enlarged). */
function variantWidthFor(role, width, height) {
  return Math.min(width, Math.max(VARIANT_WIDTHS[role], Math.ceil(VARIANT_MIN_HEIGHTS[role] * width / height)));
}

/** Displayed size of an image buffer, after EXIF rotation. */
async function displayedSize(buf) {
  const { width, height, orientation } = await require('sharp')(buf).metadata();
  return orientation >= 5 ? { width: height, height: width } : { width, height };
}

/**
 * Write the variant for the original at `absPath`. Never enlarges; known
 * placeholders get no variant (they must stay recognisable). Returns
 * 'written' | 'skipped' | 'placeholder' | 'unreadable'.
 */
async function writeVariant(absPath, { force = false } = {}) {
  const fs = require('fs');
  const path = require('path');
  const out = variantPathFor(absPath);
  if (!out) return 'skipped';
  const role = variantRoleFromFilename(path.basename(absPath));
  const buf = fs.readFileSync(absPath);
  const crypto = require('crypto');
  const { PLACEHOLDER_FILE_HASHES } = require('./show-images');
  if (PLACEHOLDER_FILE_HASHES.has(crypto.createHash('md5').update(buf).digest('hex'))) {
    fs.rmSync(out, { force: true }); // a placeholder must never keep a variant of earlier art
    return 'placeholder';
  }
  if (!force && fs.existsSync(out) && fs.statSync(out).mtimeMs >= fs.statSync(absPath).mtimeMs) return 'skipped';
  try {
    const { width, height } = await displayedSize(buf);
    const small = await require('sharp')(buf).rotate()
      .resize({ width: variantWidthFor(role, width, height), withoutEnlargement: true })
      .webp(VARIANT_WEBP).toBuffer();
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, small);
    return 'written';
  } catch { return 'unreadable'; }
}

/**
 * True when the variant on disk is narrower than today's variantWidthFor asks
 * (made before the widths grew, or by an older checkout). The srcset would
 * promise a sharper file than it serves.
 */
async function variantIsUndersized(absPath) {
  const fs = require('fs');
  const out = variantPathFor(absPath);
  if (!out || !fs.existsSync(out)) return false;
  try {
    const role = variantRoleFromFilename(require('path').basename(absPath));
    // Buffers, not paths: sharp caches by path and would report the width from before a rewrite.
    const have = (await displayedSize(fs.readFileSync(out))).width;
    const { width, height } = await displayedSize(fs.readFileSync(absPath));
    return have < variantWidthFor(role, width, height);
  } catch { return false; }
}

/** Delete the variant of the original at `absPath` (used when the original is quarantined or removed). */
function removeVariant(absPath) {
  const out = variantPathFor(absPath);
  if (out) require('fs').rmSync(out, { force: true });
}

// Files whose re-encode at the cap is LARGER than the original (flat-colour PNG
// art), so the resizer leaves them alone. Keep this list tiny; each entry needs a reason.
const WIDTH_CAP_EXCEPTIONS = {
  'anansi-the-spider-west-end-2026/poster.jpg': 'already-landscape art that check-image-aspect rejects; left byte-identical so that gate is not re-triggered, needs new art not a resize',
  'the-spy-who-came-in-from-the-cold-west-end-2025/poster.png': '600px flat-colour PNG, 31KB; resizing to 480px grows it to 48KB',
};

/** 'poster' | 'thumbnail' | 'hero' for a file name like poster.webp / thumbnail-v2.jpg, else null. */
function imageRoleFromFilename(filename) {
  const m = /^(poster|thumbnail|hero)(?:[^/]*)\.(webp|jpe?g|png)$/i.exec(filename);
  return m ? m[1].toLowerCase() : null;
}

function exceedsWidthCap(role, width) {
  const cap = IMAGE_WIDTH_CAPS[role];
  return !!cap && Number.isFinite(width) && width > cap;
}

/**
 * Re-encode `buf` so its width fits the role's cap, keeping the container format
 * of `ext` (webp | jpg | png). Known "Coming Soon" placeholders are returned
 * byte-identical so exact-hash placeholder detection still matches.
 * Callers decide whether to keep the result (it can be larger for flat PNG art).
 */
async function encodeToCap(buf, role, ext) {
  const crypto = require('crypto');
  const { PLACEHOLDER_FILE_HASHES } = require('./show-images');
  if (PLACEHOLDER_FILE_HASHES.has(crypto.createHash('md5').update(buf).digest('hex'))) return buf;
  const sharp = require('sharp');
  let img = sharp(buf).rotate().resize({ width: IMAGE_WIDTH_CAPS[role], withoutEnlargement: true });
  if (ext === 'webp') img = img.webp({ quality: RESIZE_QUALITY });
  else if (ext === 'png') img = img.png({ compressionLevel: 9, palette: true, quality: RESIZE_QUALITY });
  else img = img.jpeg({ quality: RESIZE_QUALITY, mozjpeg: true });
  return img.toBuffer();
}

module.exports = { variantNameFor, removeVariant, VARIANT_WIDTHS, variantWidthFor, VARIANT_DIR, variantRoleFromFilename, variantPathFor, writeVariant, variantIsUndersized, encodeToCap, IMAGE_WIDTH_CAPS, RESIZE_QUALITY, WIDTH_CAP_EXCEPTIONS, imageRoleFromFilename, exceedsWidthCap };
