#!/usr/bin/env node
/**
 * scripts/visual-compare.mjs (BRO-9346): put new visual work next to the real, live site before the owner sees it.
 *
 * The owner was shown a welcome email whose score badge, icon, star color and poster crops did not match the site,
 * built and checked by nobody against the real thing (Dec 14 2026). This makes the check one command:
 *
 *   node scripts/visual-compare.mjs --live=https://broadwayscorecard.com/show/hamilton [--selector='.score-badge'] \
 *        --new=/path/new.png|new.html|https://... [--new-selector=...] [--width=390] [--full] --out=/mnt/project-files/x/compare.png
 *
 * It screenshots the live page (or one element of it) and the new work at the same phone width, lays them side by side
 * under LIVE SITE / NEW labels, writes --out, and records the comparison in the session's visual ledger, which the
 * thread visual-show gate (thread-visual-show-gate.mjs) reads before any image or Artifact reaches the owner.
 * Open the --out image and compare it yourself; the record proves the comparison was made, not that it passed.
 *
 *   node scripts/visual-compare.mjs --waive="<why there is no live counterpart>" --for=/path/a.png,/path/b.png
 * records a waiver instead (for example a chart with nothing like it on the site). Waivers are logged; the
 * independent review is still required.
 *
 * BRO-10228: either way ChatGPT and Gemini look at the new pictures themselves (website, iPhone app, email, mockup), and
 * the gate holds a picture neither has seen. --context="<what changed>" helps them; when both call something broken and
 * it is a false alarm, re-run with --review-answer="<point by point, why>".
 */
import './lib/llm-usage-install.js'; // LLM spend meter: keep it the first import (BRO-5043)
import { mkdirSync, appendFileSync, readFileSync, existsSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isMainModule } from './lib/is-main-module.mjs';
import { ledgerPath, IMAGE_RE } from './lib/thread-visual-show-gate.mjs';
import { reviewPictures, reportLines, ownerLine } from './lib/picture-review.mjs';
import { loadAllImages } from './lib/load-all-images.mjs';

export const PHONE_MAX = 480;

export function parseArgs(argv) {
  const out = {};
  for (const a of argv) {
    const m = /^--([a-z-]+)(?:=(.*))?$/s.exec(a);
    if (m) out[m[1]] = m[2] === undefined ? true : m[2];
  }
  return out;
}

export function validate(a) {
  if (a.waive !== undefined) {
    if (typeof a.waive !== 'string' || a.waive.trim().length < 15) return 'a --waive reason needs at least 15 characters';
    if (!a.for) return '--waive needs --for=<image paths it covers>';
    return null;
  }
  if (!a.live || !/^https:\/\/(?:www\.)?broadwayscorecard\.com(?:\/|$)/.test(a.live)) return '--live must be an https://broadwayscorecard.com page (the real site)';
  if (!a.new) return '--new=<png path or URL of the new work> is required';
  if (!a.out) return '--out=<png path> is required';
  const w = Number(a.width || 390);
  if (!Number.isFinite(w) || w < 320 || w > 1600) return '--width must be between 320 and 1600';
  return null;
}

export function record(row, env = process.env) {
  const p = ledgerPath(env);
  if (!env.CLAUDE_CODE_SESSION_ID) console.error('visual-compare: CLAUDE_CODE_SESSION_ID is not set, so the thread gate cannot tie this record to your session.');
  mkdirSync(dirname(p), { recursive: true });
  appendFileSync(p, JSON.stringify({ at: new Date().toISOString(), session: env.CLAUDE_CODE_SESSION_ID || '', ...row }) + '\n');
  return p;
}

/** Earlier looks at pictures, newest last, so the same picture is not sent (and paid for) twice. */
function earlierLooks(env = process.env) {
  const p = ledgerPath(env);
  if (!existsSync(p)) return [];
  return readFileSync(p, 'utf8').split('\n').map((l) => { try { return JSON.parse(l).look; } catch { return null; } }).filter(Boolean);
}

/** ChatGPT and Gemini look at the new pictures; prints what they said and returns it for the ledger row. */
export async function outsideLook(pictures, a, io = {}) {
  console.log(`ChatGPT and Gemini are looking at ${pictures.length} picture(s)…`);
  let look;
  try { look = await reviewPictures(pictures, {
    context: typeof a.context === 'string' ? a.context : '', answer: typeof a['review-answer'] === 'string' ? a['review-answer'] : '',
    scope: JSON.stringify([a.live, a.new, a.selector, a['new-selector'], a.for]), previous: earlierLooks(), maxSlices: 24, requireAll: true, ...io,
  }); } catch (e) {
    // The comparison itself still counts; the gate then says the pictures were not seen.
    const miss = { looked: false, broken: [], improve: [], error: e.message };
    look = { ok: false, why: e.message, chatgpt: miss, gemini: miss };
  }
  for (const l of reportLines(look)) console.log(`  ${l}`);
  console.log(look.ok
    ? `Looked at. Fix what is real, then tell the owner in your message, for example: "${ownerLine(look)}"`
    : `HELD: ${look.why}. ${look.chatgpt.looked || look.gemini.looked ? 'If every broken point is a false alarm, re-run with --review-answer="<point by point, why>".' : 'Re-run it. If both stay down, the message may still go out when it says that neither ChatGPT nor Gemini could look.'}`);
  return look;
}

