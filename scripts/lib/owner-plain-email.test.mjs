// Owner emails look like plain text (owner, 2026-12-14). Guards the transform
// and that every owner send path runs it, so a new designed owner email can't
// slip back in.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { plainOwnerHtml, isPlain } = require('./owner-plain-email.js');
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');

const DESIGNED = `<!doctype html><html><head><style>.x{color:red}</style><title>t</title></head>
<body style="background:#0a0a0a;color:#fff">
<div style="background:#111;border-radius:12px;padding:20px">
  <h2 style="color:#d4a574;font-size:22px">Decision needed</h2>
  <img src="https://broadwayscorecard.com/api/newsletter-badge?score=82" width="64" height="64" alt="82">
  <img src="cid:chart-visits" alt="Visits chart" width="600">
  <p style="color:#9ca3af">Pick one <strong>today</strong>.</p>
  <a href="https://broadwayscorecard.com/a?x=1" style="display:inline-block;padding:12px 20px;background:#d4a574;color:#000;border-radius:8px">Yes, do it</a>
  <a href="https://broadwayscorecard.com/b" style="display:inline-block;padding:12px 20px;background:#333;color:#fff">No</a>
  <table style="width:100%" cellpadding="4"><tr><td style="color:#888">Hamilton</td><td>92</td><td>14 reviews</td></tr>
  <tr><td>Wicked</td><td>71</td><td>9 reviews</td></tr></table>
  <span style="font-weight:700">Bold span</span>
</div></body></html>`;

