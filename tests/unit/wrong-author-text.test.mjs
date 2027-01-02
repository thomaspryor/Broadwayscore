// BRO-10429: another critic's article saved as this critic's review. All prose here is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
const require = createRequire(import.meta.url);
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([]));
const { findTextOwner } = require('../../scripts/lib/wrong-author-text.js');
const { isIntentionalClear } = require('../../scripts/lib/review-write-guard.js');
const { classifyLlmExclusion } = require('../../scripts/lib/llm-scoring-parity.js');
const { isFullTextWrongAuthorActive } = require('../../scripts/lib/review-guards.js');

const prose = (seed) => Array.from({ length: 200 }, (_, i) => `${seed}${(i * 7919) % 997}`).join(' ');
const rec = (criticName, fullText, extra = {}) => ({ criticName, fullText, outletId: 'paper', ...extra });
const victim = () => rec('Ada Quill', prose('lamp'), { dtliExcerpt: 'A bright evening in a small house, and Quill would happily go again.', llmPullQuote: 'A line by Marsh.', assignedScore: 88, llmScore: { score: 88 }, llmMetadata: { m: 1 }, contentVerification: { wrongArticle: true, confidence: 'high' }, scoreSource: 'llm-v6', ensembleData: { a: 1 } });
const owner = { file: 'other--ben-marsh.json', data: rec('Ben Marsh', `Menu Search ${prose('lamp')}`) };

test('a colleague with the same text is named as the owner', () => {
  const r = findTextOwner({ file: 'paper--ada-quill.json', data: victim() }, [owner]);
  assert.equal(r.ok, true);
  assert.equal(r.critic, 'Ben Marsh');
});

test('never touched: own text, same critic elsewhere, no excerpt to fall back on, no critic name, locked', () => {
  const t = (data, others = [owner]) => findTextOwner({ file: 'paper--ada-quill.json', data }, others).ok;
  assert.equal(t({ ...victim(), fullText: prose('door') }), false);
  assert.equal(t(victim(), [{ file: 'x.json', data: rec('Ada Quill', prose('lamp')) }]), false, 'a reprint by the same critic is not a mix-up');
  assert.equal(t(victim(), [{ file: 'x.json', data: rec('Ada Quil', prose('lamp')) }]), false, 'nor is a misspelling of the name');
  assert.equal(t({ ...victim(), dtliExcerpt: null }), false);
  assert.equal(t({ ...victim(), dtliExcerpt: 'Too short.' }), false, 'the scorer would refuse it');
  assert.equal(t({ ...victim(), fullText: `By Ada Quill ${prose('lamp')}` }), false, 'a signed text is its own');
  assert.equal(t({ ...victim(), criticName: 'Unknown' }), false);
  assert.equal(t({ ...victim(), _locked: true }), false);
});

test('apply-audit-flags --files writes all or nothing, and only with --apply', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wat-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'lamp-2020'));
  const put = (f, d) => fs.writeFileSync(path.join(dir, 'lamp-2020', f), JSON.stringify({ showId: 'lamp-2020', ...d }));
  const text = (f) => JSON.parse(fs.readFileSync(path.join(dir, 'lamp-2020', f), 'utf8')).fullText;
  put('paper--ada-quill.json', victim());
  put(owner.file, owner.data);
  put('solo--cy-dunn.json', rec('Cy Dunn', prose('door'), { dtliExcerpt: 'Fine.' }));
  const run = (...a) => spawnSync(process.execPath, ['scripts/apply-audit-flags.js', ...a], { cwd: path.resolve(import.meta.dirname, '../..'), env: { ...process.env, REVIEW_TEXTS_DIR: dir }, encoding: 'utf8' });
  const one = '--files=lamp-2020/paper--ada-quill.json';
  assert.equal(run(one, '--expect=1').status, 0);
  assert.ok(text('paper--ada-quill.json'), 'dry run writes nothing');
  assert.equal(run(`${one},lamp-2020/solo--cy-dunn.json`, '--expect=2', '--apply').status, 1);
  assert.equal(run(one, '--apply').status, 1, 'no --expect');
  assert.equal(run(`${one},lamp-2020/${owner.file}`, '--expect=2', '--apply').status, 1, 'never both sides of one mix-up');
  assert.equal(run(`${one},lamp-2020/paper--ada-quill.json`, '--expect=2', '--apply').status, 1, 'a repeat does not count twice');
  assert.equal(run('--files=../lamp-2020/paper--ada-quill.json', '--expect=1', '--apply').status, 1);
  assert.equal(run(one.replace('files', 'file'), '--expect=1', '--apply').status, 1, 'a typo never reaches the report mode');
  assert.equal(run('--expect=1', '--apply').status, 1);
  assert.ok(text('paper--ada-quill.json') && text(owner.file), 'refused runs write nothing');
  const ok = run(one, '--expect=1', '--apply');
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  const d = JSON.parse(fs.readFileSync(path.join(dir, 'lamp-2020/paper--ada-quill.json'), 'utf8'));
  assert.equal(d.fullText, undefined);
  for (const k of ['assignedScore', 'llmScore', 'llmMetadata', 'scoreSource', 'ensembleData']) assert.equal(d[k], undefined, k);
  // The same job's push step compares with the committed copy; it must not bring the borrowed score back.
  for (const k of ['fullText', 'assignedScore', 'llmScore', 'llmMetadata', 'ensembleData', 'contentVerification']) assert.equal(isIntentionalClear(k, d), true, `${k} stays cleared`);
  assert.equal(d.contentTier, 'excerpt');
  assert.equal(d.needsRescore, true, 'the scorer queue takes only true, never a label');
  assert.equal(d.llmPullQuote, undefined, 'the other writer is not quoted');
  assert.ok(d.dtliExcerpt && d.fullTextWrongAuthorAt);
  assert.equal(classifyLlmExclusion(d) || '', '', 'the scorer takes it');
  assert.equal(isFullTextWrongAuthorActive(d), true, 'the rebuild scores it from the excerpt');
  assert.ok(text(owner.file), 'the real owner keeps the text');
});
