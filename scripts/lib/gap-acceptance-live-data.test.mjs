// LIVE-DATA-LANE: reads three real review texts (copyrighted, so they cannot be fixtures in this repo).
// Split from gap-acceptance.test.mjs so that file stays in the blocking batch (BRO-8491).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const CORPUS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'review-texts');
const corpusText = (f) => { try { return JSON.parse(fs.readFileSync(path.join(CORPUS, f), 'utf8')).fullText; } catch { return null; } };
test('real corpus: the An Ark interview is refused; two real tv-radio/life-style theatre reviews still pass (BRO-7963)', { skip: !corpusText('an-ark-off-broadway-2026/sunday-times--unknown.json') }, () => {
  const { interviewTextSignals } = require('./serp-non-review-url.js');
  assert.equal(interviewTextSignals(corpusText('an-ark-off-broadway-2026/sunday-times--unknown.json')).interview, true);
  for (const f of ['hedda-gabler-west-end-2016/times-uk--ann-treneman.json', 'tartuffe-west-end-2019/times-uk--ann-treneman.json']) {
    const t = corpusText(f);
    if (t) assert.equal(interviewTextSignals(t).interview, false, f);
  }
});
