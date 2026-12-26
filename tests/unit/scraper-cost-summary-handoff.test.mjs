// BRO-8974: scraper-cost-report.yml leads its Monday email with the billed summary written by
// send-weekly-scraper-cost-email.js --html-out/--subject-out. Runs the real script on fixture ledgers (CLAUDE.md rule 15).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const { makeTmpDir } = createRequire(import.meta.url)('../../scripts/lib/tmpdir-for-tests.js');

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const iso = (d) => d.toISOString().slice(0, 10);

function ledger(dir, newestDaysAgo, n = 10) {
  const rows = [];
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(Date.now() - (newestDaysAgo + i) * 86400000);
    rows.push(JSON.stringify({ day: iso(d), providers: { brightdata: { status: 'ok', cost: 3 }, browserbase: { status: 'ok', cost: 1 } } }));
  }
  const f = path.join(dir, 'ledger.jsonl'); fs.writeFileSync(f, rows.join('\n') + '\n'); return f;
}

function run(t, ledgerFile) {
  const dir = makeTmpDir(t, 'sc-summary-out-');
  const html = path.join(dir, 's.html'); const subj = path.join(dir, 's.txt');
  const r = spawnSync('node', ['scripts/send-weekly-scraper-cost-email.js', `--ledger=${ledgerFile}`, `--html-out=${html}`, `--subject-out=${subj}`], { cwd: root, encoding: 'utf8' });
  return { ...r, html: fs.existsSync(html) ? fs.readFileSync(html, 'utf8') : null, subj: fs.existsSync(subj) ? fs.readFileSync(subj, 'utf8') : null };
}

test('fresh ledger: writes summary and subject, prints no numbers (public workflow log), no stale warning', (t) => {
  const r = run(t, ledger(makeTmpDir(t, 'sc-'), 1));
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), 'Billed summary written.');
  assert.doesNotMatch(r.stdout + r.stderr, /\$\d/);
  assert.match(r.subj, /^Scraper cost: \$[\d,]+ a month$/);
  assert.match(r.html, /Scraper spend runs about \$[\d,]+ a month/);
  assert.doesNotMatch(r.html, /days old/);
});

test('stale ledger: summary carries a visible warning so an old total never reads as this week', (t) => {
  const r = run(t, ledger(makeTmpDir(t, 'sc-'), 6));
  assert.equal(r.status, 0);
  assert.match(r.html, /These billed numbers are 6 days old/);
});

test('empty or missing ledger: exits 1 with a fixed line and writes nothing', (t) => {
  const dir = makeTmpDir(t, 'sc-');
  const empty = path.join(dir, 'empty.jsonl'); fs.writeFileSync(empty, '');
  for (const f of [empty, path.join(dir, 'missing.jsonl')]) {
    const r = run(t, f);
    assert.equal(r.status, 1);
    assert.equal(r.stdout.trim(), 'No billed ledger rows; summary skipped.');
    assert.equal(r.html, null); assert.equal(r.subj, null);
  }
});

test('the report workflow embeds the summary, shows a note when it is missing, keeps SB alerts, and is the only sender', (t) => {
  const report = fs.readFileSync(path.join(root, '.github/workflows/scraper-cost-report.yml'), 'utf8');
  assert.match(report, /node scripts\/send-weekly-scraper-cost-email\.js --html-out=\/tmp\/summary\.html --subject-out=\/tmp\/summary-subject\.txt --breakdown-out=\/tmp\/breakdown\.html; then/);
  // BRO-9733: the plain-English breakdown replaced the sampled "Cost This Week" table and the raw tables.
  assert.match(report, /\$BREAKDOWN_HTML/);
  assert.doesNotMatch(report, /Cost This Week|Provider-Reported|^\s*\$WORKFLOW_ROWS\s*$/m);
  assert.match(report, /SUMMARY_HTML='[^']*billed cost summary is missing this week/);
  assert.match(report, /<\/div>\s*\n\s*\$SUMMARY_HTML|\$SUMMARY_HTML/);
  assert.match(report, /COST_SB_PROJECTED/);
  assert.match(report, /COST_SB_STATUS/);
  const dhc = fs.readFileSync(path.join(root, '.github/workflows/data-health-check.yml'), 'utf8');
  assert.doesNotMatch(dhc, /send-weekly-scraper-cost-email/);
});
