#!/usr/bin/env node
/**
 * scripts/adjustable-mockup.mjs (BRO-9797): a real site page with sliders the owner can move himself.
 *
 * Every size/spacing/color tweak used to cost a round trip on a fixed screenshot. This snapshots a real page
 * (never a re-creation), adds a panel of controls, a "Show today's" switch and "Copy choices", which he pastes
 * back in the thread. The output is one self-contained file: publish it as an Artifact.
 *
 *   node scripts/adjustable-mockup.mjs --url=https://broadwayscorecard.com/guides/best-broadway-musicals \
 *        --controls=controls.json --out=/mnt/project-files/x/mockup.html [--keep='main .card' --max=4] [--width=390]
 *
 * --keep + --max trim a long list to its first few items. controls.json:
 *   { "title": "Best musicals list", "controls": [
 *     { "id": "poster", "label": "Poster size", "type": "range", "min": 64, "max": 128, "step": 4, "value": 80, "unit": "px",
 *       "css": "main .card img { width: $v !important }" },
 *     { "id": "btn", "label": "Button color", "type": "choice", "value": "#f5c518",
 *       "options": [{ "label": "Gold", "value": "#f5c518" }, { "label": "White", "value": "#fff" }], "css": "..." },
 *     { "id": "cta", "label": "Button words", "type": "text", "value": "Get Tickets", "selector": "main .card .cta span" } ] }
 * "value" is today's live value; $v is replaced by the chosen value plus unit. Keep it to about six controls, and
 * never offer one for score badges (CLAUDE.md §5). Before he sees it: visual-compare.mjs + an independent review.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { isMainModule } from './lib/is-main-module.mjs';
import { parseArgs } from './visual-compare.mjs';

const require = createRequire(import.meta.url);

/** null when usable, else what is wrong. */
export function controlsProblem(spec) {
  const list = spec?.controls;
  if (!spec?.title) return 'needs a "title"';
  if (!Array.isArray(list) || !list.length) return 'needs a non-empty "controls" list';
  const ids = new Set();
  for (const c of list) {
    const at = `control "${c.id || c.label || '?'}"`;
    if (!/^[a-z][a-z0-9-]*$/.test(c.id || '') || !c.label) return `${at} needs a lowercase id and a label`;
    if (ids.has(c.id)) return `${at} is listed twice`;
    ids.add(c.id);
    if (/score-badge/.test(`${c.css} ${c.selector}`)) return `${at} changes the score badge, which never changes`;
    if (c.value === undefined) return `${at} needs "value", what the live page shows today`;
    if (c.type === 'text') { if (!c.selector) return `${at} needs a "selector"`; continue; }
    if (!String(c.css || '').includes('$v')) return `${at} needs "css" with $v in it`;
    if (/^\s*@/.test(c.css) || c.css.split('{').length !== 2) return `${at} needs one plain CSS rule: selector { ... }`;
    if (c.type === 'range') { if (!(c.min < c.max) || c.value < c.min || c.value > c.max) return `${at} needs min < max with value between them`; } else if (c.type === 'choice') { if (!c.options?.some((o) => o.value === c.value)) return `${at} must list today's value among its options`; } else return `${at} has unknown type ${c.type}`;
  }
  return null;
}

/** The styles for a set of choices. Untouched controls add nothing, so the start is exactly the live page. */
export function choicesCss(controls, picked) {
  return controls.filter((c) => c.css && picked[c.id] !== c.value)
    .map((c) => c.css.split('$v').join(`${picked[c.id]}${c.unit || ''}`)).join('\n');
}

/** What "Copy my choices" puts on the clipboard: changed settings only, with today's value beside each. */
export function choicesText(spec, picked) {
  const show = (c, v) => (c.type === 'choice' ? c.options.find((o) => o.value === v).label : `${v}${c.unit || ''}`);
  const rows = spec.controls.filter((c) => picked[c.id] !== c.value)
    .map((c) => `- ${c.label}: ${show(c, picked[c.id])} (today ${show(c, c.value)})`);
  return `My choices for "${spec.title}":\n${rows.length ? rows.join('\n') : '- Keep it as it is today'}`;
}

