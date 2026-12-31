import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const { buildFrictionNotes, buildMissingShowNotes } = require('./friction-card-notes.js');
const { buildCardNotes } = require('./owner-alert-router.js');
const { evaluateVerifiability, isSafeCheckCommand } = require('./verify-gate.js');
const { ownerJudgmentLimboCards } = require('./owner-judgment-limbo-guard.js');

function assertArmed(description, title = 'Email gate conversion critically low') {
  const gate = evaluateVerifiability(description, []);
  assert.ok(gate.cmd && isSafeCheckCommand(gate.cmd), JSON.stringify(gate));
  assert.equal(gate.ownerJudgment, false);
  assert.deepEqual(ownerJudgmentLimboCards([{
    identifier: 'BRO-fixture', title, description, priority: 3,
    state: { type: 'backlog', name: 'Backlog' }, comments: { nodes: [] },
  }]), []);
  return gate.cmd;
}

const finding = {
  problem: 'Visitors dismiss the gate before seeing its value.',
  suggested_approach: 'Measure the funnel after a reviewed change.',
  acceptance_criteria: 'Conversion improves over the next seven days.',
  evidence: 'Fixture: 100 visitors, two signups.',
};

for (const [name, build, input] of [
  ['email gate', buildFrictionNotes, finding],
  ['rage click', buildFrictionNotes, { ...finding, type: 'rage_click', problem: 'The filter button does nothing.' }],
  ['missing show', buildMissingShowNotes, { search_term: 'Fixture show', canonical_title: 'Fixture Show', market: 'west-end', search_count: 3 }],
]) {
  test(`${name} filer provides a safe per-filing resolution check`, () => {
    const notes = build(input, 'deadbeef');
    const cmd = assertArmed(notes);
    assert.match(cmd, /^node scripts\/lib\/friction-card-resolution\.js --key=[a-f0-9]{32}$/);
    assert.match(notes, /FRICTION-FINDING: [a-f0-9]{32}/);
    assert.match(notes, /fhash:deadbeef/);
    assert.notEqual(cmd, assertArmed(build(input, 'deadbeef')), 'recurrences need their own evidence');
    assert.ok(notes.length <= 2000);
  });
}

test('long model prose cannot truncate the check or its resolution instructions', () => {
  for (const notes of [
    buildFrictionNotes({ ...finding, problem: 'x'.repeat(6000) }, 'deadbeef'),
    buildMissingShowNotes({ search_term: 'x'.repeat(6000), canonical_title: 'Fixture', reasoning: 'y'.repeat(6000) }, 'deadbeef'),
  ]) {
    assertArmed(notes);
    assert.match(notes, /FRICTION-RESOLUTION:/);
    assert.ok(notes.length <= 2000);
  }
});

test('alert router already arms human-territory cards across its three filing branches', () => {
  for (const [conditionKey, verify, expected] of [
    ['health-check:Email delivery', null, /check-health-row-absent/],
    ['email-gate:conversion', null, /check-alert-condition-absent/],
    ['test-yml:red:unit:abc', { line: 'VERIFY: owner-judgment' }, /check-alert-condition-absent/],
    ['test-yml:red:unit:abc', { line: 'VERIFY: node scripts/validate-data.js' }, /validate-data/],
  ]) {
    assert.match(assertArmed(buildCardNotes({ description: 'Investigate the measured failure.', conditionKey, verify })), expected);
  }
});

const { checkResolution, main, resolutionForIssue } = require('./friction-card-resolution.js');
const key = 'a'.repeat(32);
const comment = (body, createdAt = '2026-12-30T12:00:00Z') => ({ body, createdAt });
const evidence = 'FRICTION-RESOLUTION: fixed: Captures went 2 -> 12 from 100 views (>= 8%) after the reviewed gate change.';
function card(comments = []) {
  return {
    identifier: 'BRO-fixture',
    description: `FRICTION-FINDING: ${key}\nTags: friction, fhash:deadbeef`,
    comments: { nodes: comments, pageInfo: { hasNextPage: false } },
  };
}
function clientFor(nodes, hasNextPage = false) {
  return { TEAM_KEY: 'BRO', graphql: async (query, variables) => {
    assert.match(query, /^query/);
    assert.equal(variables.marker, `FRICTION-FINDING: ${key}`);
    return { issues: { nodes, pageInfo: { hasNextPage } } };
  } };
}