test('designed owner email becomes plain: no colors, boxes, badges or styles', () => {
  const out = plainOwnerHtml(DESIGNED);
  assert.ok(isPlain(out));
  assert.doesNotMatch(out, /background|border-radius|#d4a574|#0a0a0a|color:/i, 'design styles survive');
  assert.doesNotMatch(out, /<style|<title|newsletter-badge|<table|<td|<img src="http/i);
  assert.match(out, /\b82\b/);
  // The only style left is the plain wrapper font and paragraph spacing.
  for (const m of out.matchAll(/style="([^"]*)"/g)) {
    assert.match(m[1], /^(font-family:[^;]+;font-size:15px;line-height:1\.5;overflow-wrap:anywhere;|margin:0 0 12px;|max-width:100%;height:auto;|margin:0 0 12px;padding-left:20px;|margin:0 0 8px;)$/, `unexpected style ${m[1]}`);
  }
});

test('keeps words, links, bold, and inline chart attachments', () => {
  const out = plainOwnerHtml(DESIGNED);
  for (const s of ['Decision needed', 'Pick one', 'Yes, do it', 'No', 'Bold span']) assert.ok(out.includes(s), s);
  assert.match(out, /href="https:\/\/broadwayscorecard\.com\/a\?x=1"/);
  assert.match(out, /<b>Decision needed<\/b>/);
  assert.match(out, /<b>Bold span<\/b>/);
  assert.match(out, /src="cid:chart-visits"/, 'cid chart dropped');
  assert.match(out, /Hamilton\u00a0· 92\u00a0· 14 reviews/);
  assert.match(out, /Wicked\u00a0· 71\u00a0· 9 reviews/);
});

test('buttons become links on their own lines', () => {
  const out = plainOwnerHtml(DESIGNED);
  assert.match(out, /<div style="margin:0 0 8px;"><a href="https:\/\/broadwayscorecard\.com\/a\?x=1">Yes, do it<\/a><\/div>/);
  assert.match(out, /<div style="margin:0 0 12px;"><a href="https:\/\/broadwayscorecard\.com\/b">No<\/a><\/div>/);
});

test('idempotent, and passes non-strings through', () => {
  const once = plainOwnerHtml(DESIGNED);
  assert.equal(plainOwnerHtml(once), once);
  assert.equal(plainOwnerHtml(undefined), undefined);
  assert.equal(plainOwnerHtml(''), '');
});

test('owner send paths hand Resend the plain body', async () => {
  const { sendOwnerEmail } = require('./owner-email-send.js');
  let sent;
  await sendOwnerEmail({ subject: 's', html: DESIGNED, to: 'owner@example.com', keyPrefix: 'k', weekKey: 'w', apiKey: 'x', post: async (_u, body) => { sent = body; return { id: '1' }; }, retryOpts: { retries: 0 } });
  assert.ok(isPlain(sent.html), 'sendOwnerEmail sent designed html');
  const { buildOwnerPayload } = require('./owner-email-thread.js');
  const p = buildOwnerPayload({ issueNumber: 1, subject: 's', html: DESIGNED, env: { OWNER_EMAIL: 'owner@example.com' } });
  assert.ok(isPlain(p.html), 'owner-email-thread payload is designed');
  const { buildResendPayload } = require('../send-morning-digest.js');
  if (typeof buildResendPayload === 'function') {
    assert.ok(isPlain(buildResendPayload({ to: 'o@example.com', subject: 's', bodyHtml: DESIGNED, dayKey: 'd' }).html));
  }
});

// Every file that calls api.resend.com is classified. 'owner' files must run
// plainOwnerHtml; the rest say why not. A new Resend caller fails here until
// someone decides which it is.
const CLASSIFY = {
  owner: [
    'scripts/lib/discord-notify.js',
    'scripts/lib/owner-email-send.js',
    'scripts/lib/owner-email-thread.js',
    'scripts/lib/owner-fix-email.js',
    'scripts/lib/brand-mention-email.js',
    'scripts/lib/traffic-report-email.js',
    'scripts/send-morning-digest.js',
    'scripts/send-opening-digest.js',
    'scripts/generate-remediation-plan.js',
    'scripts/autonomous-email.js',
    'scripts/send-reddit-post-email.js',
    '.github/workflows/scraper-cost-report.yml',
  ],
  // Owner emails already sent as plain text (a text body, or bare p/a/br/pre markup).
  ownerAlreadyPlain: [
    'scripts/predict-the-score-weekly.js', // text only
    'scripts/autonomous-merge.js', // one <pre> of text
    'scripts/autonomous-deadman.js', // one <p>
    'src/lib/critic-server.ts', // callers send bare <p>/<a>; src/ can't load cheerio
    '.github/workflows/weekly-stubhub-validate.yml', // text only
    '.github/workflows/weekly-affiliate-report.yml', // sends text only since 2026-12-14
    '.github/workflows/investigate-alert.yml', // hand-written plain markup (no node_modules in that job)
    '.github/workflows/btc-results-preview.yml', // same
  ],
  // Previews of reader emails: the owner sees the real design on purpose (owner chose this, 2026-12-14).
  readerPreview: [
    'scripts/send-opening-night-broadcast.js',
    'scripts/newsletter/send-test.mjs',
    'scripts/money-monthly/send-preview.mjs',
    'scripts/fantasy-weekly-email.js',
    'scripts/lib/feedback-reply-drafts.js', // the draft reply itself
    'scripts/execute-approved-fix.js', // only sends reader reply drafts
  ],
  reader: [
    'src/lib/email-prefs.js', 'scripts/critic-opening-night-email.ts', 'scripts/send-money-welcome.js',
    'scripts/send-welcome-emails.js', 'scripts/send-welcome-series.js', 'scripts/sync-followers.js',
    'scripts/send-btc-results.js', 'scripts/send-btc-confirmation-emails.js', 'scripts/send-follow-notifications.js',
    'scripts/newsletter/create-broadcast-draft.mjs', 'scripts/lib/resend-draft-upsert.js',
    'src/app/api/beat-the-critics/send-picks/route.ts', 'src/app/api/fantasy/draft/route.ts',
    '.github/workflows/process-review-submission.yml',
  ],
  // Reads only (contacts, history, key checks): sends nothing.
  noSend: [
    'scripts/lib/cloud-secrets-smoke.js', 'scripts/lib/signup-city-tags.js', 'scripts/reconcile-broadcast-state.js',
    'scripts/check-opening-night-readiness.js', 'scripts/check-secrets-health.js', 'scripts/newsletter/check-drafts-status.mjs',
    'scripts/newsletter/verify-sent-vs-state.mjs', 'scripts/lib/resend-owner-emails.js',
    'scripts/newsletter/resend-subject-history.mjs', 'scripts/money-monthly/sync-audience.mjs',
  ],
};

function resendCallers() {
  const out = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (['node_modules', '.git', '.next'].includes(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (/\.(js|mjs|ts|tsx|ya?ml)$/.test(e.name) && !/\.test\.(m?js)$/.test(e.name)) {
        const rel = path.relative(ROOT, full).split(path.sep).join('/');
        if (rel === 'scripts/lint-resend-calls.js') continue;
        if (fs.readFileSync(full, 'utf8').includes('api.resend.com')) out.push(rel);
      }
    }
  };
  for (const d of ['scripts', 'src', '.github/workflows']) walk(path.join(ROOT, d));
  return out;
}

test('every Resend caller is classified as owner or not', () => {
  const known = new Set(Object.values(CLASSIFY).flat());
  const missing = resendCallers().filter((f) => !known.has(f));
  assert.deepEqual(missing, [], `classify these Resend callers in owner-plain-email.test.mjs: ${missing.join(', ')}`);
});

test('every owner sender runs plainOwnerHtml before Resend', () => {
  for (const f of CLASSIFY.owner) {
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
    assert.match(src, /plainOwnerHtml|owner-plain-email\.js/, `${f} sends to the owner without the plain-text transform`);
  }
});

test('owner-already-plain senders really carry no design', () => {
  for (const f of CLASSIFY.ownerAlreadyPlain) {
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
    assert.doesNotMatch(src, /background(-color)?:|border-radius|newsletter-badge/i, `${f} now sends designed html to the owner`);
  }
});

test('affiliate report email carries no html body', () => {
  const src = fs.readFileSync(path.join(ROOT, '.github/workflows/weekly-affiliate-report.yml'), 'utf8');
  assert.doesNotMatch(src, /html:\s*\$html|--arg html/);
});

test('needs no npm packages (owner emails go out from jobs without npm ci)', () => {
  for (const f of ['scripts/lib/owner-plain-email.js', 'scripts/lib/mini-dom.js']) {
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
    for (const m of src.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)) assert.ok(m[1].startsWith('.') || m[1].startsWith('node:') || ['fs', 'path'].includes(m[1]), `${f} requires ${m[1]}`);
  }
});