/** Runs in the mockup page. Shares choicesCss/choicesText with the tests by source, not by copy. */
function panel(spec) {
  const key = `mockup:${spec.title}:${JSON.stringify(spec.controls.map((c) => [c.id, c.value]))}`;
  const today = Object.fromEntries(spec.controls.map((c) => [c.id, c.value]));
  let picked = { ...today };
  try {
    const saved = JSON.parse(localStorage.getItem(key)) || {};
    for (const c of spec.controls) {
      const v = saved[c.id];
      if (c.type === 'range' ? typeof v === 'number' && v >= c.min && v <= c.max : c.type === 'choice' ? c.options.some((o) => o.value === v) : typeof v === 'string') picked[c.id] = v;
    }
  } catch { /* storage is a convenience only */ }
  const el = (tag, props = {}, ...kids) => { const n = Object.assign(document.createElement(tag), props); n.append(...kids); return n; };
  const style = document.head.appendChild(el('style'));
  const outs = {};
  let peek = false;
  const original = new Map();
  const apply = () => {
    const now = peek ? today : picked;
    style.textContent = choicesCss(spec.controls, now);
    for (const c of spec.controls) {
      if (c.type === 'text') {
        for (const n of document.querySelectorAll(c.selector)) {
          if (!original.has(n)) original.set(n, n.textContent);
          n.textContent = now[c.id] === c.value ? original.get(n) : now[c.id];
        }
      }
      if (outs[c.id]) outs[c.id](picked[c.id]);
    }
    try { localStorage.setItem(key, JSON.stringify(picked)); } catch { /* same */ }
  };
  const set = (id, v) => { picked[id] = v; if (peek) flip(); else apply(); };
  const rows = spec.controls.map((c) => {
    const id = `mk-${c.id}`;
    const val = el('output');
    if (c.type === 'choice') {
      const btns = c.options.map((o) => el('button', { type: 'button', textContent: o.label, onclick: () => set(c.id, o.value) }));
      outs[c.id] = (v) => btns.forEach((b, i) => b.setAttribute('aria-pressed', String(c.options[i].value === v)));
      const group = el('div', { className: 'mk-opts' }, ...btns);
      group.setAttribute('role', 'group'); group.setAttribute('aria-label', c.label);
      return el('div', { className: 'mk-row' }, group);
    }
    const input = el('input', c.type === 'range' ? { type: 'range', id, min: c.min, max: c.max, step: c.step || 1 } : { type: 'text', id });
    input.oninput = () => set(c.id, c.type === 'range' ? Number(input.value) : input.value);
    outs[c.id] = (v) => { if (input.value !== String(v)) input.value = v; val.textContent = c.type === 'range' ? `${v}${c.unit || ''}` : ''; };
    input.setAttribute('aria-label', c.label);
    return el('div', { className: 'mk-row' }, input, val);
  });
  // One control at a time, like a photo editor: showing all of them hid the page being judged.
  const chips = spec.controls.map((c, i) => el('button', { type: 'button', textContent: c.label, onclick: () => pick(i) }));
  const pick = (i) => {
    rows.forEach((r, k) => { r.hidden = k !== i; });
    chips.forEach((b, k) => b.setAttribute('aria-pressed', String(k === i)));
    chips[i].scrollIntoView({ block: 'nearest', inline: 'center' });
  };
  const seeBtn = el('button', { type: 'button', onclick: () => flip() });
  const flip = () => { peek = !peek; seeBtn.textContent = peek ? 'Show mine' : "Show today's"; seeBtn.setAttribute('aria-pressed', String(peek)); apply(); };
  const box = el('textarea', { readOnly: true, hidden: true, rows: 3 });
  box.setAttribute('aria-label', 'Your choices');
  const copy = el('button', { type: 'button', className: 'mk-main', textContent: 'Copy choices' });
  copy.onclick = async () => {
    const text = choicesText(spec, picked);
    let ok = false;
    try { await navigator.clipboard.writeText(text); ok = true; } catch {
      // A sandboxed frame can block the clipboard; the old command often still works there.
      box.hidden = false; box.value = text; box.focus(); box.setSelectionRange(0, text.length); box.scrollTop = 0;
      try { ok = document.execCommand('copy'); } catch { /* the box stays open for a long press */ }
    }
    box.hidden = help.hidden = ok;
    if (ok) { copy.textContent = 'Copied'; setTimeout(() => { copy.textContent = 'Copy choices'; }, 4000); }
  };
  const help = el('p', { className: 'mk-help', hidden: true, textContent: 'Press and hold the text above, then tap Copy.' });
  const reset = el('button', { type: 'button', textContent: 'Start over', onclick: () => { picked = { ...today }; if (peek) flip(); else apply(); } });
  const root = el('details', { id: 'mk', open: true }, el('summary', { textContent: 'Adjust the design (links and menus are off)' }),
    el('div', { className: 'mk-chips' }, ...chips), el('div', { className: 'mk-body' }, ...rows), el('div', { className: 'mk-foot' }, seeBtn, reset, copy, box, help));
  document.body.append(root);
  seeBtn.textContent = "Show today's";
  pick(0);
  const pad = () => { document.body.style.paddingBottom = `${root.offsetHeight + 16}px`; };
  new ResizeObserver(pad).observe(root);
  document.addEventListener('click', (e) => { if (e.target.closest?.('a') && !root.contains(e.target)) e.preventDefault(); }, true);
  apply();
  // Open on the part being adjusted, not on the top of a long page.
  const c0 = spec.controls[0];
  const first = document.querySelector(c0.selector || c0.css.slice(0, c0.css.indexOf('{')).trim());
  document.documentElement.style.scrollBehavior = 'auto';
  if (first) scrollTo(0, first.getBoundingClientRect().top + scrollY - 110);
}