test('resolution stays red until this filing has substantive closing evidence', async () => {
  assert.equal(await main([`--key=${key}`], clientFor([card()])), 1);
  assert.equal(await main([`--key=${key}`], clientFor([card([comment(evidence)])])), 0);
  assert.equal((await checkResolution(key, clientFor([card([comment(evidence.replace('fixed:', 'false-alarm:'))])]))).ok, true);
  for (const body of [
    '', 'FRICTION-RESOLUTION: fixed: done',
    'FRICTION-RESOLUTION: fixed: <include thirty characters of evidence here>',
    'FRICTION-RESOLUTION: false-alarm: TODO collect thirty characters of evidence',
    `\`\`\`\n${evidence}\n\`\`\``,
  ]) {
    assert.equal(resolutionForIssue(card([comment(body)])).ok, false, body);
  }
  const instructed = card();
  instructed.description += `\n${evidence}`;
  assert.equal(resolutionForIssue(instructed).ok, false, 'description is not evidence');
  assert.equal(resolutionForIssue(card([
    comment('FRICTION-RESOLUTION: retracted', '2026-12-31T12:00:00Z'), comment(evidence),
  ])).ok, false, 'newer retraction wins even if comments arrive out of order');
});

test('missing, duplicate, partial and unrelated finding reads cannot turn green', async () => {
  for (const nodes of [[], [card(), card()], [{ ...card([comment(evidence)]), description: `other ${key}` }]]) {
    assert.equal((await checkResolution(key, clientFor(nodes))).ok, false);
  }
  assert.equal((await checkResolution(key, clientFor([card([comment(evidence)])], true))).ok, false);
  assert.equal(await main([`--key=${key}`], { graphql: async () => ({}) }), 3);
  const partial = card([comment(evidence)]);
  delete partial.comments.pageInfo;
  await assert.rejects(checkResolution(key, clientFor([partial])), /Incomplete comment/);
});

test('all comment pages are read and newer evidence can retract an earlier resolution', async () => {
  let calls = 0;
  const item = card([comment(evidence)]);
  item.comments.pageInfo = { hasNextPage: true, endCursor: 'next' };
  const client = { TEAM_KEY: 'BRO', graphql: async (query, variables) => {
    assert.match(query, /^query/);
    if (++calls === 1) return { issues: { nodes: [item], pageInfo: { hasNextPage: false } } };
    assert.deepEqual(variables, { id: 'BRO-fixture', after: 'next' });
    return { issue: { comments: {
      nodes: [comment('FRICTION-RESOLUTION: retracted', '2026-12-31T12:00:00Z')],
      pageInfo: { hasNextPage: false },
    } } };
  } };
  assert.equal((await checkResolution(key, client)).ok, false);
  assert.equal(calls, 2);
  await assert.rejects(checkResolution(key, { graphql: async () => ({ issues: { nodes: [item], pageInfo: { hasNextPage: false } } }) }), /Incomplete comment/);
  item.comments.pageInfo.endCursor = '';
  await assert.rejects(checkResolution(key, clientFor([item])), /Incomplete comment/);
});

test('the safe command grammar and CLI refuse extra flags and malformed keys', async () => {
  for (const suffix of [' --write', '; echo oops', ' --key=other', '/../../escape']) {
    assert.equal(isSafeCheckCommand(`node scripts/lib/friction-card-resolution.js --key=${key}${suffix}`), false);
  }
  const noRead = { graphql: () => { assert.fail('invalid arguments must not read Linear'); } };
  assert.equal(await main(['--key=bad'], noRead), 2);
  assert.equal(await main([`--key=${key}`, '--write'], noRead), 2);
  assert.equal(await main(['--help'], noRead), 0);
});


test('the existing PostHog writer uses both tested builders without truncating their output', () => {
  const source = readFileSync(new URL('../posthog-friction-analyzer.js', import.meta.url), 'utf8');
  assert.match(source, /require\('\.\/lib\/friction-card-notes'\)/);
  assert.match(source, /const notes = buildFrictionNotes\(issue, hash\)/);
  assert.match(source, /const notes = buildMissingShowNotes\(show, hash\)/);
  assert.equal((source.match(/description: notes,/g) || []).length, 2);
});
