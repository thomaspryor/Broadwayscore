#!/usr/bin/env node
// scripts/visual-record.mjs (BRO-9788): film the same short walkthrough of an interactive flow (rating,
// diary, import) on the live code and on the change, at phone width, and join them into one side-by-side
// video for the owner. Evidence only: it approves nothing and gates nothing.
//
//   node scripts/visual-record.mjs --base-url=http://localhost:3001 --head-url=http://localhost:3000 \
//     --flow=rating|diary|import|<flow.json> [--width=390] [--height=844] [--out=<dir>] [--allow-same]
//
// base = a dev server on origin/main, head = a dev server on the change. Both must be http://localhost
// (mock pages only work there). Flow format and presets: scripts/lib/flow-recording.js.
// Writes <out>/<flow>-before.mp4, <flow>-after.mp4, <flow>-side-by-side.mp4 and videos.json
// (default out: .claude/visual-qa/<branch>/videos/). Without ffmpeg it keeps the raw .webm files.
// Exit: 0 filmed the change (the base side may have failed: then only the after video is real),
//       1 bad arguments, 2 the change could not be filmed (page not ready, a step failed).
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { AD_NETWORK_URL_RE, launchChromium } from './lib/visual-capture.mjs';
import { isMainModule } from './lib/is-main-module.mjs';

const require = createRequire(import.meta.url);
const { FLOW_PRESETS, FIXTURES, flowProblems } = require('./lib/flow-recording.js');
const { exitFlushed } = require('./lib/exit-flushed.js');

const MAX_MB = 8;
const STEP_TIMEOUT = 10000;

function arg(argv, name) { const a = argv.find((x) => x.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : ''; }

function localhostOnly(raw) {
  try { const u = new URL(raw); return u.protocol === 'http:' && u.hostname === 'localhost' ? u.origin : null; } catch { return null; }
}

function branchName() {
  try { return execFileSync('git', ['branch', '--show-current'], { encoding: 'utf8' }).trim() || 'detached'; } catch { return 'detached'; }
}

function locate(page, s) {
  let loc;
  if (s.css) loc = page.locator(s.css);
  else if (s.role) loc = page.getByRole(s.role, { name: s.name });
  else loc = page.getByText(s.text);
  return typeof s.nth === 'number' ? loc.nth(s.nth) : loc.first();
}

async function runStep(page, s) {
  switch (s.do) {
    case 'wait': return page.waitForTimeout(s.ms);
    case 'scroll':
      if (s.css) return locate(page, s).evaluate((el, y) => el.scrollTo({ top: y, behavior: 'smooth' }), s.y);
      return page.evaluate((y) => window.scrollTo({ top: y, behavior: 'smooth' }), s.y);
    case 'press': return page.keyboard.press(s.key);
    case 'click': return locate(page, s).click({ timeout: STEP_TIMEOUT });
    case 'fill': return locate(page, s).pressSequentially(s.value, { delay: 60, timeout: STEP_TIMEOUT });
    case 'waitFor': return locate(page, s).waitFor({ state: 'visible', timeout: STEP_TIMEOUT });
    case 'upload': {
      const f = FIXTURES[s.fixture];
      return locate(page, s).setInputFiles({ name: s.fixture, mimeType: f.mimeType, buffer: Buffer.from(f.body) });
    }
    default: throw new Error(`unknown action ${s.do}`);
  }
}

// Film one side. Returns { ok, video, error, startAt, length } (seconds).
async function film(browser, origin, flow, size, rawDir) {
  // Warm-up load first so the film doesn't open on a compiling dev server.
  const warm = await browser.newContext({ viewport: size });
  await warm.addCookies([{ name: 'bwsc_noads', value: '1', url: origin }]);
  await warm.route(AD_NETWORK_URL_RE, (r) => r.abort('blockedbyclient'));
  try { const p = await warm.newPage(); await p.goto(origin + flow.route, { waitUntil: 'load', timeout: 60000 }); await p.waitForSelector(flow.ready, { timeout: 60000 }).catch(() => {}); } catch { /* the real attempt reports it */ } finally { await warm.close(); }

  const context = await browser.newContext({ viewport: size, deviceScaleFactor: 1, recordVideo: { dir: rawDir, size } });
  await context.addCookies([{ name: 'bwsc_noads', value: '1', url: origin }]);
  await context.route(AD_NETWORK_URL_RE, (r) => r.abort('blockedbyclient'));
  const page = await context.newPage();
  const t0 = Date.now();
  let readyAt = 0;
  let error = '';
  try {
    const res = await page.goto(origin + flow.route, { waitUntil: 'load', timeout: 30000 });
    if (!res || res.status() >= 400) throw new Error(`page answered ${res ? res.status() : 'nothing'}`);
    try { await page.waitForSelector(flow.ready, { timeout: 20000 }); } catch { throw new Error(`the page never showed ${flow.ready} (sign-in wall, error page, or a renamed element)`); }
    readyAt = (Date.now() - t0) / 1000;
    for (const [i, s] of flow.steps.entries()) {
      try { await runStep(page, s); } catch (e) { throw new Error(`step ${i + 1} (${s.do} ${s.css || s.text || s.name || ''}) failed: ${String(e.message).split('\n')[0]}`); }
    }
    await page.waitForTimeout(400);
  } catch (e) { error = e.message; }
  const endAt = (Date.now() - t0) / 1000;
  const video = page.video();
  await context.close(); // the video file is finished only after close
  const path = video ? await video.path() : '';
  // Start the film just before the page was ready, so both sides begin on the same moment, not on a blank tab.
  const startAt = Math.max(0, readyAt - 0.3);
  return { ok: !error, video: path, error, startAt, length: Math.max(1, endAt - startAt) };
}

function ffmpegInfo() {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-filters'], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  const enc = spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' });
  const font = ['/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf', '/System/Library/Fonts/Supplemental/Arial Bold.ttf', '/Library/Fonts/Arial Bold.ttf'].find((f) => existsSync(f));
  return { drawtext: /\bdrawtext\b/.test(r.stdout) && Boolean(font), font, x264: /libx264/.test(enc.stdout || '') };
}