const PANEL_CSS = `
#mk{position:fixed;inset:auto 0 0 0;z-index:2147483647;margin:0 auto;max-width:520px;background:#1c1c1f;color:#f4f4f5;border:1px solid #47474d;border-bottom:0;border-radius:14px 14px 0 0;font:16px/1.4 system-ui,sans-serif;box-shadow:0 -8px 30px #000a}
#mk *{box-sizing:border-box;font:inherit;color:inherit}
#mk summary{padding:10px 16px;font-size:14px;cursor:pointer;min-height:44px}
#mk .mk-chips{display:flex;gap:8px;overflow-x:auto;padding:2px 16px 8px;scrollbar-width:none}
#mk .mk-chips button{flex:none;white-space:nowrap}
#mk .mk-body{padding:0 16px}
#mk .mk-row{display:flex;align-items:center;gap:12px;min-height:52px}
#mk output{min-width:48px;text-align:right}#mk output:empty{display:none}
#mk input[type=range]{flex:1;height:44px;margin:0;accent-color:#f5c518}
#mk input[type=text],#mk textarea{background:#101012;border:1px solid #5b5b63;border-radius:8px;padding:9px 10px;width:100%}
#mk .mk-opts{display:flex;flex-wrap:wrap;gap:8px}
#mk button{min-height:44px;padding:8px 14px;border-radius:10px;border:1px solid #5b5b63;background:#2a2a2f;cursor:pointer}
#mk button[aria-pressed=true]{border-color:#f5c518;box-shadow:inset 0 0 0 1px #f5c518}
#mk .mk-foot{display:flex;flex-wrap:wrap;gap:8px;padding:8px 16px 14px;border-top:1px solid #38383d}
#mk .mk-foot button{flex:1 1 0;padding:8px 6px;font-size:15px;white-space:nowrap}#mk .mk-foot .mk-main{background:#f5c518;color:#111;font-weight:600}
#mk .mk-help{margin:0;font-size:14px}#mk [hidden]{display:none!important}
#mk :focus-visible{outline:2px solid #fff;outline-offset:2px}`;

/** The finished page: the snapshot, then the panel after it. */
export function buildMockup(snapshot, spec) {
  const data = JSON.stringify(spec).replace(/</g, '\\u003c');
  const js = `{${choicesCss}\n${choicesText}\n(${panel})(${data});}`;
  const add = `<style>${PANEL_CSS}</style><script>${js}</script>`;
  const at = snapshot.lastIndexOf('</body>');
  return at < 0 ? snapshot + add : snapshot.slice(0, at) + add + snapshot.slice(at);
}

