// BRO-7333: the comment-door twin of BRO-5456's create-time vacuous-VERIFY refusal.
// Fixtures are the real comment shapes that re-created the "armed-but-vacuous
// backlog cards" health row after BRO-5456 landed (BRO-7075, BRO-6917, BRO-6965).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { vacuousCommentReason, checkVacuousComment } = require('./vacuous-verify-comment-guard.js');

const ON_MAIN = new Set(['scripts/lib/email-type-floor.js', 'src/lib/google-one-tap.ts', 'scripts/lib/titled-blog-collect.js']);
const existsFn = (p) => ON_MAIN.has(p);

// BRO-7075 2026-11-29: a paused report re-asserted the shipped file, superseding the 11-11 rearm.
const BRO7075_PAUSE = '**Session report (paused)**\n\nCloud worker: the code shipped 2026-11-07. RECHECK-AFTER: 2026-12-06\n\n## Acceptance criteria\nVERIFY: test -f scripts/lib/email-type-floor.js\n';
// BRO-6917 2026-11-21: a correction comment chose test -f so the nightly recheck would NOT close it.
const BRO6917_CORRECTION = 'VERIFY (correction): test -f src/lib/google-one-tap.ts\n\nThe nightly recheck would otherwise run the unit test, which passes today.';
// BRO-6965: the description's honest test -f on a file the work created, still the check once the work landed.
const BRO6965_DESC = '## Acceptance criteria\n\nVERIFY: test -f scripts/lib/titled-blog-collect.js\n';

