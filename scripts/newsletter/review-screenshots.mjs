// Phone-width screenshots of a newsletter draft, for the Sunday review to LOOK
// at the email the way Tom does (BRO-9685). On Dec 20 2026 the review read the
// HTML as text and passed circle-shaped, off-colour score badges that Tom saw
// at a glance on his phone.
//
//   node scripts/newsletter/review-screenshots.mjs <weekStart> [--edition=west-end] [--out=DIR]
//
// Writes <out>/<edition>-<weekStart>/<n>.png, 390px wide, cut into ~1600px-tall pieces so
// each one is readable when opened. Prints the file paths, one per line.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const args = process.argv.slice(2);
const weekStart = args.find((a) => !a.startsWith('--'));
if (!weekStart) {
  console.error('usage: review-screenshots.mjs <weekStart> [--edition=west-end] [--out=DIR]');
  process.exit(2);
}
const edition = (args.find((a) => a.startsWith('--edition=')) || '').split('=')[1]
  || process.env.NEWSLETTER_EDITION || 'broadway';
// Same default as refresh-drafts.sh (cloud writes under TMPDIR).
const srcDir = process.env.NEWSLETTER_OUT_DIR
  || (process.env.CLAUDE_CODE_REMOTE === 'true'
    ? path.join(process.env.TMPDIR || '/tmp', 'newsletter-mocks')
    : path.join(process.env.HOME || '', 'Documents/claude-outputs/newsletter-mocks'));
const outDir = (args.find((a) => a.startsWith('--out=')) || '').split('=')[1]
  || path.join(srcDir, 'review-shots');
// refresh-drafts.sh keeps A-<week>.<edition>.html per edition, because both
// editions share A-<week>.html and the last one generated wins. Use the
// edition copy when there is one, and refuse a draft whose meta says it is the
// other edition: screenshots of the wrong edition would pass it unseen.
const editionHtml = path.join(srcDir, `A-${weekStart}.${edition}.html`);
const htmlPath = fs.existsSync(editionHtml) ? editionHtml : path.join(srcDir, `A-${weekStart}.html`);
const metaPath = htmlPath.replace(/\.html$/, '.meta.json');
if (!fs.existsSync(htmlPath)) {
  console.error(`no draft at ${htmlPath}`);
  process.exit(1);
}
let draftEdition = null;
try { draftEdition = JSON.parse(fs.readFileSync(metaPath, 'utf8')).edition || null; } catch { /* checked below */ }
if (draftEdition !== edition) {
  console.error(`${htmlPath} is the "${draftEdition}" edition, not "${edition}". Regenerate that edition (refresh-drafts.sh) first.`);
  process.exit(1);
}
// One folder per edition and week, emptied first: a shorter draft must not
// leave older, higher-numbered pieces behind, and other weeks stay untouched.
const shotDir = path.join(outDir, `${edition}-${weekStart}`);
fs.rmSync(shotDir, { recursive: true, force: true });
fs.mkdirSync(shotDir, { recursive: true });

const WIDTH = 390;
const PIECE = 1600;
// Same launch as overflow-check.mjs (finds the browser in cloud images too).
const browser = await chromium.launch(createRequire(import.meta.url)('../lib/playwright-exe.js').launchExtras(chromium));
try {
  const page = await browser.newPage({ viewport: { width: WIDTH, height: PIECE }, deviceScaleFactor: 1 });
  // A slow remote image may keep the network busy past the timeout; that is
  // fine (the page is loaded). Any other navigation error must stop the run.
  await page.goto(pathToFileURL(path.resolve(htmlPath)).href, { waitUntil: 'networkidle', timeout: 60000 })
    .catch((e) => { if (e?.name !== 'TimeoutError') throw e; });
  const height = await page.evaluate(() => document.documentElement.scrollHeight);
  for (let y = 0, n = 1; y < height; y += PIECE, n += 1) {
    const file = path.join(shotDir, `${n}.png`);
    await page.screenshot({ path: file, fullPage: true, clip: { x: 0, y, width: WIDTH, height: Math.min(PIECE, height - y) } });
    console.log(file);
  }
} finally {
  await browser.close();
}