/** Runs in the live page: trims, inlines and disarms it, and returns its HTML. */
export async function freeze({ keep, max, title }) {
  if (keep) [...document.querySelectorAll(keep)].slice(max).forEach((n) => n.remove());
  const toData = async (url, size) => {
    const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error(`${res.status} ${url}`);
    const blob = await res.blob();
    if (size && /^image\/(?!svg)/.test(blob.type)) {
      const bmp = await createImageBitmap(blob);
      const k = Math.min(1, size / bmp.width);
      const cv = Object.assign(document.createElement('canvas'), { width: bmp.width * k, height: bmp.height * k });
      cv.getContext('2d').drawImage(bmp, 0, 0, cv.width, cv.height);
      return cv.toDataURL('image/webp', 0.85);
    }
    return new Promise((ok) => { const r = new FileReader(); r.onload = () => ok(r.result); r.readAsDataURL(blob); });
  };
  const missed = [];
  for (const img of document.images) {
    const src = img.currentSrc || img.src;
    ['srcset', 'sizes', 'loading'].forEach((a) => img.removeAttribute(a));
    img.closest('picture')?.querySelectorAll('source').forEach((s) => s.remove());
    if (!src || src.startsWith('data:')) continue;
    try { img.src = await toData(src, Math.max(480, img.clientWidth * 3)); } catch { missed.push(src); }
  }
  let css = '';
  for (const sheet of document.styleSheets) {
    let rules;
    try { rules = [...sheet.cssRules]; } catch { throw new Error(`cannot read the stylesheet ${sheet.href}, so the copy would not look like the page`); }
    for (const r of rules) {
      let text = r.cssText;
      // Only fonts the page really used; everything else would add megabytes.
      if (r.type === CSSRule.FONT_FACE_RULE && ![...document.fonts].some((f) => f.status === 'loaded' && f.unicodeRange === (r.style.getPropertyValue('unicode-range') || 'U+0-10FFFF') && f.family.replace(/["']/g, '') === r.style.fontFamily.replace(/["']/g, ''))) continue;
      for (const [whole, u] of [...text.matchAll(/url\("?([^")]+)"?\)/g)]) {
        if (u.startsWith('data:')) continue;
        try { text = text.replace(whole, `url("${await toData(new URL(u, sheet.href || location.href))}")`); } catch { missed.push(u); }
      }
      css += `${text}\n`;
    }
  }
  document.querySelectorAll('script,noscript,iframe,template,link,meta,style').forEach((n) => n.remove());
  document.querySelectorAll('a').forEach((a) => { a.setAttribute('href', '#'); a.removeAttribute('target'); });
  for (const n of document.querySelectorAll('*')) for (const a of [...n.attributes]) if (/^on/i.test(a.name)) n.removeAttribute(a.name);
  document.title = title;
  const st = document.createElement('style'); st.textContent = css;
  const cs = document.createElement('meta'); cs.setAttribute('charset', 'utf-8');
  const vp = document.createElement('meta'); vp.name = 'viewport'; vp.content = 'width=device-width,initial-scale=1';
  document.head.prepend(cs, vp); document.head.append(st);
  return { html: `<!DOCTYPE html>\n${document.documentElement.outerHTML}`, missed };
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  if (!a.url || !a.controls || !a.out) throw new Error('--url, --controls and --out are required');
  const spec = JSON.parse(readFileSync(a.controls, 'utf8'));
  const bad = controlsProblem(spec);
  if (bad) throw new Error(`${a.controls}: ${bad}`);
  const { chromium } = require('playwright');
  const { launchExtras } = require('./lib/playwright-exe.js');
  const browser = await chromium.launch(launchExtras(chromium));
  try {
    const page = await browser.newPage({ viewport: { width: Number(a.width || 390), height: 844 }, bypassCSP: true });
    await page.goto(a.url, { waitUntil: 'load', timeout: 45000 });
    await page.waitForTimeout(1500);
    const { html, missed } = await page.evaluate(freeze, { keep: a.keep || '', max: Number(a.max || 4), title: spec.title });
    for (const c of spec.controls) {
      const sel = c.selector || c.css.slice(0, c.css.indexOf('{')).trim();
      if (!(await page.locator(sel).count())) throw new Error(`control "${c.id}" matches nothing on the trimmed page: ${sel}`);
      // Replacing the words would wipe out an icon or span inside, so point at the element holding only text.
      if (c.type === 'text' && await page.locator(sel).evaluateAll((ns) => ns.some((n) => n.children.length))) throw new Error(`control "${c.id}" must point at an element holding only text: ${sel}`);
      if (await page.locator(sel).evaluateAll((ns) => ns.some((n) => n.closest('.score-badge') || n.matches(':has(> .score-badge)')))) throw new Error(`control "${c.id}" reaches a score badge, which never changes: ${sel}`);
      const live = c.type === 'text' ? (await page.locator(sel).first().textContent()).trim() : null;
      if (live !== null && live !== c.value) throw new Error(`control "${c.id}": "value" must be today's words, which are "${live}"`);
    }
    const out = resolve(a.out);
    mkdirSync(dirname(out), { recursive: true });
    const doc = buildMockup(html, spec);
    writeFileSync(out, doc);
    console.log(`Mockup written to ${out} (${Math.round(doc.length / 1024)} KB).`);
    if (missed.length) console.log(`Could not inline ${missed.length} file(s): ${missed.slice(0, 5).join(', ')}`);
  } finally { await browser.close(); }
}

if (isMainModule(import.meta.url)) main().catch((e) => { console.error(`adjustable-mockup: ${e.message}`); process.exit(1); });