test('refuses a paused report whose own VERIFY is a test -f on a shipped file (BRO-7075)', () => {
  const r = vacuousCommentReason({ newBody: BRO7075_PAUSE, staysOpen: true, checkEffective: true, existsFn });
  assert.match(r, /this comment's VERIFY "test -f scripts\/lib\/email-type-floor\.js" cannot tell done from not done/);
  assert.match(r, /owner-judgment/);
});

test('refuses a comment-only VERIFY correction to a shipped file (BRO-6917)', () => {
  const r = vacuousCommentReason({ newBody: BRO6917_CORRECTION, staysOpen: true, existsFn });
  assert.match(r, /google-one-tap\.ts/);
});

test('refuses a pause that leaves the card on a now-satisfied description check (BRO-6965)', () => {
  const r = vacuousCommentReason({
    newBody: '**Session report (paused)**\n\nLanded; waiting on the collect retry. RECHECK-AFTER: 2026-11-05',
    description: BRO6965_DESC, comments: [], staysOpen: true, checkEffective: true, existsFn,
  });
  assert.match(r, /card stays open on its current check \(from the card description\)/);
});

test('a pause that names a real check supersedes the stale description check', () => {
  const r = vacuousCommentReason({
    newBody: 'Paused.\n\nVERIFY: node --test tests/unit/daily-lane-feeds.test.mjs',
    description: BRO6965_DESC, staysOpen: true, checkEffective: true, existsFn,
  });
  assert.equal(r, null);
});

test('VERIFY: owner-judgment is an accepted way to park on an observation', () => {
  const r = vacuousCommentReason({
    newBody: 'Paused until the first real send.\n\nVERIFY: owner-judgment',
    description: BRO6965_DESC.replace('titled-blog-collect.js', 'not-yet.js'), staysOpen: true, checkEffective: true, existsFn,
  });
  assert.equal(r, null);
});

test('a test -f on a file the work will create is still fine', () => {
  assert.equal(vacuousCommentReason({ newBody: 'VERIFY: test -f scripts/lib/new-thing.js', staysOpen: true, checkEffective: true, existsFn }), null);
});

test('closing posts (done / canceled) are never refused', () => {
  assert.equal(vacuousCommentReason({ newBody: BRO7075_PAUSE, staysOpen: false, existsFn }), null);
});

test('comment-only notes do not judge the description check (only the comment itself)', () => {
  const r = vacuousCommentReason({ newBody: 'Progress note, no VERIFY here.', description: BRO6965_DESC, staysOpen: true, checkEffective: false, existsFn });
  assert.equal(r, null);
});

test('kill switch downgrades the refusal to a warning; errors fail open', () => {
  const p = { newBody: BRO6917_CORRECTION, staysOpen: true, existsFn };
  assert.equal(checkVacuousComment(p, {}).refuse, true);
  const off = checkVacuousComment(p, { LINEAR_COMMENT_VACUOUS_VERIFY_REFUSE: '0' });
  assert.equal(off.refuse, false);
  assert.ok(off.reason);
  const broken = checkVacuousComment({ newBody: BRO6917_CORRECTION, staysOpen: true, existsFn: () => { throw new Error('git down'); } });
  assert.equal(broken.refuse, false);
});

test('an unresolvable path (no origin/main answer) fails open', () => {
  assert.equal(vacuousCommentReason({ newBody: BRO6917_CORRECTION, staysOpen: true, existsFn: () => null }), null);
});

// Wiring, end to end in real subprocesses (a process.exit stub would be masked by
// the CLIs' own try/catch). Uses the real origin/main oracle on a real file, so it
// skips on a checkout with no origin/main ref (the probe fails open there by design).
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ORIGIN_MAIN_KNOWN = require('./origin-main-path-check.js').pathExistsOnOriginMain('scripts/linear-session.js', { fileOnly: true }) === true;
const SHIPPED = 'scripts/linear-session.js';
const ENV = { ...process.env, LINEAR_API_KEY: 'test-key', LINEAR_COMMENT_VACUOUS_VERIFY_REFUSE: '',
  // BRO-9002's prove-now gate runs first and refuses these fixtures' parked
  // RECHECK dates (exit 10); this file tests the vacuous-VERIFY guard alone.
  PROVE_NOW_GATE_DISABLED: '1' };

function runReport({ status, verification, description = 'n/a' }) {
  const issue = { id: 'issue-uuid-7333', identifier: 'BRO-9733', title: 'fixture', description, url: 'https://linear.app/x/BRO-9733',
    priority: 3, state: { id: 's-p', name: 'In Progress', type: 'started' }, labels: { nodes: [] }, comments: { nodes: [] } };
  const script = `
    global.fetch = async (_u, o) => {
      const q = JSON.parse(o.body).query;
      if (q.includes('commentCreate')) { console.error('CREATE_COMMENT_CALLED'); return { json: async () => ({ data: { commentCreate: { success: true, comment: { id: 'c' } } } }) }; }
      if (q.includes('issue(id:')) return { json: async () => ({ data: { issue: ${JSON.stringify(issue)} } }) };
      throw new Error('STOP_AFTER_GUARD');
    };
    require('./scripts/linear-session.js').cmdReport(${JSON.stringify({ issue: 'BRO-9733', status, summary: 'Landed; waiting on traffic. RECHECK-AFTER: 2026-12-21', verification })}, { readLaunchEntries: () => [] })
      .catch((e) => { console.error('REJECTED ' + e.message); process.exit(3); });
  `;
  return spawnSync(process.execPath, ['-e', script], { cwd: ROOT, encoding: 'utf8', timeout: 30000, env: ENV });
}

test('report --status=paused with a vacuous VERIFY is refused (exit 9) before the comment posts', { skip: !ORIGIN_MAIN_KNOWN }, () => {
  const res = runReport({ status: 'paused', verification: `VERIFY: test -f ${SHIPPED}` });
  assert.equal(res.status, 9, res.stderr);
  assert.match(res.stderr, /REFUSED \(vacuous-verify\)/);
  assert.doesNotMatch(res.stderr, /CREATE_COMMENT_CALLED/);
});

test('report --status=paused leaving a satisfied description check is refused too', { skip: !ORIGIN_MAIN_KNOWN }, () => {
  const res = runReport({ status: 'paused', description: `## Acceptance criteria\n\nVERIFY: test -f ${SHIPPED}\n` });
  assert.equal(res.status, 9, res.stderr);
});

test('report --status=paused with a real check gets past the guard and posts', { skip: !ORIGIN_MAIN_KNOWN }, () => {
  const res = runReport({ status: 'paused', verification: 'VERIFY: node --test scripts/lib/vacuous-verify-comment-guard.test.mjs', description: `VERIFY: test -f ${SHIPPED}` });
  assert.notEqual(res.status, 9, res.stderr);
  assert.match(res.stderr, /CREATE_COMMENT_CALLED/);
});

function runUpdate(argv) {
  const issue = { id: 'issue-uuid-7333', identifier: 'BRO-9733', title: 'fixture', url: 'https://linear.app/x', description: 'n/a',
    state: { id: 's-p', name: 'In Progress', type: 'started' }, comments: { nodes: [] }, relations: { nodes: [] } };
  const states = [{ id: 's-p', name: 'In Progress', type: 'started' }, { id: 's-pa', name: 'Paused', type: 'started' }, { id: 's-d', name: 'Done', type: 'completed' }];
  const script = `
    require('./scripts/linear-brain.js').main(${JSON.stringify(argv)}, {
      getIssue: async () => (${JSON.stringify(issue)}),
      getTeam: async () => ({ states: ${JSON.stringify(states)} }),
      updateIssue: async () => { console.error('UPDATE_ISSUE_CALLED'); },
      createComment: async () => { console.error('CREATE_COMMENT_CALLED'); },
      createIssueRelation: async () => {},
    });
  `;
  return spawnSync(process.execPath, ['-e', script], { cwd: ROOT, encoding: 'utf8', timeout: 30000, env: ENV });
}

test('linear-brain update --comment "VERIFY (correction): test -f <shipped>" is refused before any write', { skip: !ORIGIN_MAIN_KNOWN }, () => {
  const res = runUpdate(['update', 'BRO-9733', '--comment', `VERIFY (correction): test -f ${SHIPPED}`]);
  assert.equal(res.status, 1, res.stderr);
  assert.match(res.stderr, /REFUSED \(BRO-7333 vacuous-verify\)/);
  assert.doesNotMatch(res.stderr, /CREATE_COMMENT_CALLED|UPDATE_ISSUE_CALLED/);
});

test('linear-brain update with a plain progress comment still writes', { skip: !ORIGIN_MAIN_KNOWN }, () => {
  const res = runUpdate(['update', 'BRO-9733', '--comment', 'progress note']);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr, /CREATE_COMMENT_CALLED/);
});

