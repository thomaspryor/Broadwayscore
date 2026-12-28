// BRO-8968: collect-review-texts' fatal data push leaves data/audit/gemini-usage-ledger.jsonl unstaged
// (7.7 MB; it made the API fallback lose the race on main). That is only safe while a later step in the
// SAME job commits it: the non-fatal "Commit LLM usage ledger" step (commit-scraper-spend-ledger, BRO-7521).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import yaml from 'js-yaml';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const RESET = 'git reset -q -- data/audit/gemini-usage-ledger.jsonl';

export function jobsMissingLedgerStep(wf) {
  const bad = [];
  let resets = 0;
  for (const [name, job] of Object.entries(wf.jobs || {})) {
    const steps = job.steps || [];
    const i = steps.findIndex((s) => String(s.run || '').includes(RESET));
    if (i === -1) continue;
    resets++;
    const later = steps.slice(i + 1).some((s) => /commit-scraper-spend-ledger/.test(String(s.uses || ''))
      && /always\(\)/.test(String(s.if || '')));
    if (!later) bad.push(name);
  }
  return { resets, bad };
}

test('detector: flags a job that drops the ledger with no later always() ledger step', () => {
  const ok = { jobs: { a: { steps: [{ run: RESET }, { uses: './.github/actions/commit-scraper-spend-ledger', if: 'always()' }] } } };
  const missing = { jobs: { a: { steps: [{ run: RESET }, { run: 'echo hi' }] } } };
  const before = { jobs: { a: { steps: [{ uses: './.github/actions/commit-scraper-spend-ledger', if: 'always()' }, { run: RESET }] } } };
  assert.deepEqual(jobsMissingLedgerStep(ok).bad, []);
  assert.deepEqual(jobsMissingLedgerStep(missing).bad, ['a']);
  assert.deepEqual(jobsMissingLedgerStep(before).bad, ['a']);
});

test('every workflow that drops the LLM ledger from its data push commits it later in the same job', () => {
  const dir = path.join(ROOT, '.github/workflows');
  let total = 0;
  const bad = [];
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.yml'))) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    if (!src.includes(RESET)) continue;
    const r = jobsMissingLedgerStep(yaml.load(src));
    total += r.resets;
    for (const j of r.bad) bad.push(`${f}:${j}`);
  }
  assert.ok(total >= 2, `expected collect-review-texts' two sweeps to drop the ledger, saw ${total}`);
  assert.deepEqual(bad, [], `ledger rows would be lost (no later always() commit-scraper-spend-ledger step): ${bad.join(', ')}`);
});
