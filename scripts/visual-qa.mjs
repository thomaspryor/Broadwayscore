#!/usr/bin/env node
// scripts/visual-qa.mjs — local multi-width screenshot sweep + optional two-model LLM review
//
// Forcing function for visual QA. Run before pushing UI changes so the agent
// (and the user) can SEE the change at multiple breakpoints + at full pixel
// resolution. The companion hook (.claude/hooks/pre-push-visual-gate.sh)
// checks the verdict for the source being pushed and applies the existing
// fix-only exception and scoped owner approvals. See /visual-qa Step 5.
//
// CLI:
//   --url <required>            localhost URL of the running dev server
//   --paths <comma-sep>         routes to capture (default "/")
//   --elements <css-selectors>  comma-separated selectors to crop at full size per viewport
//   --refs <paths|"none">       comma-separated reference images for LLM review (or omit)
//   --review-answer <text>      why the things both models called broken are not real problems
//   --branch <name>             defaults to current git branch
//   --out <dir>                 defaults to .claude/visual-qa/<branch>/
//
// Exit codes: 0 success/PASS, 1 bad args, 2 dev-server unreachable / LLM FAIL
//
// See sprint-plan-visual-qa-gate.md and .claude/skills/visual-qa/SKILL.md.

import './lib/llm-usage-install.js'; // LLM spend meter: keep it the first import (BRO-5043)
import { execSync, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, statSync, rmSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import models from './lib/models.js';
import { computeContentHash, generateRunId, VERDICT_SCHEMA_VERSION } from './lib/verdict-hash.mjs';
import { parseDemoFeatures, detectFlagGatedChangedFiles } from './lib/visual-qa-flag-awareness.mjs';
import { rolePromptHeader, parseVerdictJson } from './lib/visual-qa-prompt.mjs';
import { OWNER_APPROVAL_INSTRUCTION, FAILED_VISUAL_INSTRUCTION, DEMO_SCOPE_INSTRUCTION } from './lib/visual-qa-agent-instructions.mjs';
import { WIDTHS, AD_NETWORK_URL_RE, launchChromium } from './lib/visual-capture.mjs';
import { devServerReachable } from './lib/dev-server-reachable.mjs';
import { isMainModule } from './lib/is-main-module.mjs';
import { probeOpenMenus } from './lib/open-menu-probe.mjs';
import { probeEdgeClips, edgeClipLine } from './lib/edge-clip-probe.mjs';
import { askOpenAI, askGemini, reviewPictures, reportLines } from './lib/picture-review.mjs';
import { loadAllImages } from './lib/load-all-images.mjs';

// BRO-7849: cloud-visual-qa.mjs waits on this same check before it starts a capture.
export { devServerReachable };

// Load .env into process.env without external dotenv dependency.
// Only sets keys not already in env (so explicit env overrides .env).
function loadDotenv(path = '.env') {
  if (!existsSync(path)) return;
  try {
    const lines = readFileSync(path, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (!m) continue;
      const key = m[1];
      let val = m[2];
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (!(key in process.env)) process.env[key] = val;
    }
  } catch { /* ignore */ }
}
loadDotenv();

// Widths, ad-host regex and Chromium launch are shared with visual-identical.mjs (BRO-7491).

function parseArgs(argv) {
  const args = {
    url: null,
    paths: ['/'],
    elements: [],
    refs: null,
    refRoles: null, // null → all default to 'goal'; otherwise aligned with refs[]
    reviewAnswer: '',
    branch: null,
    out: null,
    features: null, // null → not explicitly passed; falls back to process.env.NEXT_PUBLIC_FEATURES
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { args.help = true; continue; }
    const eq = a.indexOf('=');
    let key, val;
    if (eq >= 0) {
      key = a.slice(0, eq).replace(/^--/, '');
      val = a.slice(eq + 1);
    } else if (a.startsWith('--')) {
      key = a.slice(2);
      val = argv[++i];
    } else {
      continue;
    }
    if (key === 'url') args.url = val;
    else if (key === 'paths') args.paths = val.split(',').map(s => s.trim()).filter(Boolean);
    else if (key === 'elements') args.elements = val.split(',').map(s => s.trim()).filter(Boolean);
    else if (key === 'refs') args.refs = val === 'none' ? null : val.split(',').map(s => s.trim()).filter(Boolean);
    else if (key === 'ref-roles' || key === 'ref-role') {
      // Comma-separated per-ref roles aligned with --refs. Accepts 'goal' or 'before'.
      //   --refs a.png,b.png --ref-roles goal,before
      // Or a single value applies to all refs.
      args.refRoles = val.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
    }
    else if (key === 'review-answer') args.reviewAnswer = val || '';
    else if (key === 'branch') args.branch = val;
    else if (key === 'out') args.out = val;
    else if (key === 'features') args.features = val.split(',').map(s => s.trim()).filter(Boolean);
  }
  return args;
}

function normalizeRefRoles(refs, requestedRoles) {
  if (!refs || refs.length === 0) return [];
  if (!requestedRoles || requestedRoles.length === 0) {
    return refs.map(() => 'goal');
  }
  // Validate values.
  const valid = new Set(['goal', 'before']);
  const bad = requestedRoles.find(r => !valid.has(r));
  if (bad) {
    throw new Error(`--ref-roles: unknown role "${bad}". Allowed: goal, before`);
  }
  if (requestedRoles.length === 1) {
    return refs.map(() => requestedRoles[0]);
  }
  if (requestedRoles.length !== refs.length) {
    throw new Error(`--ref-roles count (${requestedRoles.length}) must equal --refs count (${refs.length}), or be exactly 1.`);
  }
  return requestedRoles;
}

function printHelp() {
  console.log(`Usage: node scripts/visual-qa.mjs --url=<localhost-url> [options]

Required:
  --url <url>               localhost URL of the dev server (https://, file://, prod
                            URLs are rejected — gate is "local preview before push")

Options:
  --paths <a,b,c>           comma-separated routes; default "/"
  --elements <sel,sel>      CSS selectors to crop at full pixel resolution per viewport.
                            Use this for anything the agent needs to legibility-check
                            (a thumbnail-Read of a 5-width full-page screenshot is the
                            silent-PASS root cause).
  --review-answer <text>    ChatGPT and Gemini look at the finished pictures on every run without --refs. When both
                            call something broken and it is not a real problem, say why here (the owner sees it).
  --refs <path,path|none>   reference design images for LLM diff review (GPT-4o + Gemini).
                            Omit OR pass "none" to skip LLM review (structural-only verdict).
  --ref-roles <r1,r2,...>   per-reference role aligned with --refs. Values: goal | before.
                            Single value applies to all refs. Default: goal (current).
                              - goal:   impl MUST match this reference
                              - before: impl MUST differ from this reference (requested change).
  --branch <name>           git branch (defaults to current). Used in output dir naming.
  --out <dir>               output directory (defaults to .claude/visual-qa/<branch>/)
  --features <a,b,c>        NEXT_PUBLIC_FEATURES the dev server was started with. Defaults to
                            this process's own NEXT_PUBLIC_FEATURES env (best-effort — only
                            correct if the dev server shares the same .env). Recorded in
                            verdict.json and cross-checked against changed files gated behind
                            a DEMO_FEATURES-only flag (src/config/feature-flags.ts) — see
                            memory/feedback_visual_qa_dev_server_in_worktree.md item 4.

Widths swept (fixed): ${WIDTHS.join(', ')}

Exit codes:
  0  success / overall PASS
  1  bad args
  2  dev server unreachable OR LLM review returned FAIL OR localhost-only violation
`);
}

function getCurrentBranch() {
  try {
    return execSync('git branch --show-current', { encoding: 'utf8' }).trim() || 'no-branch';
  } catch {
    return 'no-branch';
  }
}

function slugify(s) {
  // diacritic-guard-ok: s is a route path or CSS selector we write, used only as a filename
  return s.replace(/[^a-z0-9]+/gi, '_').replace(/^_+|_+$/g, '') || 'root';
}

async function captureWithRetry(page, attempts, action, label) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try { return await action(); }
    catch (err) {
      lastErr = err;
      console.error(`[visual-qa] ${label} attempt ${i + 1} failed: ${err?.message}`);
    }
  }
  throw lastErr;
}

