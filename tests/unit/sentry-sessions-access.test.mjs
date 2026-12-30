import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { checkSentryAccess } = require('../../scripts/lib/sentry-health.js');

// RULE21 BRO-10311: project access does not establish sessions access.
// Exercise the production probe with fixture responses, never live credentials.
const project = { status: 200, body: JSON.stringify({ id: '12345' }) };
const sessions = { status: 200, body: JSON.stringify({ groups: [] }) };

async function probe(responses, options = {}) {
  const calls = [];
  const result = await checkSentryAccess({
    token: 'fixture-token',
    ...options,
    httpsGet: async (url, headers) => {
      calls.push({ url: new URL(url), headers });
      assert.ok(responses.length, 'unexpected extra request');
      return responses.shift();
    },
  });
  return { result, calls };
}

test('project-readable token with sessions HTTP 403 fails visibly', async () => {
  const { result, calls } = await probe([project, { status: 403, body: 'denied' }]);
  assert.equal(result.name, 'Sentry');
  assert.equal(result.status, 'fail');
  assert.match(result.message, /sessions.*403/i);
  assert.match(result.message, /org:read/);
  assert.equal(calls.length, 2);
});

test('healthy token probes the project and session status counts, including empty results', async () => {
  for (const groups of [[], [{ by: { 'session.status': 'crashed' }, totals: { 'sum(session)': 2 } }]]) {
    const { result, calls } = await probe([project, { status: 200, body: JSON.stringify({ groups }) }]);
    assert.equal(result.status, 'pass');
    assert.match(result.message, /sessions/i);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url.pathname, '/api/0/projects/broadway-scorecard/broadway-scorecard/');
    assert.equal(calls[1].url.pathname, '/api/0/organizations/broadway-scorecard/sessions/');
    assert.equal(calls[1].url.searchParams.get('project'), '12345');
    assert.equal(calls[1].url.searchParams.get('field'), 'sum(session)');
    assert.equal(calls[1].url.searchParams.get('groupBy'), 'session.status');
    assert.equal(calls[1].url.searchParams.get('statsPeriod'), '1d');
    assert.equal(calls[1].url.searchParams.get('interval'), '1h');
    for (const call of calls) assert.equal(call.headers.Authorization, 'Bearer fixture-token');
  }
});

test('uses the configured organization for both permission checks', async () => {
  const { result, calls } = await probe([project, sessions], { org: 'test-org' });
  assert.equal(result.status, 'pass');
  assert.equal(calls[0].url.pathname, '/api/0/projects/test-org/broadway-scorecard/');
  assert.equal(calls[1].url.pathname, '/api/0/organizations/test-org/sessions/');
});

test('missing token skips without making requests', async () => {
  const { result, calls } = await probe([], { token: '' });
  assert.equal(result.status, 'skip');
  assert.equal(calls.length, 0);
});

test('project auth failures fail without probing sessions', async () => {
  for (const status of [401, 403]) {
    const { result, calls } = await probe([{ status, body: 'denied' }]);
    assert.equal(result.status, 'fail', `project HTTP ${status}`);
    assert.equal(calls.length, 1);
  }
});

test('sessions HTTP 401 fails even when the project was readable', async () => {
  const { result } = await probe([project, { status: 401 }]);
  assert.equal(result.status, 'fail');
  assert.match(result.message, /sessions.*401/i);
});

test('temporary HTTP errors cannot pass or be mistaken for missing permission', async () => {
  for (const status of [0, 429, 500]) {
    for (const responses of [[{ status }], [project, { status }]]) {
      const { result } = await probe(responses);
      assert.equal(result.status, 'warn');
      assert.match(result.message, new RegExp(String(status)));
      assert.doesNotMatch(result.message, /org:read/);
    }
  }
});

test('malformed project or sessions success bodies never produce a healthy result', async () => {
  for (const body of ['not json', '{}', 'null']) {
    const { result, calls } = await probe([{ status: 200, body }]);
    assert.equal(result.status, 'warn');
    assert.equal(calls.length, 1);
    const checked = await probe([project, { status: 200, body }]);
    assert.equal(checked.result.status, 'warn');
    assert.match(checked.result.message, /sessions/i);
  }
});

test('permission diagnostics do not expose response bodies or credentials', async () => {
  const { result } = await probe([project, { status: 403, body: 'fixture-token private response' }]);
  assert.equal(result.status, 'fail');
  assert.doesNotMatch(result.message, /fixture-token|private response/);
});
