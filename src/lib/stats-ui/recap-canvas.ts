/**
 * Draws the "My 2026 in theater" share picture (BRO-10204) on a canvas in the
 * reader's own browser. No API route on purpose: a diary is private, so it is
 * never put in an image URL or sent anywhere to make the picture.
 *
 * 1080x1920, the shape of an Instagram or Facebook Story. The content block is
 * centered between BODY_TOP and BODY_BOTTOM, which keeps it clear of the
 * Story controls; only the site name sits below it.
 */

import { recapCriticLine, recapPosterGrid, recapPosterHeight, recapTitle, type YearRecap } from '@/lib/stats';
import { formatMonth } from './format';

export const RECAP_W = 1080;
export const RECAP_H = 1920;
const BODY_TOP = 215;
const BODY_BOTTOM = 1700;
const FOOTER_Y = 1772;
const PAD = 72;
const GAP = 18;
const WALL_BELOW = 40;

/** Canvas cannot read Tailwind classes: these are the tokens' own values. */
const C = {
  surface: '#0f0f14',
  raised: '#1a1a24',
  overlay: '#252530',
  brand: '#d4a574',
  star: '#FFD700',
  starEmpty: '#6B7280',
  text: '#ffffff',
  soft: '#d1d5db',
  muted: '#b8bec9',
};

export interface RecapShow {
  title: string;
  posterUrl: string | null;
}

export interface RecapPicture {
  recap: YearRecap;
  shows: Record<string, RecapShow | undefined>;
  /** Which of recap.topShowIds to feature. */
  favoriteId: string | null;
}

const imageCache = new Map<string, Promise<HTMLImageElement | null>>();
const IMAGE_TIMEOUT_MS = 8000;

/** Null on failure or timeout. `anonymous` keeps the canvas exportable: imported shows' posters live on other sites. */
function loadImage(url: string): Promise<HTMLImageElement | null> {
  let p = imageCache.get(url);
  if (!p) {
    p = new Promise((resolve) => {
      const img = new Image();
      const done = (ok: boolean) => {
        clearTimeout(timer);
        // Settle once: a late error must not evict a newer attempt's entry.
        img.onload = img.onerror = null;
        if (!ok) imageCache.delete(url);
        resolve(ok ? img : null);
      };
      const timer = setTimeout(() => done(false), IMAGE_TIMEOUT_MS);
      img.crossOrigin = 'anonymous';
      img.onload = () => done(img.naturalWidth > 0);
      img.onerror = () => done(false);
      img.src = url;
    });
    imageCache.set(url, p);
  }
  return p;
}

type Ctx = CanvasRenderingContext2D;

function box(ctx: Ctx, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
}

function drawCover(ctx: Ctx, img: HTMLImageElement, x: number, y: number, w: number, h: number, r: number) {
  const scale = Math.max(w / img.naturalWidth, h / img.naturalHeight);
  const sw = w / scale;
  const sh = h / scale;
  ctx.save();
  box(ctx, x, y, w, h, r);
  ctx.clip();
  ctx.drawImage(img, (img.naturalWidth - sw) / 2, (img.naturalHeight - sh) / 2, sw, sh, x, y, w, h);
  ctx.restore();
}

/** Break text into at most maxLines, ending in an ellipsis when it does not fit. */
export function wrapText(measure: (s: string) => number, text: string, width: number, maxLines: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = '';
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (!line || measure(next) <= width) line = next;
    else {
      lines.push(line);
      line = word;
    }
  }
  if (line) lines.push(line);
  const kept = lines.length > maxLines ? [...lines.slice(0, maxLines - 1), lines.slice(maxLines - 1).join(' ')] : lines;
  return kept.map((l) => {
    if (measure(l) <= width) return l;
    let cut = l;
    while (cut.length > 1 && measure(`${cut.trimEnd()}…`) > width) cut = Array.from(cut).slice(0, -1).join('');
    return `${cut.trimEnd()}…`;
  });
}

const STAR = 'M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z';

