// BRO-9647 / RULE21: exercise the actual filer through dispatch and Done acceptance.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const ap = require('./app-parity.js');
const { evaluateVerifiability } = require('./verify-gate.js');
const { isSafeCheckCommand } = require('./check-paths.js');
const { checkLinearDoneTransition } = require('./linear-done-gate.js');
const { checkResolution, resolutionForIssue, main } = require('./app-parity-resolution.js');
const { extractEvidenceRefs, evaluateEvidence } = require('./done-evidence-verify.js');

const group = (key = 'BRO-9401', sha = '1cf8cf2b01aa') => ({ key,
  commits: [{ sha, subject: 'Score panel: 16px above it (BRO-9401)' }],
  files: ['src/components/show-page/ShowHeroRedesign.tsx'],
});
const noise = 'APP-PARITY-RESOLUTION: noise: Compared the phone layouts; this spacing adjustment affects only the website header.';
const comment = (body, createdAt = '2026-12-19T12:00:00Z') => ({ body, createdAt });
const issue = (comments = [], g = group()) => ({
  identifier: 'BRO-9636', title: ap.cardTitle(g), description: ap.cardNotes(g),
  createdAt: '2026-12-19T00:00:00Z',
  comments: { nodes: comments, pageInfo: { hasNextPage: false } },
});
const clientFor = (nodes) => ({ TEAM_KEY: 'BRO', graphql: async () => ({
  issues: { nodes, pageInfo: { hasNextPage: false } },
}) });

test('every filer key shape emits a runnable card-specific check, never the filer unit test', () => {
  for (const key of ['BRO-9401', 'BRO-9211', 'd3411fb67e']) {
    const g = group(key);
    const v = evaluateVerifiability(ap.cardNotes(g), []);
    assert.equal(v.cmd, `node scripts/lib/app-parity-resolution.js --key=${g.commits[0].sha.slice(0, 10)}`);
    assert.equal(v.armed, true);
    assert.match(ap.cardNotes(g), /APP-PARITY-RESOLUTION: noise:/);
    assert.equal(ap.describesKey(ap.cardNotes(g), key), true, 'preserves the deduplication marker');
  }
});

test('safe form rejects invalid keys, injection and extra flags', () => {
  const cmd = 'node scripts/lib/app-parity-resolution.js --key=1cf8cf2b01';
  assert.equal(isSafeCheckCommand(cmd), true);
  assert.equal(isSafeCheckCommand('node scripts/lib/app-parity-resolution.js --key=d3411fb67e'), true);
  for (const suffix of [' --apply', '; echo ok', '/../../x', ' --key=BRO9211']) {
    assert.equal(isSafeCheckCommand(cmd + suffix), false, suffix);
  }
  for (const key of ['BRO-9401', 'BRO0', 'all', '../x', 'd3411fb67', 'D3411FB67E']) {
    assert.equal(isSafeCheckCommand(`node scripts/lib/app-parity-resolution.js --key=${key}`), false, key);
  }
});

test('an untouched card fails; only actual resolution comments count', () => {
  assert.equal(resolutionForIssue(issue()).ok, false);
  assert.equal(resolutionForIssue({ ...issue(), description: noise }).ok, false);
  for (const body of ['All done', `\`\`\`\n${noise}\n\`\`\``, `> ${noise}`,
    'APP-PARITY-RESOLUTION: noise: done',
    'APP-PARITY-RESOLUTION: noise: <describe what you compared and why no port is needed>',
    'APP-PARITY-RESOLUTION: noise: TODO compare the app and website phone layouts',
    'APP-PARITY-RESOLUTION: ported: I made all the changes in my worktree']) {
    assert.equal(resolutionForIssue(issue([comment(body)])).ok, false, body);
  }
  assert.equal(resolutionForIssue(issue([comment(noise)])).ok, true);
  assert.equal(resolutionForIssue(issue([
    comment('APP-PARITY-RESOLUTION: unresolved: App still differs', '2026-12-20T00:00:00Z'), comment(noise),
  ])).ok, false, 'latest directive wins even if comments arrive newest first');
});

