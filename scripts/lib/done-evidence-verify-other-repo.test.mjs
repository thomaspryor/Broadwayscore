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

test('makeVerifyEvidence wires siblingPull end to end (mixed-case URL, deduped, API error fails closed)', () => {
  const urls = [];
  const http = (u) => {
    urls.push(u);
    if (/\/pulls\/106$/.test(u)) return merged;
    if (/\/compare\//.test(u)) return onMain;
    return null;
  };
  const verify = V.makeVerifyEvidence({ issueIdentifier: 'BRO-9820', httpGetJson: http });
  const ok = verify({ body: `https://github.com/Thomaspryor/Tech-Scorecard/pull/106 and ${PR_URL}` });
  assert.equal(ok.verified, true, ok.reason);
  assert.equal(urls.filter((u) => /\/pulls\/106$/.test(u)).length, 1, 'one PR lookup despite two citations');
  const bad = V.makeVerifyEvidence({ issueIdentifier: 'BRO-9820', httpGetJson: () => null })({ body: PR_URL });
  assert.notEqual(bad.verified, true);
});

test('pull(n) on the origin repo and pullIn(sibling, n) never share a cache entry', () => {
  const answers = { 'thomaspryor/broadwayscore': { merged: false, state: 'open' }, [REPO]: merged };
  const remote = V.makeRemoteLookup({
    originRepo: 'thomaspryor/broadwayscore',
    httpGetJson: (u) => answers[u.match(/repos\/([^/]+\/[^/]+)\//)[1]],
  });
  assert.equal(remote.pull(5).merged, false);
  assert.equal(remote.pullIn(REPO, 5).merged, true);
});

test('without an issue id a sibling PR is never accepted', () => {
  const { result } = run(merged, onMain, { issue: null });
  assert.notEqual(result.verified, true);
});
