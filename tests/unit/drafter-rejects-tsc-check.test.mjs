import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { classifyDraftVacuousCheck } = require('../../scripts/lib/draft-vacuous-check.js');
const exists = () => true;

test('drafts reject both supported standalone TypeScript checks', () => {
  for (const command of ['npx tsc --noEmit', 'npx tsc --noEmit -p scripts/llm-scoring/tsconfig.json']) {
    assert.equal(classifyDraftVacuousCheck(command, exists)?.kind, 'typecheck-only', command);
  }
});

test('drafts preserve existing checks and test-file rejection', () => {
  assert.equal(classifyDraftVacuousCheck('node --test tests/unit/example.test.mjs', exists), null);
  assert.equal(classifyDraftVacuousCheck('npm run lint', exists), null);
  assert.equal(classifyDraftVacuousCheck('test -f scripts/example.js', exists)?.kind, 'test-f-satisfied');
});

const { buildEnrichPrompt, buildEnrichRetryPrompt } = require('../../scripts/lib/enrich-card-prompts.js');
const card = { name: 'Fix a broken parser', notes: 'Repair parser behavior', tags: [] };

test('initial prompt asks for a behavior test and does not offer type checks', () => {
  const prompt = buildEnrichPrompt(card);
  assert.doesNotMatch(prompt, /npx tsc --noEmit/);
  assert.match(prompt, /type check alone is rejected/i);
  assert.match(prompt, /node --test/);
});

test('retry guidance rejects type checks and directs the model to behavior tests', () => {
  for (const kind of ['typecheck-only', 'filer-verify-invented-path']) {
    const prompt = buildEnrichRetryPrompt(card, 'bad command', 'rejected', kind);
    assert.doesNotMatch(prompt, /(?:fall back to|or) `npx tsc --noEmit`/i);
    assert.match(prompt, /tsc is not accepted here even if listed/i);
    assert.match(prompt, /behavior test/i);
    if (kind === 'typecheck-only') assert.match(prompt, /cannot prove the requested behavior.*behavior test/i);
    if (kind === 'filer-verify-invented-path') assert.match(prompt, /existing.*node --test.*affected module/i);
  }
});