const ported = 'APP-PARITY-RESOLUTION: ported: Compared app and website at phone width; the score panel spacing now matches.';
const appEvidence = `PR-EVIDENCE: merged deployed checked (https://github.com/thomaspryor/BroadwayScorecard-app/commit/${'b'.repeat(40)})`;

test('a port needs a comparison report and verified app evidence, not a website visual landing', () => {
  const i = issue([comment(ported), comment(appEvidence)]);
  assert.equal(resolutionForIssue(i).ok, false);
  for (const verified of [false, null]) assert.equal(resolutionForIssue(i, () => ({ verified })).ok, false);
  assert.equal(resolutionForIssue(i, ref => { assert.match(ref.body, /BroadwayScorecard-app/); return { verified: true }; }).ok, true);
  for (const comments of [[comment(ported)], [comment(appEvidence)],
    [comment(ported), comment(appEvidence.replace('BroadwayScorecard-app', 'Broadwayscore'))],
    [comment(ported), comment('Visual approval landed VQL')],
    [comment(ported), comment('```\n' + appEvidence + '\n```')],
    [comment(ported), comment(appEvidence.replace('merged deployed checked', 'merged'))],
    [comment(ported), comment(appEvidence), comment('APP-PARITY-RESOLUTION: unresolved: Still different', '2026-12-20')]]) {
    assert.equal(resolutionForIssue(issue(comments), () => ({ verified: true })).ok, false);
  }
});

test('the standalone probe verifies app evidence rather than requiring web-only landing markers', async () => {
  let calls = 0;
  const result = await checkResolution('1cf8cf2b01', clientFor([issue([comment(ported), comment(appEvidence)])]), ref => {
    calls++; assert.match(ref.body, /BroadwayScorecard-app/); return { verified: true };
  });
  assert.equal(result.ok, true);
  assert.equal(calls, 1);
});

test('a valid website commit cannot vouch for an unlanded or unrelated app commit', () => {
  const mixed = `${appEvidence} https://github.com/thomaspryor/Broadwayscore/commit/${'c'.repeat(40)}`;
  let appChecks = 0;
  const verify = (onMain, message) => ref => evaluateEvidence(
    extractEvidenceRefs(ref.body, { originRepo: 'thomaspryor/Broadwayscore' }), {
      isCommitOnMain: () => true, mentionsIssue: () => true, issueIdentifier: 'BRO-9636',
      siblingCommit: () => { appChecks++; return { onMain, message }; },
    });
  const i = issue([comment(ported), comment(mixed)]);
  assert.equal(resolutionForIssue(i, verify(false, 'BRO-9636')).ok, false);
  assert.equal(resolutionForIssue(i, verify(true, 'BRO-9999')).ok, false);
  assert.equal(resolutionForIssue(i, verify(true, 'Fix BRO-9636 app spacing')).ok, true);
  assert.equal(appChecks, 3, 'every verdict must actually check the app commit');
});

test('Done checks this card and its pending close comment in process', () => {
  const i = issue();
  const args = { targetStateType: 'completed', title: i.title, description: i.description,
    verifyCmdEvidence: () => { throw new Error('must resolve in process, not in the web or app clone'); } };
  let result = checkLinearDoneTransition(args);
  assert.equal(result.allowed, false);
  assert.equal(result.verdict, 'app-parity-resolution-missing');
  assert.doesNotMatch(result.reason, /fresh origin\/main/);
  result = checkLinearDoneTransition({ ...args, commentText: noise });
  assert.equal(result.allowed, true);
  assert.equal(result.cmdExecution.verdict, 'app-parity-resolution-passed');
  assert.equal(checkLinearDoneTransition({ ...args, commentText: noise, title: 'Other task' }).allowed, false);
  assert.equal(checkLinearDoneTransition({ ...args, commentText: noise,
    description: args.description.replace('APP-PARITY-FILING: 1cf8cf2b01', 'APP-PARITY-FILING: d3411fb67e') }).allowed, false);
});

