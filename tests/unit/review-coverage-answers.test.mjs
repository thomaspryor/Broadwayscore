// BRO-9075 / BRO-9076: a "GAP n: ran <cmd>" answer for a command that really ran must be accepted despite quoting
// and whitespace differences, and a rejection must say why (closest command that ran, which check file is missing).
// Requires the real module (rule 15).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { verifyRan, evaluateGapAnswers, answerArgs } = createRequire(import.meta.url)('../../scripts/lib/skeptic-gap-answers.js');

const bash = (id, command) => ({ kind: 'assistant_tool_use', name: 'Bash', id, input: { command } });
const ok = (id, content = 'done') => ({ kind: 'tool_result', tool_use_id: id, content, isError: false });

const SCRIPT = "const s=require('./corpus/shows.json');let n=0;for(const x of s.shows){if(x.id)n++}console.log(n)";
const REAL = `cd /w && node -e "${SCRIPT}"`;
const gap = { n: 1, what: 'corpus never run', check: 'node -e over corpus/shows.json' };
const events = [bash('a', REAL), ok('a')];

test('BRO-9075: the exact command is accepted (baseline)', () => {
  assert.equal(verifyRan(`node -e "${SCRIPT}"`, gap, events, -1).ok, true);
});

test('BRO-9075: a prefix that stops before the file name is accepted when the command that ran names the file', () => {
  const r = verifyRan('node -e "const s=require(', gap, events, -1);
  assert.equal(r.ok, true, JSON.stringify(r));
});

test('BRO-9075: escaped quotes, smart quotes, single quotes and whitespace differences do not matter', () => {
  for (const claim of [
    `node -e \\"${SCRIPT}\\"`,
    `node -e “${SCRIPT}”`,
    `node -e "${SCRIPT.replace(/;/g, ';  ')}"`,
    `node -e "${SCRIPT.replace(/;/g, ';\n')}"`,
    `\`node -e "${SCRIPT}"\` (corpus run)`,
  ]) assert.equal(verifyRan(claim, gap, events, -1).ok, true, claim);
});

test('BRO-9075: an answer passed through --answer with shell-escaped quotes round-trips', () => {
  const cmd = `node scripts/lib/review-coverage.mjs --record --answer="GAP 1: ran node -e \\"${SCRIPT}\\""`;
  const [answer] = answerArgs(cmd);
  const r = evaluateGapAnswers([...events, bash('r', cmd)], {
    firstIdx: -1, lastIdx: -1, lastMessage: '',
    reportText: 'SKEPTIC REVIEW: 1 material gap(s)\n1. corpus never run\n   check: node -e over corpus/shows.json\n',
  });
  assert.match(answer, /^GAP 1: ran node -e "const s=require/);
  assert.deepEqual(r.answered, [1], JSON.stringify(r.unanswered));
});

test('BRO-9075: it still refuses what did not run, and says which command was closest', () => {
  const miss = verifyRan(`node -e "const t=require('./corpus/other.json');console.log(t.length)"`, gap, events, -1);
  assert.equal(miss.ok, false);
  assert.match(miss.why, /closest command that ran/i, 'names the nearest run');
  assert.match(miss.why, /node -e "const s=require/, 'quotes the nearest run');

  const echoed = verifyRan(`node -e "${SCRIPT}"`, gap, [bash('e', `echo 'node -e "${SCRIPT}"'`), ok('e')], -1);
  assert.equal(echoed.ok, false, 'echoing a command is not running it');

  const failed = verifyRan(`node -e "${SCRIPT}"`, gap, [bash('f', REAL), ok('f', '# fail 2\nnot ok 1 - x')], -1);
  assert.equal(failed.ok, false, 'failing output still does not count');
});

test('BRO-9075: a command that ran without the check file is refused and the message lists the files it does name', () => {
  const other = [bash('o', 'node -e "console.log(require(\'./corpus/other.json\').length)"'), ok('o')];
  const r = verifyRan('node -e "console.log(require(', gap, other, -1);
  assert.equal(r.ok, false);
  assert.match(r.why, /shows\.json/, 'names the file the check wants');
  assert.match(r.why, /other\.json/, 'names the file the command ran with');
});

test('BRO-9075: whitespace inside a quoted argument still matters, and a claim must end at a token boundary', () => {
  const g = { n: 1, what: 'x', check: 'node --test scripts/lib/a.test.mjs' };
  const ev = [bash('q', "node -e \"console.log('a b')\" scripts/lib/a.test.mjs"), ok('q'), bash('t', 'node --test scripts/lib/a.test.mjsx'), ok('t')];
  assert.equal(verifyRan("node -e \"console.log('ab')\" scripts/lib/a.test.mjs", g, ev, -1).ok, false, 'a b is not ab');
  assert.equal(verifyRan('node --test scripts/lib/a.test.mjs', g, ev, -1).ok, false, 'a.test.mjsx is not a.test.mjs');
  assert.equal(verifyRan("node -e \"console.log('a b')\" scripts/lib/a.test.mjs", g, ev, -1).ok, true);
});
