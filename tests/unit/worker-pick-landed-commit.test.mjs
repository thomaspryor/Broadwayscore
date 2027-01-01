import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const { RECENT_MAIN_MS, recentMainCards, filterLandedCards, readRecentMainCards, recentCommitPrompt } =
  require('../../scripts/lib/worker-pick-landed-commit.js');
const { pickJson, firstUnpaused } = require('../../scripts/cloud-worker-pick.js');
const serialize = (chosen) => pickJson(chosen, now, () => 'node --test fixture.test.mjs', () => false, () => ({ model: 'sonnet', reason: 'fixture' }));
const now = Date.parse('2026-12-31T00:00:00Z');
const row = (sha, subject, ms = now - 3600e3) => `${sha}\t${ms / 1000}\t${subject}`;
const a = '92883359fc60f7906d15618133c9f3012554b1aa';
const b = '829a3c61e9fa2b3663c71c308ca0481cb34fd426';
const entry = (identifier, tier = 'p0p1', resume = null) => ({ issue: { identifier }, tier, resume });

for (const [sha, subject] of [
  [a, 'Hidden-sibling settler: download the article of a hidden review that has none (BRO-10339)'],
  [b, "Hidden-review download: refuse another critic's page, a thin archive copy and a round-up; count failed saves (BRO-10339)"],
]) {
  test(`BRO-10339 incident: ${sha.slice(0, 9)} flags the landed work before another build`, () => {
    const next = entry('BRO-10353');
    const result = filterLandedCards([entry('BRO-10339'), next], recentMainCards(row(sha, subject), now));
    assert.deepEqual(result.queue.map(q => q.issue.identifier), ['BRO-10339', 'BRO-10353']);
    assert.equal(result.queue[0].recentCommit.sha, sha);
    assert.match(result.queue[0].recentCommit.instructions, /VERIFY.*origin\/main/);
    assert.equal(result.queue[1], next);
  });
}

test('exact IDs, case insensitive, including multiple cards in one subject', () => {
  const cards = recentMainCards(row(a, 'fix(bro-10339): shared with BRO-21; not XBRO-7 or BRO-103390'), now);
  assert.deepEqual([...cards.keys()], ['BRO-10339', 'BRO-21', 'BRO-103390']);
  assert.equal(filterLandedCards([entry('BRO-1033')], cards).queue[0].recentCommit, undefined);
});

test('every tier stays queued in order without mutating input', () => {
  const queue = [entry('BRO-1'), entry('BRO-2', 'p2-fallback'), entry('BRO-3', 'p3-fallback'), entry('BRO-4')];
  const cards = recentMainCards(row(a, 'fix: BRO-1 BRO-2 BRO-3'), now);
  const result = filterLandedCards(queue, cards).queue;
  assert.deepEqual(result.map(q => q.issue.identifier), queue.map(q => q.issue.identifier));
  assert.equal(result.filter(q => q.recentCommit).length, 3);
  assert.equal(result[3], queue[3]);
  assert.ok(queue.every(q => !q.recentCommit));
  assert.equal(queue.length, 4);
  assert.equal(cards.size, 3);
});

test('a partial landing does not hide an existing resume', () => {
  const resume = entry('BRO-10339', 'p0p1', { ref: 'land/bro-10339-rest' });
  const [annotated] = filterLandedCards([resume], recentMainCards(row(a, '(BRO-10339)'), now)).queue;
  assert.equal(annotated.resume, resume.resume);
  assert.equal(annotated.recentCommit.sha, a);
});

test('latest matching commit wins, independent of log ordering', () => {
  const log = [row(a, '(BRO-10339)', now - 7200e3), row(b, 'fix(BRO-10339): follow-up')].join('\n');
  assert.equal(recentMainCards(log, now).get('BRO-10339').sha, b);
});

test('old, future, malformed and empty history never suppress cards', () => {
  const log = [row(a, '(BRO-1)', now - RECENT_MAIN_MS - 1000), row(a, '(BRO-2)', now + 1000),
    'bad-sha\t1\tBRO-3', `${a}\tinvalid\tBRO-4`, row(a, 'unrelated maintenance'), ''].join('\n');
  assert.equal(recentMainCards(log, now).size, 0);
  assert.equal(recentMainCards('', now).size, 0);
  assert.equal(recentMainCards(row(a, '(BRO-5)', now - RECENT_MAIN_MS), now).size, 1);
});

test('history read targets only origin/main subjects, once, with bounded resources', () => {
  const calls = [];
  const cards = readRecentMainCards({ nowMs: now, cwd: '/fixture', execFileSync: (...args) => {
    calls.push(args);
    return row(a, '(BRO-10339)');
  } });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(0, 2), ['git', ['log', 'origin/main', '--since=2026-12-24T00:00:00.000Z', '--format=%H%x09%ct%x09%s']]);
  assert.equal(calls[0][2].cwd, '/fixture');
  assert.equal(calls[0][2].timeout, 15000);
  assert.equal(cards.get('BRO-10339').sha, a);
});