// In-browser overflow probe: returns selectors for elements whose content
// is clipped horizontally or vertically by their box. Catches the FeaturedSpot
// "HISTORICAL ACCURA" silent failure (one-line pill in a constrained grid
// column with whitespace-nowrap on long text).
//
// The +1 tolerance absorbs sub-pixel rounding; the parent-overflow:hidden
// guard scopes to clipping the user would actually SEE (not internal
// scroll-containers that are scrollable by design).
function overflowProbeScript() {
  const PROBE = () => {
    const out = [];
    const seen = new Set();
    const all = document.querySelectorAll('*');
    for (const el of all) {
      const sw = el.scrollWidth, cw = el.clientWidth;
      const sh = el.scrollHeight, ch = el.clientHeight;
      const xClip = sw > cw + 1;
      const yClip = sh > ch + 1;
      if (!xClip && !yClip) continue;
      if (el === document.body || el === document.documentElement) continue;

      const cs = getComputedStyle(el);

      // Skip screen-reader-only (sr-only): clientWidth/Height ≤ 4 means the
      // element is intentionally hidden visually but kept in DOM for a11y.
      if (cw <= 4 && ch <= 4) continue;
      // Skip invisible / display-none
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      // Skip clip-path-based sr-only (skip-to-content links and similar).
      // The CSS `clip` property is deprecated but still used; `clip-path` is modern.
      if (cs.clip && cs.clip !== 'auto' && cs.clip !== 'none') continue;
      if (cs.clipPath && cs.clipPath !== 'none') continue;

      // Skip intentional text-truncate (overflow content rendered as ellipsis
      // is a design choice, not a bug). Check self AND parent — Tailwind's
      // `truncate` puts overflow:hidden on the element + text-overflow:ellipsis.
      const selfEllipsis = cs.textOverflow === 'ellipsis' && (cs.overflowX === 'hidden' || cs.overflowX === 'clip');
      if (selfEllipsis) continue;
      // Same for multi-line truncation: Tailwind `line-clamp-N` sets
      // -webkit-line-clamp and draws the ellipsis on the last line, so the
      // overflow is the design (e.g. 2-line titles under poster cards).
      const lineClamp = cs.webkitLineClamp || cs.getPropertyValue('-webkit-line-clamp');
      if (lineClamp && lineClamp !== 'none') continue;

      // Skip if the immediate parent is a scroll container (overflow-x:auto/scroll)
      // — that's a carousel/scroller pattern where content > viewport is the design.
      const parent = el.parentElement;
      if (parent) {
        const pcs = getComputedStyle(parent);
        if (pcs.overflowX === 'auto' || pcs.overflowX === 'scroll') continue;
        if (pcs.overflowY === 'auto' || pcs.overflowY === 'scroll') continue;
      }

      // Determine if the element is actually clipped (parent overflow:hidden
      // or self overflow:hidden / clip), vs. legitimately scrollable.
      const overflowX = cs.overflowX;
      const overflowY = cs.overflowY;
      const selfClips = overflowX === 'hidden' || overflowX === 'clip' || overflowY === 'hidden' || overflowY === 'clip';
      let ancestorClips = false;
      for (let p = el.parentElement; p; p = p.parentElement) {
        const pcs = getComputedStyle(p);
        if (pcs.overflowX === 'hidden' || pcs.overflowX === 'clip' || pcs.overflowY === 'hidden' || pcs.overflowY === 'clip') {
          ancestorClips = true; break;
        }
      }
      if (!selfClips && !ancestorClips) continue;
      // Build a short selector path
      function shortSel(node) {
        if (!node || node.nodeType !== 1) return '';
        let s = node.tagName.toLowerCase();
        if (node.id) s += '#' + node.id;
        if (node.className && typeof node.className === 'string') {
          const cls = node.className.trim().split(/\s+/).slice(0, 2).join('.');
          if (cls) s += '.' + cls;
        }
        return s;
      }
      const path = [];
      let cur = el;
      while (cur && cur !== document.body && path.length < 4) {
        path.unshift(shortSel(cur));
        cur = cur.parentElement;
      }
      const sel = path.join(' > ');
      if (seen.has(sel)) continue;
      seen.add(sel);
      const text = (el.textContent || '').trim().slice(0, 60);
      out.push({
        selector: sel,
        xClip,
        yClip,
        scrollWidth: sw,
        clientWidth: cw,
        scrollHeight: sh,
        clientHeight: ch,
        textPreview: text,
      });
      if (out.length >= 25) break; // cap report size
    }
    return out;
  };
  return `(${PROBE.toString()})()`;
}

