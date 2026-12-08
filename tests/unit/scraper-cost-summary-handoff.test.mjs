// BRO-8974: scraper-cost-report.yml leads its Monday email with the billed summary written by
// send-weekly-scraper-cost-email.js --html-out/--subject-out. Runs the real script (CLAUDE.md rule 15).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');

test('--html-out/--subject-out write the summary and print no numbers (public workflow log)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-summary-'));
  const html = path.join(dir, 's.html'); const subj = path.join(dir, 's.txt');
  const out = execFileSync('node', ['scripts/send-weekly-scraper-cost-email.js', `--html-out=${html}`, `--subject-out=${subj}`], { cwd: root, encoding: 'utf8' });
  assert.equal(out.trim(), 'Billed summary written.');
  assert.doesNotMatch(out, /\$\d/);
  assert.match(fs.readFileSync(subj, 'utf8'), /^Scraper cost: \$[\d,]+ a month$/);
  assert.match(fs.readFileSync(html, 'utf8'), /Scraper spend runs about \$[\d,]+ a month/);
});

test('the report workflow embeds the summary, keeps the SB alert inputs, and is the only scheduled sender', () => {
  const report = fs.readFileSync(path.join(root, '.github/workflows/scraper-cost-report.yml'), 'utf8');
  assert.match(report, /send-weekly-scraper-cost-email\.js --html-out=\/tmp\/summary\.html --subject-out=\/tmp\/summary-subject\.txt/);
  assert.match(report, /\$SUMMARY_HTML/);
  assert.match(report, /COST_SB_PROJECTED/); // SB alert routing still fed
  assert.match(report, /COST_SB_STATUS/);
  const dhc = fs.readFileSync(path.join(root, '.github/workflows/data-health-check.yml'), 'utf8');
  assert.doesNotMatch(dhc, /send-weekly-scraper-cost-email/); // one Monday email, not two
});
