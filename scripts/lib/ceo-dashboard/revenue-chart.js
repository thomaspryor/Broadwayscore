'use strict';

// The two weekly ticket charts in view.js, drawn locally as double-size PNGs.
// Only numbers and short, plain labels enter the SVG. No remote fallback.
const COLORS = ['#4f46e5', '#0d9488', '#94a3b8'];
const CAPTIONS = ['New', 'Existing', 'Paid nothing or unknown'];
function renderRevenueChart(block) {
  try {
    const svg = chartSvg(block);
    if (!svg) return null;
    // The native module is installed by npm ci. A missing binding should
    // cost one illustration, never the report or a change of provider.
    const { Resvg } = require('@resvg/resvg-js');
    // On the Linux runner, font discovery can fail even with DejaVu installed.
    const path = '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf';
    const fontFiles = require('node:fs').existsSync(path) ? [path] : [];
    const image = new Resvg(svg, { font: { fontFiles, loadSystemFonts: !fontFiles.length } });
    // resvg silently drops labels if no font can draw them.
    if (!image.toString().includes('id="first-label"')) return null;
    return image.render().asPng();
  } catch {
    return null;
  }
}

function chartSvg({ x, series, fmt, kind }) {
  if ((kind && kind !== 'stack') || !Array.isArray(x) || !x.length || x.length > 26 ||
      !x.every((s) => typeof s === 'string' && /^[A-Za-z0-9 ]{1,7}$/.test(s))) return null;
  const money = fmt === 'usd';
  if ((!money && fmt !== 'int') || !Array.isArray(series) || series.length !== (money ? 2 : 3) ||
      !series.every((s, i) => s.n === CAPTIONS[i] && Array.isArray(s.d) && s.d.length === x.length)) return null;

  // Gaps get a mark, zero a flat baseline. A refund stacks below zero,
  // independently of the positive amounts for the same week.
  const rows = x.map((_, i) => series.map((s) => s.d[i]));
  const values = rows.flat().filter((n) => n !== null);
  if (!values.length || !values.every((n) => Number.isFinite(n) && Math.abs(n) < 1e6 &&
      (money || (Number.isInteger(n) && n >= 0)))) return null;
  const complete = rows.filter((r) => !r.includes(null));
  if (!complete.length) return null;
  const total = (row, limit) => row.reduce((a, v) => a + limit(0, v), 0);
  const low = Math.min(0, ...complete.map((r) => total(r, Math.min)));
  const high = Math.max(0, ...complete.map((r) => total(r, Math.max)));
  const step = Math.max((high - low) / 4, money ? 0.01 : 1);
  const unit = 10 ** Math.floor(Math.log10(step));
  const tick = unit * [1, 2, 5, 10].find((n) => n * unit >= step);
  const min = Math.floor(low / tick);
  const max = Math.ceil(high / tick) || (min ? 0 : 1);
  const y = (v) => 11 + 126 * (max - v / tick) / (max - min);
  const col = 279 / rows.length;
  const center = (i) => 59 + (i + 0.5) * col;
  const width = Math.min(25, col * 0.76);
  const parts = ['<svg xmlns="http://www.w3.org/2000/svg" width="720" height="440" viewBox="0 0 360 220">',
    '<rect width="360" height="220" fill="white"/>',
    '<g font-family="DejaVu Sans, sans-serif" font-size="12" fill="#334155">'];
  const text = (px, py, label, align = 'start', first = false) =>
    parts.push('<text ' + (first ? 'id="first-label" ' : '') + 'x="' + px + '" y="' + py + '" text-anchor="' + align + '">' + label + '</text>');
  const rect = (left, top, w, h, color) =>
    parts.push('<rect x="' + left + '" y="' + top + '" width="' + w + '" height="' + h + '" fill="' + color + '"/>');
  const format = (n) => Math.abs(n).toLocaleString('en-US', { notation: 'compact', maximumFractionDigits: 2 });
  for (let i = min; i <= max; i++) {
    const v = i * tick;
    text(54, y(v) + 4, (v < 0 ? '−' : '') + (money ? '$' : '') + format(v), 'end', i === min);
    rect(59, y(v), 279, 0.8, i ? '#e2e8f0' : '#64748b');
  }
  rows.forEach((row, i) => {
    if (row.includes(null)) {
      text(center(i), 79, '×', 'middle');
      return;
    }
    let plus = 0; let minus = 0;
    row.forEach((n, k) => {
      if (n === 0) return;
      const from = n > 0 ? plus : minus;
      if (n > 0) plus += n; else minus += n;
      rect(center(i) - width / 2, y(from + Math.max(n, 0)), width, Math.abs(y(from) - y(from + n)), COLORS[k]);
    });
  });
  const n = rows.length - 1;
  for (const i of new Set([0, Math.round(n / 3), Math.round(n * 2 / 3), n])) {
    text(center(i), 156, x[i], 'middle');
  }
  series.forEach((s, i) => {
    const left = [12, 95, 12][i];
    const top = i === 2 ? 196 : 174;
    rect(left, top, 10, 10, COLORS[i]);
    text(left + 16, top + 10, s.n);
  });
  if (complete.length < rows.length) text(347, 184, '×  Incomplete', 'end');
  parts.push('</g></svg>');
  return parts.join('');
}

module.exports = { renderRevenueChart };