async function captureScreenshots({ url, paths, branch, outDir, elements }) {
  const browser = await launchChromium();
  const screenshots = [];
  const elementCrops = [];
  const overflowReport = [];
  const redirectReport = [];
  const menuReport = [];
  const edgeClipReport = [];
  try {
    for (const path of paths) {
      const pathSlug = slugify(path);
      for (const width of WIDTHS) {
        const dir = join(outDir, pathSlug);
        mkdirSync(dir, { recursive: true });
        const context = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 1 });
        // Never load or count a real ad (BRO-5893): the bwsc_noads cookie
        // opts AdSlot out, and Google's ad hosts are aborted outright.
        await context.addCookies([{ name: 'bwsc_noads', value: '1', url }]);
        // Owner-only pages (/admin/*): sign in with a LOCAL dev token (BRO-7348). Never a production token.
        if (process.env.VISUAL_QA_ADMIN_TOKEN) await context.addCookies([{ name: 'admin_token', value: process.env.VISUAL_QA_ADMIN_TOKEN, url }]);
        await context.route(AD_NETWORK_URL_RE, (route) => route.abort('blockedbyclient'));
        const page = await context.newPage();
        try {
          await captureWithRetry(page, 2, async () => {
            await page.goto(url + path, { waitUntil: 'load', timeout: 15000 });
            // Belt-and-suspenders: 'load' fires when network requests for the
            // initial HTML resolve, but client-side hydration may still be
            // running. 'networkidle' is deprecated/flaky in Playwright so we
            // use a small fixed wait instead.
            await page.waitForTimeout(2000);
          }, `goto ${path} @ ${width}`);

          // Client-side redirects (feature-flag gates, auth guards, dead
          // routes) land the browser somewhere else AFTER 'load' fires, so
          // the goto() above succeeds while the screenshot below silently
          // captures the WRONG page. Compare pathname+search, not full URL
          // (origin can differ on redirect to a different host/port) and not
          // trailing-slash-sensitive. A session burned ~1hr on exactly this:
          // /test/rating-editor-fixture bounced to '/' via a feature-flag
          // guard, and every screenshot + overflow probe below was quietly
          // auditing the homepage instead (2026-07-21).
          const expected = new URL(url + path);
          const actual = new URL(page.url());
          const norm = u => u.pathname.replace(/\/$/, '') + u.search;
          if (norm(actual) !== norm(expected)) {
            redirectReport.push({ path, viewport: width, expected: path, actual: actual.pathname + actual.search });
          }

          const file = join(dir, `${width}.png`);
          await loadAllImages(page);
          await page.screenshot({ path: file, fullPage: true });
          screenshots.push({ path, width, file });

          // Structural overflow probe — runs in the page, fast (<200ms typical).
          try {
            const clipped = await page.evaluate(overflowProbeScript());
            for (const item of clipped) {
              overflowReport.push({ path, viewport: width, ...item });
            }
          } catch (err) {
            console.error(`[visual-qa] WARN: overflow probe failed at ${path} @ ${width}: ${err?.message}`);
          }

          // Content cut off by the screen edge (BRO-10287). Fails the run. Off: VISUAL_QA_EDGE_PROBE=0
          if (process.env.VISUAL_QA_EDGE_PROBE !== '0') {
            try {
              edgeClipReport.push(...await probeEdgeClips(page, { path, viewport: width }));
            } catch (err) {
              console.error(`[visual-qa] WARN: edge-clip probe failed at ${path} @ ${width}: ${err?.message}`);
            }
          }

          for (const sel of elements) {
            try {
              const locator = page.locator(sel).first();
              if (await locator.count() === 0) {
                console.error(`[visual-qa] WARN: element "${sel}" not found at ${path} @ ${width}`);
                continue;
              }
              const cropFile = join(dir, `${width}__${slugify(sel)}.png`);
              await locator.screenshot({ path: cropFile });
              // Geometry digest: bounding box at capture time. Layout collapses
              // (e.g. badge width going from 80px → 40px) always rotate the
              // contentHash even if pixel-bytes happen to compress similarly.
              let geometry = null;
              try {
                const box = await locator.boundingBox();
                if (box) geometry = {
                  w: Math.round(box.width), h: Math.round(box.height),
                  x: Math.round(box.x), y: Math.round(box.y),
                };
              } catch { /* ignore — best-effort */ }
              elementCrops.push({ path, width, selector: sel, file: cropFile, geometry });
            } catch (err) {
              console.error(`[visual-qa] WARN: crop failed for "${sel}" @ ${width}: ${err?.message}`);
            }
          }

          // Open-menu probe (BRO-9113): screenshots show every menu closed, so a
          // dropdown opening UNDER the next card passed review. Runs last: it
          // clicks buttons, so the screenshots and crops above stay untouched.
          // VISUAL_QA_MENU_PROBE=0 turns it off.
          if (process.env.VISUAL_QA_MENU_PROBE !== '0') {
            try {
              menuReport.push(...await probeOpenMenus(page, { path, viewport: width }));
            } catch (err) {
              console.error(`[visual-qa] WARN: open-menu probe failed at ${path} @ ${width}: ${err?.message}`);
            }
          }
        } finally {
          await context.close();
        }
      }
    }
  } finally {
    await browser.close();
  }
  return { screenshots, elementCrops, overflowReport, redirectReport, menuReport, edgeClipReport };
}