test('broken or odd markup never throws and keeps the words', () => {
  const odd = '<div><p>One<p>Two</div></span><table><tr><td>A<td>B</table><b>end';
  const out = plainOwnerHtml(odd);
  for (const w of ['One', 'Two', 'A\u00a0· B', 'end']) assert.ok(out.includes(w), w);
});

test('status dots go, paragraph divs keep their gap, tile lines stay together', () => {
  const html = '<div style="margin:0 0 8px;"><span style="color:#b45309;">&#9679;</span> HOLE! needed a person</div><div style="margin:0 0 8px;color:#555">Press nights so far</div>'
    + '<table><tr><td><div style="margin:0 0 4px">Visits</div><div style="margin:0 0 4px">10,097</div></td><td><div style="margin:0 0 4px">Visitors</div><div>7,944</div></td></tr></table>';
  const out = plainOwnerHtml(html);
  assert.doesNotMatch(out, /●|&#9679;/);
  assert.match(out, /<div style="margin:0 0 12px;"> HOLE! needed a person<\/div>/);
  assert.match(out, /<div style="margin:0 0 12px;">Press nights so far<\/div>/);
  assert.match(out, /<div style="margin:0 0 12px;"><div>Visits<\/div> <div>10,097<\/div><\/div>/);
});

test('pictures keep what they said: score badge text, linked screenshot, no repeated poster title', () => {
  const html = '<table><tr><td><img src="https://x/poster.jpg" alt="Hamlet"></td><td><div><a href="https://s/hamlet">Hamlet</a></div><div>Broadway</div></td>'
    + '<td><img src="https://broadwayscorecard.com/api/newsletter-badge?score=83" alt="83, Critical Gold"></td></tr></table>'
    + '<p><a href="https://x/big.png"><img src="https://x/shot.png" alt="Home page"></a><span>Home page. Tap to enlarge.</span></p>'
    + '<p><a href="https://s/hamlet"><img src="https://x/poster.jpg" alt="Hamlet"></a></p>';
  const out = plainOwnerHtml(html);
  assert.match(out, /83, Critical Gold/);
  assert.equal((out.match(/Hamlet/g) || []).length, 1, out);
  assert.match(out, /<a href="https:\/\/x\/big.png">Open image<\/a>/);
  assert.doesNotMatch(out, /<img/);
});

test('a reader message keeps its line breaks', () => {
  const out = plainOwnerHtml('<div style="white-space:pre-wrap;">Line one\nLine two</div>');
  assert.match(out, /Line one<br>Line two/);
});

test('a bad character reference or odd attributes never stop the email', () => {
  const out = plainOwnerHtml('<p>Show &#9999999999; title</p><a href=http://a.com/x?y=1&t=2>go</a> <a href=http://x/>text</a>');
  assert.match(out, /data-owner-plain/);
  assert.match(out, /<a href="http:\/\/a.com\/x\?y=1&t=2">go<\/a>/);
  assert.match(out, /<a href="http:\/\/x\/">text<\/a>/);
});

test('alt text entities are not double-escaped; background-color buttons get own lines; no empty link left', () => {
  const out = plainOwnerHtml('<p>Score</p><img src="https://x/b.png" alt="Romeo &amp; Juliet, 80">'
    + '<a href="https://a" style="padding:10px;background-color:#000;">Yes</a><a href="https://b" style="padding:10px;background-color:#000;">No</a>'
    + '<p><a href="https://s/h">Hamlet</a></p><p><a href="https://s/h"><img src="https://x/p.jpg" alt="Hamlet"></a></p>');
  assert.match(out, /Romeo &amp; Juliet, 80/);
  assert.doesNotMatch(out, /&amp;amp;/);
  assert.match(out, /<div style="margin:0 0 8px;"><a href="https:\/\/a">Yes<\/a><\/div>/);
  assert.doesNotMatch(out, /<a href="https:\/\/s\/h"><\/a>/);
});

test('if the transform throws, the original email still goes out', () => {
  const dom = require('./mini-dom.js');
  const real = dom.parse;
  const warn = console.warn;
  const logged = [];
  dom.parse = () => { throw new Error('boom'); };
  console.warn = (m) => logged.push(m);
  try {
    assert.equal(plainOwnerHtml('<p style="color:red">x</p>'), '<p style="color:red">x</p>');
    assert.match(logged.join(' '), /transform failed: boom/);
  } finally { dom.parse = real; console.warn = warn; }
});

test('a button with its own explanation stays on one line; a floated count gets a separator', () => {
  const out = plainOwnerHtml('<div><a href="https://c" style="display:inline-block;padding:8px;background-color:#1d4ed8;">Chat with Claude</a> <span style="color:#666">(opens a chat)</span></div>'
    + '<div>NYC <span>Broadway</span><span style="float:right">20 shows</span></div>');
  assert.match(out, /<a href="https:\/\/c">Chat with Claude<\/a> <span>\(opens a chat\)<\/span>/);
  assert.match(out, /Broadway<\/span>\s* · <span>20 shows/);
});