test('read-only CLI binds each recurrence to its original filing and reads every comment page', async () => {
  let calls = 0;
  const original = issue();
  original.comments.pageInfo = { hasNextPage: true, endCursor: 'next' };
  const newer = { ...issue([], group('BRO-9401', 'd3411fb67e99')), identifier: 'BRO-9637' };
  const client = { TEAM_KEY: 'BRO', graphql: async (query, vars) => {
    assert.doesNotMatch(query, /mutation/);
    calls++;
    if (calls === 1) {
      assert.match(query, /includeArchived: true/);
      assert.equal(vars.marker, 'APP-PARITY-FILING: 1cf8cf2b01');
      return { issues: { nodes: [original, newer], pageInfo: { hasNextPage: false } } };
    }
    assert.equal(vars.id, 'BRO-9636');
    assert.equal(vars.after, 'next');
    return { issue: { comments: { nodes: [comment(noise)], pageInfo: { hasNextPage: false } } } };
  } };
  const r = await checkResolution('1cf8cf2b01', client);
  assert.equal(r.ok, true);
  assert.equal(r.id, 'BRO-9636');
  assert.equal(calls, 2);
  assert.notEqual(evaluateVerifiability(original.description).cmd, evaluateVerifiability(newer.description).cmd);
  const resolved = issue([comment(noise)]);
  assert.equal((await checkResolution('1cf8cf2b01', clientFor([resolved, newer]))).ok, true);
  assert.equal((await checkResolution('d3411fb67e', clientFor([resolved, newer]))).ok, false);
  assert.equal((await checkResolution('1cf8cf2b01', clientFor([resolved, resolved]))).ok, false);
  const longer = { ...resolved, description: resolved.description.replace('APP-PARITY-FILING: 1cf8cf2b01', 'APP-PARITY-FILING: 1cf8cf2b01f') };
  assert.equal((await checkResolution('1cf8cf2b01', clientFor([longer]))).ok, false);
  const appended = { ...resolved, description: resolved.description + ap.appendNotes(group('BRO-9401', 'ffffffffffff')) };
  assert.equal((await checkResolution('1cf8cf2b01', clientFor([appended]))).ok, true, 'appending work preserves the filing identity');
});

test('verified app evidence cannot skip the parity comparison report in the Done gate', () => {
  const i = issue();
  const args = { targetStateType: 'completed', title: i.title, description: i.description,
    verifyEvidence: () => ({ verified: true }), verifyCmdEvidence: () => { throw new Error('must resolve in process'); } };
  assert.equal(checkLinearDoneTransition({ ...args, commentText: appEvidence }).allowed, false);
  assert.equal(checkLinearDoneTransition({ ...args, commentText: ported + '\n' + appEvidence }).allowed, true);
});

test('CLI fails closed on missing cards, API failure, incomplete reads and invalid arguments', async () => {
  assert.equal(await main(['--help']), 0);
  assert.equal(await main(['--key=1cf8cf2b01'], clientFor([issue()])), 1);
  assert.equal(await main(['--key=1cf8cf2b01'], clientFor([issue([comment(noise)])])), 0);
  assert.equal(await main(['--key=1cf8cf2b01'], clientFor([])), 1);
  const broken = { graphql: async () => { throw new Error('offline'); } };
  assert.equal(await main(['--key=1cf8cf2b01'], broken), 2);
  assert.equal(await main(['--key=../x'], broken), 2);
  assert.equal(await main(['--key=1cf8cf2b01', '--apply'], broken), 2);
  for (const pageInfo of [undefined, { hasNextPage: true }]) {
    await assert.rejects(checkResolution('1cf8cf2b01', { graphql: async () => ({ issues: { nodes: [issue()], pageInfo } }) }), /Incomplete/);
    const i = issue([comment(noise)]);
    i.comments.pageInfo = pageInfo;
    await assert.rejects(checkResolution('1cf8cf2b01', clientFor([i])), /Incomplete/);
  }
});