async function shoot(page, target, selector, width, full) {
  await page.setViewportSize({ width, height: 900 });
  if (/^https?:\/\//.test(target)) {
    await page.goto(target, { waitUntil: 'networkidle', timeout: 60000 }).catch(() => page.goto(target, { waitUntil: 'load', timeout: 60000 }));
  } else {
    const abs = resolve(target);
    if (!existsSync(abs)) throw new Error(`no such file: ${abs}`);
    if (/\.html?$/i.test(abs)) await page.goto(pathToFileURL(abs).href, { waitUntil: 'load' });
    else return { buf: readFileSync(abs), fit: true }; // already an image: shown at the column's phone width
  }
  if (full || selector) await loadAllImages(page);
  if (selector) {
    const el = page.locator(`${selector} >> visible=true`).first(); // the first one on screen at this width
    await el.waitFor({ timeout: 15000 });
    return el.screenshot();
  }
  // The first two phone screens by default (a full live page runs 25,000px tall); --full for all of it.
  return full ? page.screenshot({ fullPage: true }) : page.screenshot({ clip: { x: 0, y: 0, width, height: 1800 } });
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  const bad = validate(a);
  if (bad) { console.error(`visual-compare: ${bad}`); process.exit(1); }
  if (a.waive !== undefined) {
    const files = String(a.for).split(',').map((s) => s.trim()).filter(Boolean).map((s) => resolve(s));
    const images = files.filter((f) => IMAGE_RE.test(f) && existsSync(f));
    if (!images.length) console.error('No existing picture in --for, so ChatGPT and Gemini saw nothing. For an Artifact, add a screenshot of it to --for.');
    const look = images.length ? await outsideLook(images.map((file) => ({ file })), a) : null;
    const p = record({ kind: 'waiver', reason: a.waive.trim(), for: files, look });
    console.log(`Waiver recorded in ${p}. An independent review is still required before showing the owner.`);
    return;
  }
  const width = Number(a.width || 390);
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const { chromium } = require('playwright');
  const { launchExtras } = require('./lib/playwright-exe.js'); // the browser this container has (repo pins another Playwright)
  const browser = await chromium.launch(launchExtras(chromium));
  let newPicture;
  try {
    const page = await browser.newPage({ deviceScaleFactor: 2 });
    const live = await shoot(page, a.live, a.selector, width, a.full);
    const neu = await shoot(page, a.new, a['new-selector'], width, a.full);
    newPicture = Buffer.from(neu.buf || neu);
    const img = (b) => `data:image/png;base64,${Buffer.from(b.buf || b).toString('base64')}`;
    const col = (label, b) => `<div style="flex:1;min-width:0"><div style="font:600 15px system-ui;color:#fff;background:${label === 'LIVE SITE' ? '#2563eb' : '#db2777'};padding:6px 10px;border-radius:6px 6px 0 0">${label}</div><img ${b.fit ? 'data-fit ' : ''}style="max-width:100%;display:block;border:1px solid #333" src="${img(b)}"></div>`;
    await page.setViewportSize({ width: width * 2 + 48, height: 900 });
    await page.setContent(`<body style="margin:0;padding:16px;background:#111;display:flex;gap:16px;align-items:flex-start">${col('LIVE SITE', live)}${col('NEW', neu)}</body>`);
    await page.waitForFunction(() => [...document.images].every((i) => i.complete));
    // True size (shots are 2x), so a badge stays badge-sized next to a full email instead of being blown up.
    await page.evaluate(() => { for (const i of document.images) i.style.width = i.hasAttribute('data-fit') ? '100%' : `${i.naturalWidth / 2}px`; });
    mkdirSync(dirname(resolve(a.out)), { recursive: true });
    await page.screenshot({ path: resolve(a.out), fullPage: true });
  } finally { await browser.close(); }
  const newPath = /^https?:\/\//.test(a.new) ? a.new : resolve(a.new);
  const look = await outsideLook([{ buf: newPicture, label: `the new work at ${width}px wide` }], a);
  const p = record({ kind: 'compare', live: a.live, selector: a.selector || null, new: newPath, width, out: resolve(a.out), phone: width <= PHONE_MAX, look });
  console.log(`Side by side written to ${resolve(a.out)} (${statSync(resolve(a.out)).size} bytes) and recorded in ${p}.`);
  console.log('Open it and compare every element against the live site. Then get an independent review (/second-opinion or a review-panelist agent) before showing the owner.');
}

if (isMainModule(import.meta.url)) main().catch((e) => { console.error(`visual-compare: ${e.message}`); process.exit(1); });