// Cousin (BRO-7333): the marker must accept the same "(correction)" prefix a command does,
// or a correction retiring a vacuous command in favour of the marker arms nothing.
test('"VERIFY (correction): owner-judgment" supersedes an older vacuous correction', () => {
  const { evaluateVerifiability } = require('./verify-gate.js');
  const g = evaluateVerifiability('n/a', [BRO6917_CORRECTION, 'VERIFY (correction): owner-judgment\n\nwaiting on traffic']);
  assert.equal(g.ownerJudgment, true);
  assert.equal(g.cmd, null);
  assert.equal(vacuousCommentReason({ newBody: 'VERIFY (correction): owner-judgment', description: 'n/a', comments: [BRO6917_CORRECTION], staysOpen: true, checkEffective: true, existsFn }), null);
});

test('a card with a possibly truncated comment list is not judged on its inherited check', () => {
  const many = Array.from({ length: 250 }, (_, i) => `note ${i}`);
  assert.equal(vacuousCommentReason({ newBody: 'Paused.', description: BRO6965_DESC, comments: many, staysOpen: true, checkEffective: true, existsFn }), null);
  // the comment's own VERIFY is still judged
  assert.match(vacuousCommentReason({ newBody: BRO6917_CORRECTION, comments: many, staysOpen: true, checkEffective: true, existsFn }), /google-one-tap/);
});

test('report --status=in-review leaving a satisfied description check is refused', { skip: !ORIGIN_MAIN_KNOWN }, () => {
  const res = runReport({ status: 'in-review', description: `## Acceptance criteria\n\nVERIFY: test -f ${SHIPPED}\n` });
  assert.equal(res.status, 9, res.stderr);
});

test('report --status=blocked judges only its own VERIFY, not the inherited one', { skip: !ORIGIN_MAIN_KNOWN }, () => {
  assert.equal(runReport({ status: 'blocked', verification: `VERIFY: test -f ${SHIPPED}` }).status, 9);
  const inherited = runReport({ status: 'blocked', description: `VERIFY: test -f ${SHIPPED}` });
  assert.notEqual(inherited.status, 9, inherited.stderr);
  assert.match(inherited.stderr, /CREATE_COMMENT_CALLED/);
});

test('report --status=done is never judged', { skip: !ORIGIN_MAIN_KNOWN }, () => {
  const res = runReport({ status: 'done', verification: `VERIFY: test -f ${SHIPPED}` });
  assert.notEqual(res.status, 9, res.stderr);
});