// ── LLM review ──────────────────────────────────────────────────────────────
// The prompts (checklist, BEFORE-role handling) and the verdict parser live in
// scripts/lib/visual-qa-prompt.mjs (BRO-5555).
function imageToBase64(path) {
  return readFileSync(path).toString('base64');
}

async function reviewWithOpenAI({ refPaths, refRoles, implPaths, apiKey, model = 'gpt-5.4-mini' }) {
  const roles = refRoles && refRoles.length === refPaths.length ? refRoles : refPaths.map(() => 'goal');
  const refBlocks = [];
  for (let i = 0; i < refPaths.length; i++) {
    refBlocks.push({ type: 'text', text: `REFERENCE #${i + 1} (role=${roles[i].toUpperCase()}):` });
    refBlocks.push({ type: 'image_url', image_url: { url: `data:image/png;base64,${imageToBase64(refPaths[i])}` } });
  }
  const messages = [{
    role: 'system',
    content: rolePromptHeader(roles),
  }, {
    role: 'user',
    content: [
      ...refBlocks,
      { type: 'text', text: `\nIMPLEMENTATION screenshots at multiple widths follow:` },
      ...implPaths.map(p => ({ type: 'image_url', image_url: { url: `data:image/png;base64,${imageToBase64(p)}` } })),
      { type: 'text', text: '\nReturn the verdict JSON now.' },
    ],
  }];

  // gpt-5.4-mini rejects max_tokens (400: unsupported_parameter); max_completion_tokens
  // works for it and for gpt-4o/-mini alike.
  const content = await askOpenAI({ messages, model, apiKey, timeoutMs: 60000, max_completion_tokens: 2048, temperature: 0 });
  return parseVerdictJson(content, { beforeOnly: roles.length > 0 && roles.every(r => r === 'before') });
}

async function reviewWithGemini({ refPaths, refRoles, implPaths, apiKey, model = models.GEMINI_PRO }) {
  const roles = refRoles && refRoles.length === refPaths.length ? refRoles : refPaths.map(() => 'goal');
  const parts = [{ text: rolePromptHeader(roles) }];
  for (let i = 0; i < refPaths.length; i++) {
    parts.push({ text: `\nREFERENCE #${i + 1} (role=${roles[i].toUpperCase()}):` });
    parts.push({ inlineData: { mimeType: 'image/png', data: imageToBase64(refPaths[i]) } });
  }
  parts.push({ text: '\nIMPLEMENTATION screenshots at multiple widths:' });
  for (const p of implPaths) parts.push({ inlineData: { mimeType: 'image/png', data: imageToBase64(p) } });
  parts.push({ text: '\nReturn the verdict JSON now.' });

  // The Pro-class model (models.js GEMINI_PRO) thinks by default (BRO-7511).
  // Omit thinkingConfig to use the model's default budget. maxOutputTokens
  // must cover thinking tokens TOO: at 2048 the model's thoughts alone hit
  // the cap and it returned no content (finishReason=MAX_TOKENS, empty
  // candidates) on multi-ref reviews. 8192 leaves room for both.
  const content = await askGemini({ parts, model, apiKey, timeoutMs: 60000, generationConfig: { temperature: 0, maxOutputTokens: 8192 } });
  return parseVerdictJson(content, { beforeOnly: roles.length > 0 && roles.every(r => r === 'before') });
}

// Wraps a single LLM call with one retry + fail-closed error capture.
async function safeLLMReview(label, fn) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const result = await fn();
      return { ...result, attempts: attempt };
    } catch (err) {
      console.error(`[visual-qa] ${label} attempt ${attempt} failed: ${err.message}`);
      if (attempt === 2) {
        // Fail-closed: any error → FAIL verdict, surface error so caller knows
        return { verdict: 'FAIL', issues: [`${label} provider error: ${err.message}`], error: err.message, attempts: attempt };
      }
    }
  }
}

/** What the outside reviewers see: the crops of the changed parts at three widths plus each whole phone page. */
export function finishedPictures({ screenshots, elementCrops }) {
  const at = (list) => (list || []).filter((x) => [360, 768, 1440].includes(x.width));
  const crops = at(elementCrops).map((c) => ({ file: c.file, label: `${c.path} at ${c.width}px wide, part of the page (${c.selector})` }));
  const pages = at(screenshots).map((s) => ({ file: s.file, label: `${s.path} at ${s.width}px wide, whole page from the top` }));
  return crops.length ? [...crops, ...pages.filter((_, i) => at(screenshots)[i].width === 360)] : pages;
}

async function runLLMReview({ refPaths, refRoles, screenshots, elementCrops }) {
  // Prefer element crops (per-viewport, tight to the changed UI) over full-page
  // screenshots — the latter trigger hallucination on dynamic content
  // (scores, dates, titles) that differs between ref-capture-time and now.
  let implPaths;
  if (elementCrops && elementCrops.length > 0) {
    // Use crops at 3 representative widths.
    const REVIEW_WIDTHS = new Set([360, 768, 1440]);
    implPaths = elementCrops
      .filter(c => REVIEW_WIDTHS.has(c.width))
      .map(c => c.file);
  } else {
    const REVIEW_WIDTHS = new Set([360, 768, 1440]);
    implPaths = screenshots
      .filter(s => REVIEW_WIDTHS.has(s.width))
      .map(s => s.file);
  }
  if (implPaths.length === 0) return null;

  const openaiKey = process.env.OPENAI_API_KEY;
  const geminiKey = process.env.GEMINI_API_KEY;

  const [openai, gemini] = await Promise.all([
    openaiKey
      ? safeLLMReview('openai', () => reviewWithOpenAI({ refPaths, refRoles, implPaths, apiKey: openaiKey }))
      : Promise.resolve({ verdict: 'FAIL', issues: ['OPENAI_API_KEY missing'], error: 'missing-key' }),
    geminiKey
      ? safeLLMReview('gemini', () => reviewWithGemini({ refPaths, refRoles, implPaths, apiKey: geminiKey }))
      : Promise.resolve({ verdict: 'FAIL', issues: ['GEMINI_API_KEY missing'], error: 'missing-key' }),
  ]);

  return { openai, gemini };
}