function ff(args) {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${(r.stderr || '').trim().split('\n').slice(-2).join(' ')}`);
}

const ENC = (info) => (info.x264 ? ['-c:v', 'libx264', '-crf', '28', '-preset', 'veryfast'] : ['-c:v', 'mpeg4', '-q:v', '5']).concat(['-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-an']);

function label(info, text) {
  if (!info.drawtext) return '';
  const t = text.replace(/[:'\\]/g, ' ');
  return `,drawtext=fontfile='${info.font}':text='${t}':x=(w-text_w)/2:y=h-th-14:fontsize=22:fontcolor=white:box=1:boxcolor=black@0.7:boxborderw=8`;
}

async function main(argv = process.argv.slice(2)) {
  if (argv.includes('--help') || argv.includes('-h')) { console.log(readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(1, 14).map((l) => l.replace(/^\/\/ ?/, '')).join('\n')); return 0; }
  const base = localhostOnly(arg(argv, 'base-url'));
  const head = localhostOnly(arg(argv, 'head-url'));
  if (!base || !head) { console.error('Refused: --base-url and --head-url must both be http://localhost:<port> (mock pages only work on localhost, and this films local code).'); return 1; }
  if (base === head && !argv.includes('--allow-same')) { console.error('Refused: base and head are the same server, so the "before/after" video would show the same code twice. Start a dev server on origin/main (base) and one on the change (head).'); return 1; }
  const flowArg = arg(argv, 'flow');
  let flow; let flowName;
  if (FLOW_PRESETS[flowArg]) { flow = FLOW_PRESETS[flowArg]; flowName = flowArg; }
  else if (flowArg && existsSync(flowArg)) {
    try { flow = JSON.parse(readFileSync(flowArg, 'utf8')); } catch (e) { console.error(`Refused: could not read ${flowArg}: ${e.message}`); return 1; }
    flowName = String(flow.name || flowArg.replace(/.*\//, '').replace(/\.json$/, '')).replace(/[^\w-]/g, '-');
  } else { console.error(`Refused: --flow must be one of ${Object.keys(FLOW_PRESETS).join(', ')} or a flow .json file.`); return 1; }
  const problems = flowProblems(flow);
  if (problems.length) { console.error(`Refused: the flow has problems:\n  ${problems.join('\n  ')}`); return 1; }
  const size = { width: Number(arg(argv, 'width')) || 390, height: Number(arg(argv, 'height')) || 844 };
  size.width -= size.width % 2; size.height -= size.height % 2;
  const out = resolve(arg(argv, 'out') || join('.claude', 'visual-qa', branchName(), 'videos'));
  mkdirSync(out, { recursive: true });
  // A failed or older run must never leave a video that looks current: clear this flow's previous outputs first.
  for (const n of readdirSync(out)) if (n.startsWith(`${flowName}-`) && /\.(mp4|webm)$/.test(n)) rmSync(join(out, n), { force: true });
  const raw = mkdtempSync(join(tmpdir(), 'visual-record-'));
  try { return await filmAndJoin({ base, head, flow, flowName, size, out, raw }); } finally { rmSync(raw, { recursive: true, force: true }); }
}

async function filmAndJoin({ base, head, flow, flowName, size, out, raw }) {
  const browser = await launchChromium();
  let before; let after;
  try {
    before = await film(browser, base, flow, size, join(raw, 'before'));
    after = await film(browser, head, flow, size, join(raw, 'after'));
  } finally { await browser.close(); }

  const report = { flow: flowName, route: flow.route, size, base, head, before: { ok: before.ok, error: before.error || undefined }, after: { ok: after.ok, error: after.error || undefined }, files: {} };
  const info = ffmpegInfo();
  if (info && !info.x264) console.error('[visual-record] this ffmpeg has no H.264 (libx264): the videos use MPEG-4 and will NOT play on an iPhone. Install a full ffmpeg.');
  if (info && !info.drawtext) console.error('[visual-record] ffmpeg has no drawtext or no font: videos have no Before/After labels (left = before, right = after).');
  // A side that failed is kept only for debugging, under a -FAILED name, and never joined into the side-by-side.
  const fileName = (side, r, ext) => join(out, `${flowName}-${side}${r.ok ? '' : '-FAILED'}.${ext}`);
  if (!info) {
    console.error('[visual-record] ffmpeg not found: keeping the raw .webm files (they will not play on an iPhone).');
    for (const [side, r] of [['before', before], ['after', after]]) if (r.video) { const dst = fileName(side, r, 'webm'); copyFileSync(r.video, dst); report.files[side] = dst; }
  } else {
    for (const [side, r, text] of [['before', before, 'Before (live site)'], ['after', after, 'After (this change)']]) {
      if (!r.video) continue;
      const dst = fileName(side, r, 'mp4');
      // -ss after -i: exact (decoded) seek; Playwright's webm has no cues, so input seeking can land off by a second.
      ff(['-i', r.video, '-ss', String(r.startAt || 0), '-vf', `pad=ceil(iw/2)*2:ceil(ih/2)*2${label(info, text)}`, ...ENC(info), dst]);
      report.files[side] = dst;
    }
    if (before.ok && after.ok && report.files.before && report.files.after) {
      const dst = join(out, `${flowName}-side-by-side.mp4`);
      // tpad holds the shorter clip's last frame; trim stops at the longer clip's length (measured while filming).
      const seconds = Math.ceil(Math.max(before.length, after.length) + 1);
      ff(['-i', report.files.before, '-i', report.files.after, '-filter_complex',
        `[0:v]tpad=stop_mode=clone:stop_duration=${seconds},pad=iw+12:ih:0:0:color=black[a];[1:v]tpad=stop_mode=clone:stop_duration=${seconds}[b];[a][b]hstack=inputs=2,trim=duration=${seconds}[v]`,
        '-map', '[v]', ...ENC(info), dst]);
      report.files.sideBySide = dst;
    }
  }

  for (const f of Object.values(report.files)) {
    const mb = statSync(f).size / 1e6;
    if (mb > MAX_MB) console.error(`[visual-record] ${f} is ${mb.toFixed(1)} MB (over ${MAX_MB} MB): shorten the flow before attaching it.`);
  }
  writeFileSync(join(out, 'videos.json'), JSON.stringify(report, null, 2) + '\n');

  if (!after.ok) {
    console.error(`Could not film the change: ${after.error}`);
    if (report.files.after) console.error(`The partial video is at ${report.files.after}; look at it to see where it stopped.`);
    return 2;
  }
  if (!before.ok) console.error(`[visual-record] The live-site side failed (${before.error}). If this flow is new in the change that is expected: send only the after video and say so.`);
  console.log(`Filmed the ${flowName} flow at ${size.width}px.`);
  for (const [k, f] of Object.entries(report.files)) console.log(`  ${k}: ${f}`);
  console.log(`Before you send it, look at a few frames (e.g. ffmpeg -i <video> -vf fps=1 /tmp/f%02d.png) to check it shows the flow.`);
  return 0;
}

if (isMainModule(import.meta.url)) main().then((code) => exitFlushed(code), (e) => { console.error(e.stack || e.message); exitFlushed(2); });

export { main, localhostOnly };