function drawStar(ctx: Ctx, x: number, y: number, size: number, fill: number, color = C.star) {
  const path = new Path2D(STAR);
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(size / 24, size / 24);
  if (fill < 1) {
    ctx.strokeStyle = C.starEmpty;
    ctx.lineWidth = 1.5;
    ctx.stroke(path);
  }
  if (fill > 0) {
    ctx.beginPath();
    ctx.rect(0, 0, 24 * fill, 24);
    ctx.clip();
    ctx.fillStyle = color;
    ctx.fill(path);
  }
  ctx.restore();
}

export async function renderRecapPicture({ recap, shows, favoriteId }: RecapPicture): Promise<Blob> {
  // The page's own Inter, under whatever name next/font gave it.
  const family = getComputedStyle(document.body).fontFamily || 'sans-serif';
  const font = (weight: number, size: number) => `${weight} ${size}px ${family}`;
  await Promise.all([400, 600, 700, 800].map((w) => document.fonts.load(font(w, 40)).catch(() => [])));

  const favorite = favoriteId ? shows[favoriteId] : undefined;
  // The top show has its own card, so the wall shows the others. Shows without
  // artwork are left out of the wall; the count still has them.
  // Load a few spares so a failed poster does not leave a hole.
  const [favoriteImg, ...wall] = await Promise.all([
    favorite?.posterUrl ? loadImage(favorite.posterUrl) : Promise.resolve(null),
    ...recap.showIds
      .filter((id) => id !== favoriteId)
      .map((id) => shows[id]?.posterUrl)
      .filter((u): u is string => !!u)
      .slice(0, 14)
      .map(loadImage),
  ]);
  const loaded = wall.filter((i): i is HTMLImageElement => i !== null);
  const grid = recapPosterGrid(loaded.length);

  const canvas = document.createElement('canvas');
  canvas.width = RECAP_W;
  canvas.height = RECAP_H;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('no-canvas');
  ctx.textBaseline = 'alphabetic';

  ctx.fillStyle = C.surface;
  ctx.fillRect(0, 0, RECAP_W, RECAP_H);
  const glow = ctx.createRadialGradient(RECAP_W * 0.8, 0, 0, RECAP_W * 0.8, 0, 1100);
  glow.addColorStop(0, 'rgba(212,165,116,0.20)');
  glow.addColorStop(1, 'rgba(212,165,116,0)');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, RECAP_W, RECAP_H);

  const text = (s: string, x: number, y: number, weight: number, size: number, color: string) => {
    ctx.font = font(weight, size);
    ctx.fillStyle = color;
    ctx.fillText(s, x, y);
  };
  const measureAt = (weight: number, size: number) => (s: string) => {
    ctx.font = font(weight, size);
    return ctx.measureText(s).width;
  };
  const inner = RECAP_W - PAD * 2;

  // Critic, or the busiest month when no critic qualifies
  const last = recap.critic
    ? { label: 'The critic I agreed with most', value: recap.critic.name, outlet: recap.critic.outlet, note: recapCriticLine(recap.critic) }
    : recap.busiestMonth
      ? {
          label: 'My busiest month',
          value: formatMonth(recap.busiestMonth.month).split(' ')[0],
          outlet: null,
          note: `${recap.busiestMonth.count} visits`,
        }
      : null;

  // Heights first, so a short year sits in the middle rather than at the top.
  const rows = grid.count > 0 ? Math.ceil(grid.count / grid.columns) : 0;
  const colW = grid.count > 0 ? (inner - GAP * (grid.columns - 1)) / grid.columns : 0;
  const titleH = recap.soFar ? 178 : 122;
  const tileH = 210;
  const topH = favorite && recap.topRating !== null ? 270 : 0;
  const lastH = last ? 210 : 0;
  const cardsH = tileH + (topH ? topH + GAP : 0) + (lastH ? lastH + GAP : 0);
  const posterH = recapPosterHeight({
    columnWidth: colW, rows, gap: GAP, oneRowMax: 420, twoRowMax: 330,
    available: BODY_BOTTOM - BODY_TOP - titleH - cardsH - WALL_BELOW,
  });
  const posterW = posterH / 1.5;
  const wallH = rows > 0 ? rows * posterH + (rows - 1) * GAP + WALL_BELOW : 0;
  const total = titleH + wallH + cardsH;

  let y = BODY_TOP + Math.max(0, (BODY_BOTTOM - BODY_TOP - total) / 2);
  ctx.textAlign = 'center';
  text(recapTitle(recap), RECAP_W / 2, y + 70, 800, 88, C.text);
  if (recap.soFar) text('so far', RECAP_W / 2, y + 126, 600, 40, C.brand);
  ctx.textAlign = 'left';
  y += titleH;

  // Poster wall, centered when the posters are too few to fill the width.
  const wallW = posterW * grid.columns + GAP * Math.max(grid.columns - 1, 0);
  for (let i = 0; i < grid.count; i++) {
    const col = i % grid.columns;
    const row = Math.floor(i / grid.columns);
    drawCover(ctx, loaded[i], PAD + (inner - wallW) / 2 + col * (posterW + GAP), y + row * (posterH + GAP), posterW, posterH, 14);
  }
  y += wallH;

  // Shows and theaters
  const tileW = (inner - GAP) / 2;
  const tile = (x: number, value: string, label: string) => {
    ctx.fillStyle = C.raised;
    box(ctx, x, y, tileW, tileH, 28);
    ctx.fill();
    text(value, x + 36, y + 122, 800, 108, C.brand);
    text(label, x + 38, y + 176, 600, 36, C.soft);
  };
  tile(PAD, String(recap.shows), recap.shows === 1 ? 'show' : 'shows');
  if (recap.theaters > 0) tile(PAD + tileW + GAP, String(recap.theaters), recap.theaters === 1 ? 'theater' : 'theaters');
  else tile(PAD + tileW + GAP, String(recap.visits), recap.visits === 1 ? 'visit' : 'visits');
  y += tileH + GAP;

  // Top-rated show
  if (topH && favorite && recap.topRating !== null) {
    const h = topH;
    ctx.fillStyle = C.raised;
    box(ctx, PAD, y, inner, h, 28);
    ctx.fill();
    let tx = PAD + 36;
    if (favoriteImg) {
      drawCover(ctx, favoriteImg, PAD + 30, y + 30, 140, 210, 12);
      tx = PAD + 30 + 140 + 34;
    }
    const width = PAD + inner - 36 - tx;
    const lines = wrapText(measureAt(700, 48), favorite.title, width, 2);
    let ty = y + (lines.length > 1 ? 66 : 92);
    text('My top show', tx, ty, 600, 32, C.muted);
    for (const l of lines) {
      ty += 56;
      text(l, tx, ty, 700, 48, C.text);
    }
    for (let i = 0; i < 5; i++) drawStar(ctx, tx + i * 48 - 3, ty + 22, 42, Math.min(Math.max(recap.topRating - i, 0), 1));
    y += h + GAP;
  }

  if (last) {
    const h = lastH;
    ctx.fillStyle = C.raised;
    box(ctx, PAD, y, inner, h, 28);
    ctx.fill();
    text(last.label, PAD + 36, y + 60, 600, 32, C.muted);
    const [value = ''] = wrapText(measureAt(700, 52), last.value, inner - 72, 1);
    text(value, PAD + 36, y + 122, 700, 52, C.text);
    // A long outlet name is the part that gets shortened, never the count.
    const measure = measureAt(400, 32);
    const tail = last.outlet ? ` · ${last.note}` : last.note;
    const [outlet = ''] = wrapText(measure, last.outlet ?? '', inner - 72 - measure(tail), 1);
    text(outlet + tail, PAD + 36, y + 172, 400, 32, C.soft);
  }

  // Footer, always at the same height so the brand never jumps around
  drawStar(ctx, PAD - 2, FOOTER_Y - 36, 44, 1, C.brand);
  text('Broadway Scorecard', PAD + 56, FOOTER_Y, 700, 34, C.text);
  ctx.textAlign = 'right';
  text('broadwayscorecard.com', PAD + inner, FOOTER_Y, 400, 32, C.muted);
  ctx.textAlign = 'left';

  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('no-blob'))), 'image/png'),
  );
}