// ── Verdict assembly + pruning ──────────────────────────────────────────────
// Hash logic lives in scripts/lib/verdict-hash.mjs so both the runner and tests
// share one implementation. See that file for the inputs that participate.

function sha256OfFile(path) {
  if (!path || !existsSync(path)) return null;
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex').slice(0, 16);
  } catch { return null; }
}

function getHeadSha() {
  try {
    return execSync('git rev-parse HEAD', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch { return null; }
}

function safeReadJson(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

function pruneStaleVerdictDirs(currentBranch, baseDir = '.claude/visual-qa') {
  if (!existsSync(baseDir)) return [];
  const STALE_MS = 48 * 60 * 60 * 1000;
  const now = Date.now();
  const pruned = [];
  for (const name of readdirSync(baseDir)) {
    if (name === currentBranch) continue;
    const dir = join(baseDir, name);
    try {
      const st = statSync(dir);
      if (!st.isDirectory()) continue;
      // Newest file mtime under the dir — the dir's own mtime is unreliable
      // (touched by every mkdir during a fresh run). Fall back to dir mtime
      // only if the dir is empty.
      let newest = 0;
      let sawFile = false;
      for (const f of readdirSync(dir, { recursive: true, withFileTypes: true })) {
        if (f.isFile()) {
          // Node 18 used `f.path` as the relative parent; Node 20+ added
          // `f.parentPath` as the full path. Prefer parentPath when present.
          const fp = f.parentPath ? join(f.parentPath, f.name) : join(dir, f.path || '', f.name);
          try { newest = Math.max(newest, statSync(fp).mtimeMs); sawFile = true; } catch { /* ignore */ }
        }
      }
      if (!sawFile) newest = st.mtimeMs;
      if (now - newest > STALE_MS) {
        rmSync(dir, { recursive: true, force: true });
        pruned.push(name);
      }
    } catch { /* skip */ }
  }
  return pruned;
}

// ── Demo-flag awareness (#950) ──────────────────────────────────────────────

// Changed source files: committed-since-main + staged + working-tree diffs,
// deduped. Covers the common case (uncommitted branch work) and the
// already-pushed case without requiring the caller to know which applies.
function getChangedSourceFiles() {
  const files = new Set();
  const tryDiff = (cmd) => {
    try {
      const out = execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (out) out.split('\n').forEach(f => files.add(f));
    } catch { /* base ref may not exist locally (shallow clone, offline) — best-effort */ }
  };
  tryDiff('git diff --name-only origin/main...HEAD');
  tryDiff('git diff --name-only HEAD');
  tryDiff('git diff --name-only --cached');
  return [...files].filter(f => /^src\/.*\.(tsx|ts|jsx|js)$/.test(f));
}

// Recursively list source files under the given dirs (relative paths), for
// the reverse-import scan (who renders a changed component, and under what
// gate). Scoped to src/app + src/components — that's where page-level
// gating (RedesignOn/RedesignOff, featureFlags.X &&) actually lives.
function listSourceFiles(dirs) {
  const out = [];
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !/\.(tsx|ts|jsx|js)$/.test(entry.name)) continue;
      const parent = entry.parentPath ? entry.parentPath : join(dir, entry.path || '');
      out.push(join(parent, entry.name));
    }
  }
  return out;
}

