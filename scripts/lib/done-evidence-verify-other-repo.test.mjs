// BRO-9870: the Done gate confirms a merged PR in an allowlisted sibling repo (tech-scorecard)
// through the GitHub API, and fails closed on everything else.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const V = require('./done-evidence-verify.js');

const REPO = 'thomaspryor/tech-scorecard';
const PR_URL = `https://github.com/${REPO}/pull/106`;
const MERGE = 'a'.repeat(40);

function run(prJson, compareJson, { issue = 'BRO-9820', url = PR_URL } = {}) {
  const calls = [];
  const httpGetJson = (u) => {
    calls.push(u);
    if (/\/pulls\//.test(u)) return typeof prJson === 'function' ? prJson() : prJson;
    if (/\/compare\//.test(u)) return typeof compareJson === 'function' ? compareJson() : compareJson;
    return null;
  };
  const remote = V.makeRemoteLookup({ originRepo: 'thomaspryor/broadwayscore', httpGetJson });
  const siblingCommit = (r, s) => remote.commitIn(r, s);
  siblingCommit.lastError = null;
  const siblingPull = (r, n) => remote.pullIn(r, n);
  const refs = V.extractEvidenceRefs(`merged ${url}`, { originRepo: 'thomaspryor/Broadwayscore' });
  const result = V.evaluateEvidence(refs, { issueIdentifier: issue, siblingCommit, siblingPull });
  return { result, calls, refs };
}
const merged = { merged: true, merge_commit_sha: MERGE, state: 'closed', title: 'fix alerts (BRO-9820)', body: '' };
const onMain = { status: 'behind', merge_base_commit: { commit: { message: 'merge' } } };

test('a merged tech-scorecard PR naming the issue, merge commit on main, passes', () => {
  const { result, refs, calls } = run(merged, onMain);
  assert.deepEqual(refs.siblingPrs, [{ repo: REPO, n: 106 }]);
  assert.equal(result.verified, true, result.reason);
  assert.ok(calls.some((u) => u.includes(`/repos/${REPO}/pulls/106`)));
});

test('an open PR is refused (verified false)', () => {
  const { result } = run({ merged: false, state: 'open', title: 'BRO-9820', body: '' }, onMain);
  assert.equal(result.verified, false);
});

test('an unlisted repo is never looked up and cannot verify', () => {
  const { result, refs, calls } = run(merged, onMain, { url: 'https://github.com/someone/else/pull/5' });
  assert.deepEqual(refs.siblingPrs, []);
  assert.notEqual(result.verified, true);
  assert.equal(calls.length, 0);
});

test('an API error on the PR or the compare is unknown, never verified', () => {
  assert.notEqual(run(null, onMain).result.verified, true);
  assert.notEqual(run(merged, null).result.verified, true);
});

test('a merge commit not on main (ahead/diverged) is unknown, not verified', () => {
  assert.notEqual(run(merged, { status: 'ahead' }).result.verified, true);
});

test('a merged PR that names the issue nowhere is not accepted', () => {
  const { result } = run({ ...merged, title: 'unrelated', body: 'BRO-98200' }, onMain);
  assert.notEqual(result.verified, true);
});

test('the issue named only in the merge commit message (PR text silent) passes', () => {
  const { result } = run({ ...merged, title: 'Clear alerts', body: '' }, { status: 'behind', merge_base_commit: { commit: { message: 'Clear alerts (BRO-9820) (#106)' } } });
  assert.equal(result.verified, true, result.reason);
});