test('unavailable git warns and leaves the queue available', () => {
  const warnings = [];
  const cards = readRecentMainCards({ nowMs: now, execFileSync: () => { throw new Error('missing origin/main'); }, warn: (s) => warnings.push(s) });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /unavailable/);
  const queue = [entry('BRO-10339')];
  assert.deepEqual(filterLandedCards(queue, cards), { queue });
});

test('a partial landing returned to Todo without a resume stays pickable', async () => {
  const partial = entry('BRO-10339');
  const { BOUNCED_MARKER, PARTIAL_HEADING, codexBouncedRecently } = require('../../scripts/lib/codex-runner.js');
  partial.issue.priority = 2;
  partial.issue.state = { name: 'Todo', type: 'unstarted' };
  partial.issue.comments = { nodes: [{ body: `${BOUNCED_MARKER}\n${PARTIAL_HEADING}\n\nWhat is left: apply the data fix.`, createdAt: new Date(now - 4 * 86400e3).toISOString() }] };
  assert.equal(codexBouncedRecently(partial.issue.comments.nodes, now), false, 'the 3-day partial bounce has expired');
  const { queue } = filterLandedCards([partial], recentMainCards(row(a, 'fix(BRO-10339): partial fix'), now));
  assert.equal(queue.length, 1);
  assert.equal(queue[0].issue, partial.issue);
  const chosen = await firstUnpaused(queue, now, {});
  assert.equal(chosen, queue[0]);
  const pick = serialize(chosen);
  assert.equal(pick.state, 'Todo');
  assert.equal(pick.resume, undefined);
  assert.equal(pick.recentCommit.sha, a);
  assert.match(pick.recentCommit.instructions, /latest.*what is left/);
});

for (const reason of ['failed data-fix apply', 'reopened card', 'mere mention', 'P0', 'START-NOW']) {
  test(`${reason} keeps its place and commit evidence`, () => {
    const first = entry('BRO-10339');
    first.issue.priority = 1;
    first.issue.description = reason;
    const result = filterLandedCards([first, entry('BRO-2')], recentMainCards(row(a, `fix(BRO-10339): ${reason}`), now));
    assert.equal(result.queue[0].issue, first.issue);
    assert.equal(result.queue[0].recentCommit.sha, a);
    assert.equal(result.queue.length, 2);
  });
}

test('single pick and list serialization carry the same complete evidence', () => {
  const { queue } = filterLandedCards([entry('BRO-10339'), entry('BRO-2')], recentMainCards(row(a, 'fix(BRO-10339): partial'), now));
  const pick = serialize(queue[0]);
  const picks = queue.map(serialize);
  assert.deepEqual(pick.recentCommit, picks[0].recentCommit);
  assert.equal(pick.recentCommit.sha, a);
  assert.equal(pick.recentCommit.subject, 'fix(BRO-10339): partial');
  assert.equal(pick.recentCommit.committedAt, new Date(now - 3600e3).toISOString());
  assert.match(pick.recentCommit.instructions, /fresh origin\/main before building/);
  assert.match(pick.recentCommit.instructions, /[Cc]lose.*done.*only what remains/);
  assert.equal(picks[1].recentCommit, undefined);
  assert.equal(serialize(null), null);
});

test('Codex prompt carries the evidence and the verification instructions', () => {
  const { queue } = filterLandedCards([entry('BRO-10339')], recentMainCards(row(a, 'fix(BRO-10339): partial'), now));
  const text = recentCommitPrompt(queue[0].recentCommit);
  for (const field of ['sha', 'subject', 'committedAt', 'instructions']) assert.ok(text.includes(queue[0].recentCommit[field]), field);
  assert.match(text, /runner.*clos/i);
  assert.equal(recentCommitPrompt(), '');
});

test('both picker lanes and the Codex prompt use the evidence', () => {
  const source = readFileSync(new URL('../../scripts/cloud-worker-pick.js', import.meta.url), 'utf8');
  assert.match(source, /const \{ queue \} = filterLandedCards\(\s*buildPickQueue\(findResume\(issues, nowMs\), tiers\), readRecentMainCards\(\{ nowMs \}\)\)/);
  assert.ok(source.indexOf('filterLandedCards(') < source.indexOf('if (listN)'));
  assert.match(source, /picks\.push\(pickJson\(chosen,/);
  assert.match(source, /pick: pickJson\(chosen,/);
  assert.match(source, /let rest = queue\.filter/);
  assert.match(source, /let claudeQueue = queue/);
  const runner = readFileSync(new URL('../../scripts/codex/daily-runner.js', import.meta.url), 'utf8');
  assert.match(runner, /recentCommitPrompt\(pick\.recentCommit\)/);
  assert.match(runner, /extra: \[recentCommitNote, extra\]\.filter\(Boolean\)\.join\('\\n\\n'\)/);
});