function isLocalhost(url) {
  if (!url) return false;
  try {
    const u = new URL(url);
    return u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1');
  } catch {
    return false;
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { printHelp(); process.exit(0); }

  if (!args.url) {
    console.error('ERROR: --url is required.\nRun with --help for usage.');
    process.exit(1);
  }

  if (!isLocalhost(args.url)) {
    console.error(`ERROR: --url must be a localhost URL (got "${args.url}").
The gate enforces "show it to me locally first" — prod URLs do not count
as local preview. Start the dev server (\`npm run dev\`) and use http://localhost:3000.`);
    process.exit(2);
  }

  const health = await devServerReachable(args.url);
  if (!health.ok) {
    console.error(`ERROR: dev server not reachable at ${args.url}: ${health.reason}.
Start it first:  npm run dev
Then re-run this command.`);
    process.exit(2);
  }

  const branch = args.branch || getCurrentBranch();
  const outDir = args.out || `.claude/visual-qa/${branch}`;

  // Effective NEXT_PUBLIC_FEATURES for this run. --features is authoritative;
  // the env fallback is best-effort (only correct if the dev server process
  // shares this script's .env) and is flagged as such in the log line.
  const envFeatures = (process.env.NEXT_PUBLIC_FEATURES || '').split(',').map(s => s.trim()).filter(Boolean);
  const runFeatures = args.features !== null ? args.features : envFeatures;
  const featuresSource = args.features !== null ? '--features' : 'NEXT_PUBLIC_FEATURES env (unconfirmed — dev server may differ)';

  console.error(`[visual-qa] url=${args.url} branch=${branch} paths=${args.paths.join(',')} widths=${WIDTHS.join(',')} elements=${args.elements.length} refs=${args.refs ? args.refs.length : 'none'}`);
  console.error(`[visual-qa] features=${runFeatures.length ? runFeatures.join(',') : '(none)'} (source: ${featuresSource})`);
  console.error(`[visual-qa] out=${outDir}`);
  console.error(`[visual-qa] dev server OK (${health.bytes} bytes HTML)`);

  mkdirSync(outDir, { recursive: true });
  const t0 = Date.now();
  // BRO-8156: snapshot the UI files' blobs BEFORE capture; if they change before the verdict is written, the pixels
  // may not match the recorded blobs, so no blob is recorded (commit proof and scope reuse then fail toward asking).
  const preScope = (() => { try { const S = createRequire(import.meta.url)('./lib/visual-scope.js'); const f = S.uiWorkingFiles(process.cwd()); return JSON.stringify({ f, h: S.blobHashes(process.cwd(), f) }); } catch { return null; } })();
  const { screenshots, elementCrops, overflowReport, redirectReport, menuReport, edgeClipReport } = await captureScreenshots({
    url: args.url, paths: args.paths, branch, outDir, elements: args.elements,
  });
  const elapsed = Math.round((Date.now() - t0) / 1000);
  console.error(`[visual-qa] captured ${screenshots.length} full-page + ${elementCrops.length} element crop(s) + ${overflowReport.length} overflow finding(s) in ${elapsed}s`);
  if (redirectReport.length > 0) {
    console.error('[visual-qa] 🛑 REDIRECT MISMATCH — screenshots below are of the WRONG PAGE:');
    for (const r of redirectReport) {
      console.error(`  - ${r.viewport}px requested "${r.path}" but landed on "${r.actual}" — likely a feature-flag/auth guard or dead route. Fix the redirect cause (e.g. NEXT_PUBLIC_FEATURES=userAccounts) and re-run before trusting any finding below.`);
    }
  }
  if (overflowReport.length > 0) {
    console.error('[visual-qa] OVERFLOW FINDINGS:');
    for (const o of overflowReport.slice(0, 10)) {
      const axes = [o.xClip ? `xClip(sw=${o.scrollWidth},cw=${o.clientWidth})` : null, o.yClip ? `yClip(sh=${o.scrollHeight},ch=${o.clientHeight})` : null].filter(Boolean).join(' ');
      console.error(`  - ${o.viewport}px ${o.path} ${o.selector} ${axes} text="${o.textPreview}"`);
    }
  }

  if (menuReport.length > 0) {
    console.error('[visual-qa] 🛑 COVERED MENU FINDINGS (a menu opens under something else):');
    for (const m of menuReport.slice(0, 10)) console.error(`  - ${m.viewport}px ${m.path} button "${m.button}" -> ${m.covered}/${m.sampled} points covered by ${m.coveredBy.join(' | ')}`);
  }

  if (edgeClipReport.length > 0) {
    console.error('[visual-qa] 🛑 CUT OFF AT THE SCREEN EDGE (the page hides the overflow, so its width looks fine):');
    for (const f of edgeClipReport.slice(0, 10)) console.error(`  - ${edgeClipLine(f)}`);
  }

  // Roles must be computed before LLM review so the prompt branches by role.
  let refRoles = [];
  try {
    refRoles = normalizeRefRoles(args.refs, args.refRoles);
  } catch (err) {
    console.error(`[visual-qa] ERROR: ${err.message}`);
    process.exit(1);
  }

  let verdicts = null;
  if (args.refs && args.refs.length > 0) {
    const missingRefs = args.refs.filter(p => !existsSync(p));
    if (missingRefs.length > 0) {
      console.error(`[visual-qa] ERROR: reference image(s) not found: ${missingRefs.join(', ')}`);
      process.exit(1);
    }
    const roleSummary = refRoles.length === args.refs.length ? ` roles=${refRoles.join(',')}` : '';
    console.error(`[visual-qa] running two-model review (${args.refs.length} ref(s)${roleSummary} vs 360/768/1440 implementation)…`);
    const tLLM = Date.now();
    verdicts = await runLLMReview({ refPaths: args.refs, refRoles, screenshots, elementCrops });
    const llmElapsed = Math.round((Date.now() - tLLM) / 1000);
    if (verdicts) {
      console.error(`[visual-qa] LLM review done in ${llmElapsed}s`);
      console.error(`  openai: ${verdicts.openai.verdict}${verdicts.openai.issues.length ? ' — ' + verdicts.openai.issues.join('; ') : ''}`);
      console.error(`  gemini: ${verdicts.gemini.verdict}${verdicts.gemini.issues.length ? ' — ' + verdicts.gemini.issues.join('; ') : ''}`);
    }
  }

  // Demo-flag awareness (#950): a changed file only reachable behind a
  // DEMO_FEATURES flag renders here (because runFeatures had it ON) but never
  // renders in production (CI's vercel-deploy.yml guarantees demo flags never
  // reach prod NEXT_PUBLIC_FEATURES). A bare overallPass=true in that case is
  // exactly what shipped ShowHeroRedesign.tsx invisible on 2026-08-03.
  let demoFlagFindings = [];
  try {
    const demoFeatures = parseDemoFeatures(readFileSync('src/config/feature-flags.ts', 'utf8'));
    const changedPaths = getChangedSourceFiles();
    const changedFiles = changedPaths
      .filter(p => existsSync(p))
      .map(p => ({ path: p, content: readFileSync(p, 'utf8') }));
    if (demoFeatures.length > 0 && changedFiles.length > 0 && runFeatures.length > 0) {
      const sourceFiles = listSourceFiles(['src/app', 'src/components'])
        .map(p => ({ path: p, content: readFileSync(p, 'utf8') }));
      demoFlagFindings = detectFlagGatedChangedFiles({ changedFiles, sourceFiles, demoFeatures, runFeatures });
    }
  } catch (err) {
    console.error(`[visual-qa] WARN: demo-flag detection failed (non-fatal): ${err?.message}`);
  }
  if (demoFlagFindings.length > 0) {
    console.error('[visual-qa] 🛑 DEMO-ONLY FLAG GATING CHANGED FILE(S) — this run cannot pass silently:');
    for (const f of demoFlagFindings) {
      const viaSuffix = f.via.length ? ` (gated via ${f.via.join(', ')})` : '';
      console.error(`  - ${f.file} is only reachable via demo flag(s) [${f.flags.join(', ')}]${viaSuffix} — production will NOT render this.`);
    }
    console.error(DEMO_SCOPE_INSTRUCTION);
  }

  const structuralPass = redirectReport.length > 0
    ? false // screenshots are of the wrong page — nothing below can be trusted
    : menuReport.length > 0
      ? false // a menu opens hidden under other content (BRO-9113)
    : edgeClipReport.length > 0
      ? false // text, a picture or a button is cut off by the screen edge (BRO-10287)
    : demoFlagFindings.length > 0
      ? false // changed file is invisible in production — never a silent PASS
      : verdicts
        ? verdicts.openai.verdict === 'PASS' && verdicts.gemini.verdict === 'PASS'
        : true; // no refs: the outside look below decides

  let uiPatchId = null;
  // Bound into contentHash. Dirty UI files: id comes from the working tree (the screenshots show it), not committed HEAD.
  try {
    const D = createRequire(import.meta.url)('./lib/visual-approval-durable.js');
    const dirty = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { encoding: 'utf8' }).split('\n').some((l) => D.UI_RE.test(l.slice(3)));
    // BRO-8164: dirty tree -> id of the working-tree UI content (equals the committed id once the same content is committed).
    uiPatchId = (dirty ? D.uiPatchIdWorkingTree(process.cwd()) : D.uiPatchId(process.cwd())) || null;
  } catch { /* optional */ }
  const verdictPath = join(outDir, 'verdict.json');
  const existing = existsSync(verdictPath)
    ? safeReadJson(verdictPath) : null;

  // BRO-10228: no reference design used to mean nobody outside looked and the run passed itself (58 of 58 saved
  // verdicts). ChatGPT and Gemini now look at the finished pictures; picture-review.mjs holds the rule.
  let finishedReview = null;
  if (!verdicts && structuralPass) {
    const pictures = finishedPictures({ screenshots, elementCrops });
    console.error(`[visual-qa] ChatGPT and Gemini are looking at ${pictures.length} finished picture(s)…`);
    try {
      finishedReview = await reviewPictures(pictures, {
        answer: args.reviewAnswer,
        context: `Pages: ${args.paths.join(', ')}. Changed files: ${getChangedSourceFiles().slice(0, 12).join(', ') || 'none'}.`,
        scope: JSON.stringify([args.paths, args.elements]),
        previous: existing?.finishedReview,
      });
    } catch (err) {
      finishedReview = { ok: false, why: `the outside look failed: ${err?.message}` };
    }
  }
  const overallPass = structuralPass && (verdicts ? true : finishedReview?.ok === true);

  // Build the verdict using stable inputs only — see scripts/lib/verdict-hash.mjs
  // for the full inputs list. Anything mutable (timestamps, runIds, raw file
  // paths) is stored on the verdict for human readability but excluded from
  // the hash so re-runs on identical pixels yield an identical contentHash.
  const refsDigest = (args.refs || []).map((p, idx) => ({
    bytesSha: sha256OfFile(p),
    role: refRoles[idx] || 'goal',
  }));
  const screenshotsDigest = screenshots.map(s => ({
    path: s.path, width: s.width, bytesSha: sha256OfFile(s.file),
  }));
  const elementCropsDigest = elementCrops.map(c => ({
    path: c.path,
    width: c.width,
    selector: c.selector,
    geometry: c.geometry || null, // captured in S1-T2
    bytesSha: sha256OfFile(c.file),
  }));
  const overflowReportForHash = overflowReport.map(({ textPreview, ...rest }) => rest);
  const headSha = getHeadSha();

  const verdict = {
    schemaVersion: VERDICT_SCHEMA_VERSION,
    branch,
    headSha,
    url: args.url,
    paths: args.paths,
    widths: WIDTHS,
    elements: args.elements,
    refsDigest,
    screenshotsDigest,
    elementCropsDigest,
    overflowReportForHash,
    redirectReport,
    verdicts,
    features: runFeatures, // NEXT_PUBLIC_FEATURES this run rendered with — part of hash (changes screenshot content)
    overallPass,
    finishedReview, // NOT part of hash; the hash uses structuralPass in place of overallPass when this is set
    structuralPass,
    // Metadata — NOT part of hash:
    screenshots,
    elementCrops,
    refs: args.refs || [],
    overflowReport,
    edgeClipReport,
    featuresSource,
    demoFlagFindings,
    timestamp: new Date().toISOString(),
    runId: generateRunId(),
    contentHash: null, // filled in next
  };
  if (uiPatchId) verdict.uiPatchId = uiPatchId;
  verdict.contentHash = computeContentHash(verdict);

  // S1-T8: skip rewrite if computed contentHash matches existing file (and nothing new was said about the pictures).
  const reviewMoved = JSON.stringify(existing?.finishedReview ?? null) !== JSON.stringify(finishedReview);
  // BRO-8156: record which UI files these screenshots covered (and their blobs) and since when this file set has
  // been shown on the branch, so a re-run or a tweak to the same files does not restart the owner's yes. Outside the hash.
  try {
    const S = createRequire(import.meta.url)('./lib/visual-scope.js');
    verdict.uiFiles = S.uiWorkingFiles(process.cwd());
    verdict.uiFileHashes = S.blobHashes(process.cwd(), verdict.uiFiles);
    if (preScope && preScope !== JSON.stringify({ f: verdict.uiFiles, h: verdict.uiFileHashes })) {
      console.error('[visual-qa] WARN: UI files changed while screenshots were taken; not recording file hashes (re-run visual-qa).');
      verdict.uiFileHashes = {};
    }
    verdict.scopeFirstAt = S.carryScopeFirstAt(existing, verdict.uiFiles, verdict.timestamp);
  } catch { /* optional: without it the gate falls back to the verdict file's mtime */ }
  const scopeMoved = (() => { try { return createRequire(import.meta.url)('./lib/visual-scope.js').scopeMetadataChanged(existing, verdict); } catch { return false; } })();
  if (existing && existing.contentHash === verdict.contentHash && !scopeMoved && !reviewMoved) {
    console.error(`[visual-qa] contentHash unchanged (${verdict.contentHash}); preserving existing verdict.json`);
  } else {
    // Only what the models said is new: keep the file's time, or an owner's yes given since would read as older than it.
    const keep = existing && existing.contentHash === verdict.contentHash && !scopeMoved ? statSync(verdictPath) : null;
    writeFileSync(verdictPath, JSON.stringify(verdict, null, 2));
    if (keep) utimesSync(verdictPath, keep.atime, keep.mtime);
    console.error(`[visual-qa] wrote ${verdictPath} (contentHash=${verdict.contentHash})`);
  }

  // BRO-9065: park the committed change off the container while it waits on the owner's yes (a reclaimed container lost BRO-7692).
  if (process.env.VISUAL_QA_NO_PARK !== '1' && !process.env.CI) {
    try {
      const park = createRequire(import.meta.url)('./lib/visual-approval.js').parkHeld({ cwd: process.cwd() });
      console.error(park.ok
        ? `[visual-qa] parked the committed work on origin ${park.ref}, so it survives the container (restore: git fetch origin ${park.ref} && git checkout -b <branch> FETCH_HEAD)`
        : `[visual-qa] WARN: not parked, this work lives only in this container: ${park.reason}`);
      const { UI_RE } = createRequire(import.meta.url)('./lib/visual-approval-durable.js');
      const dirtyUi = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { encoding: 'utf8' }).split('\n').some((l) => l && UI_RE.test(l.slice(3)));
      if (dirtyUi) console.error('[visual-qa] WARN: uncommitted UI changes are not parked. Commit them and re-run so the work survives the container.');
    } catch { /* best effort */ }
  }

  const pruned = pruneStaleVerdictDirs(branch);
  if (pruned.length > 0) {
    console.error(`[visual-qa] pruned stale branch dirs: ${pruned.join(', ')}`);
  }

  // Keep the technical manifest for inspection. Show the owner the actual page.
  console.log('━'.repeat(60));
  console.log(`VISUAL QA — branch ${branch} — overallPass=${overallPass}`);
  console.log(`URL: ${args.url}  Paths: ${args.paths.join(', ')}`);
  console.log(`Content hash: ${verdict.contentHash}`);
  console.log(`Screenshots: ${screenshots.length}, element crops: ${elementCrops.length}, overflow findings: ${overflowReport.length}`);
  console.log(`Features: ${runFeatures.length ? runFeatures.join(',') : '(none)'} (source: ${featuresSource})`);
  if (demoFlagFindings.length > 0) {
    console.log('');
    console.log(`🛑 DEMO-ONLY FLAG GATING (${demoFlagFindings.length}) — these changed file(s) are invisible in production:`);
    for (const f of demoFlagFindings) {
      const viaSuffix = f.via.length ? ` (via ${f.via.join(', ')})` : '';
      console.log(`  - ${f.file} — gated behind [${f.flags.join(', ')}]${viaSuffix}`);
    }
    console.log(DEMO_SCOPE_INSTRUCTION);
  }
  if (menuReport.length > 0) {
    console.log('');
    console.log(`🛑 COVERED MENUS (${menuReport.length}): a menu opens under other content. Mark the open menu element data-popover (globals.css lifts its card):`);
    for (const m of menuReport.slice(0, 10)) console.log(`  - ${m.viewport}px ${m.path} "${m.button}": ${m.covered}/${m.sampled} points covered by ${m.coveredBy.join(' | ')}`);
  }
  if (edgeClipReport.length > 0) {
    console.log('');
    console.log(`🛑 CUT OFF AT THE SCREEN EDGE (${edgeClipReport.length}): text, a picture or a button runs past the screen. Usually a grid column that needs minmax(0,1fr) or min-w-0:`);
    for (const f of edgeClipReport.slice(0, 10)) console.log(`  - ${edgeClipLine(f)}`);
  }
  if (redirectReport.length > 0) {
    console.log('');
    console.log(`🛑 REDIRECT MISMATCH (${redirectReport.length}) — every screenshot above is of the WRONG PAGE, not the requested path:`);
    for (const r of redirectReport) console.log(`  - requested "${r.path}" @ ${r.viewport}px → landed on "${r.actual}"`);
    console.log('  Fix the redirect cause and re-run before reading any crop or trusting overallPass.');
  }
  if (verdicts) {
    console.log(`OpenAI: ${verdicts.openai.verdict}${verdicts.openai.issues.length ? ' — ' + verdicts.openai.issues.slice(0, 3).join(' | ') : ''}`);
    console.log(`Gemini: ${verdicts.gemini.verdict}${verdicts.gemini.issues.length ? ' — ' + verdicts.gemini.issues.slice(0, 3).join(' | ') : ''}`);
  }
  if (finishedReview) {
    console.log('');
    console.log(`${finishedReview.ok ? 'OUTSIDE LOOK' : '🛑 OUTSIDE LOOK'}: ${finishedReview.why}`);
    for (const l of reportLines(finishedReview)) console.log(`  ${l}`);
    console.log(finishedReview.ok
      ? '  Fix what is real before you ask, and tell the owner in one line what ChatGPT and Gemini said.'
      : '  Fix what is real and re-run. If every broken point is a false alarm, re-run with --review-answer="<point by point, why>"; the answer is shown to the owner.');
  }
  console.log('');
  console.log('AGENT INSTRUCTIONS:');
  console.log('  1. Read element crops at FULL RESOLUTION (not the full-page thumbnails):');
  if (elementCrops.length > 0) {
    for (const c of elementCrops.slice(0, 6)) console.log(`     Read ${c.file}`);
    if (elementCrops.length > 6) console.log(`     (+ ${elementCrops.length - 6} more)`);
  } else {
    console.log('     (none — re-run with --elements "<css-sel>" to legibility-check key UI)');
    console.log('     Full-page screenshots:');
    for (const s of screenshots.slice(0, 3)) console.log(`     Read ${s.file}`);
  }
  // BRO-9788: advice only (never in verdict.json, never changes the exit code).
  try {
    const flowAdvice = createRequire(import.meta.url)('./lib/flow-recording.js').adviceFor(getChangedSourceFiles());
    if (flowAdvice) console.log(`  🎬 ${flowAdvice.split('\n').join('\n     ')}`);
  } catch { /* advice is optional */ }
  console.log(overallPass ? OWNER_APPROVAL_INSTRUCTION : FAILED_VISUAL_INSTRUCTION);
  console.log('━'.repeat(60));

  process.exit(overallPass ? 0 : 2);
}

if (isMainModule(import.meta.url)) {
  main().catch(err => {
    console.error(`[visual-qa] FATAL: ${err?.stack || err}`);
    process.exit(2);
  });
}
