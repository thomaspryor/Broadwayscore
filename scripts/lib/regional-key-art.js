'use strict';

/**
 * Card formats from one piece of regional key art (moved out of
 * fetch-show-images-auto.js for BRO-7265 so the hand-verified path,
 * scripts/apply-verified-key-art.js, writes the same formats).
 *
 * Portrait card (poster/thumbnail) from arbitrary key art. Venue og:images
 * are usually landscape title-art; a straight 2:3 attention-crop amputates
 * the title ("BLACK SWAN" -> "BLAC SWA", user report 2026-07-12). Strategy:
 *   - trim uniform borders (white-background promo shoots read as whitespace
 *     in small cards otherwise);
 *   - source close to the card's shape (cardFit) -> tight cover/attention crop;
 *   - anything else -> CONTAIN the full art over a blurred,
 *     darkened cover of itself (the standard letterbox-poster treatment) so
 *     no text is ever cut.
 */
// BRO-7265: cover-crop only when the crop keeps most of the art. The old rule
// (poster: cover any w/h <= 0.85; hero: always cover) cut a 4:5 poster's sides
// by 17% ("No Exit" -> "o Exit", Kaiju's credits) and turned every portrait
// poster into a hero strip of its middle. Otherwise the whole art is
// letterboxed over a blurred, darkened fill of itself.
const { sharedArtRefusal } = require('./duplicate-images');
const KEEP_WIDER = 0.925; // source wider than the card: keep >= 92.5% of its width
const KEEP_NARROWER = 0.8; // source narrower than the card: keep >= 80% of its height

/** 'cover' (crop to fill) or 'contain' (whole art over a blurred fill) for source ratio w/h into a card of ratio target. */
function cardFit(ratio, target) {
  if (!Number.isFinite(ratio) || ratio <= 0 || !Number.isFinite(target) || target <= 0) return 'contain';
  const kept = ratio >= target ? target / ratio : ratio / target;
  return kept >= (ratio >= target ? KEEP_WIDER : KEEP_NARROWER) ? 'cover' : 'contain';
}

async function fitCard(sharpLib, buffer, w, h, quality, { trim = true } = {}) {
  let src = buffer;
  if (trim) {
    try {
      const trimmed = await sharpLib(buffer).trim({ threshold: 25 }).toBuffer({ resolveWithObject: true });
      // Only adopt the trim when it kept a meaningful image (guards against
      // aggressive trims of low-contrast art collapsing to slivers).
      if (trimmed.info.width > 200 && trimmed.info.height > 200) src = trimmed.data;
    } catch { /* keep original */ }
  }
  const meta = await sharpLib(src).metadata();
  const ratio = (meta.width || 1) / (meta.height || 1);
  if (cardFit(ratio, w / h) === 'cover') {
    return sharpLib(src).resize(w, h, { fit: 'cover', position: 'attention' }).webp({ quality }).toBuffer();
  }
  const pad = Math.round(Math.min(w, h) * 0.05);
  const bg = await sharpLib(src).resize(w, h, { fit: 'cover' }).blur(30).modulate({ brightness: 0.5, saturation: 1.15 }).toBuffer();
  const fg = await sharpLib(src).resize(w - pad, h - pad, { fit: 'inside' }).toBuffer();
  return sharpLib(bg).composite([{ input: fg, gravity: 'centre' }]).webp({ quality }).toBuffer();
}

/** Portrait card (poster/thumbnail). */
function portraitCardFromKeyArt(sharpLib, buffer, w, h, quality) {
  return fitCard(sharpLib, buffer, w, h, quality);
}

/** The /images/shows/<id>/ paths the regional formats are written to. */
function regionalLocalPaths(showId) {
  return {
    poster: `/images/shows/${showId}/poster.webp`,
    thumbnail: `/images/shows/${showId}/thumbnail.webp`,
    hero: `/images/shows/${showId}/hero.webp`,
  };
}

/**
 * Write poster (480x720), thumbnail (300x450) and hero (1600x1000) webp files into dir.
 * BRO-7390: renders first and writes nothing when any rendered file is byte-identical to
 * an unrelated show's art (a theatre's site-wide banner or venue photo).
 * @param {object} [opts] showId (default: dir's basename), shows/candidate/publicDir for sharedArtRefusal,
 *   dryRun: run the check, write nothing
 * @returns {Promise<string|null>} the refusal reason, or null when the three files were written
 */
async function writeRegionalFormats(sharpLib, buffer, dir, fsImpl = require('fs'), pathImpl = require('path'), opts = {}) {
  const files = {
    'poster.webp': await portraitCardFromKeyArt(sharpLib, buffer, 480, 720, 82),
    'thumbnail.webp': await portraitCardFromKeyArt(sharpLib, buffer, 300, 450, 80),
    'hero.webp': await fitCard(sharpLib, buffer, 1600, 1000, 82, { trim: false }),
  };
  const refused = sharedArtRefusal(opts.showId || pathImpl.basename(dir), Object.values(files), opts);
  if (refused || opts.dryRun) return refused;
  fsImpl.mkdirSync(dir, { recursive: true });
  for (const [name, bytes] of Object.entries(files)) fsImpl.writeFileSync(pathImpl.join(dir, name), bytes);
  return null;
}

const KEY_ART_CATEGORIES = ['regional', 'off-west-end', 'off-broadway', 'tour'];

/** Why an entry cannot be applied, or null. Pure. */
function entryProblem(entry, show) {
  if (!entry || typeof entry !== 'object') return 'entry is not an object';
  if (!show) return `show ${entry.showId} not in shows.json`;
  // BRO-8230: off-west-end rows (Rose Kingston, fringe) have the same gap as regional ones:
  // no TodayTix/IBDB page, the producer's page is the only source. Same files, same layout.
  // BRO-6836: so do small off-Broadway houses (The Flea's The Master's Tools carried a quote graphic).
  // BRO-10189: so do closed tours whose Broadway parent has no art; only a presenter's page still carries it.
  if (!KEY_ART_CATEGORIES.includes(show.category)) return `${show.id} is ${show.category || 'uncategorised'}, not regional, off-west-end, off-broadway or a tour`;
  for (const k of ['page', 'image']) {
    if (typeof entry[k] !== 'string' || !/^https:\/\/\S+$/i.test(entry[k])) return `${k} must be an https URL`;
  }
  const rejected = Array.isArray(show.rejectedImageUrls) ? show.rejectedImageUrls : [];
  if (rejected.includes(entry.image) || rejected.includes(entry.page)) return 'image or page is in the show\'s rejectedImageUrls';
  return null;
}

/** The shows.json images data-edit for one show, or null when its paths already match. Pure. */
function imagesAction(show, note) {
  const newValue = regionalLocalPaths(show.id);
  const oldValue = show.images && typeof show.images === 'object' ? show.images : null;
  if (oldValue && ['poster', 'thumbnail', 'hero'].every((k) => oldValue[k] === newValue[k])) return null;
  return {
    type: 'data-edit', file: 'shows.json', showId: show.id, field: 'images', oldValue, newValue,
    description: `${show.id}: key art from the production's own page (${note || 'hand-verified'}), BRO-7265`,
  };
}

module.exports = { entryProblem, imagesAction, cardFit, fitCard, portraitCardFromKeyArt, regionalLocalPaths, writeRegionalFormats };
