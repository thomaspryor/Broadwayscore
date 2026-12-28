import test from 'node:test';
import assert from 'node:assert/strict';
import retry from './provider-fetch-retry.js';

const cases = [
  [{ status: 401, message: 'fetch failed', name: 'AbortError' }, 'auth'],
  [{ status: '403', statusCode: 503, message: 'HTTP 500' }, 'auth'],
  [{ status: '', statusCode: '401', message: 'ECONNRESET' }, 'auth'],
  [{ status: 0, statusCode: [], response: { status: '403' } }, 'auth'],
  [{ response: { status: 429 }, message: 'HTTP 401 timeout' }, 'HTTP'],
  [{ status: 302, message: 'authentication failed' }, 'permanent'],
  [{ status: 400, message: 'HTTP 500 aborted' }, 'permanent'],
  [{ status: 408, name: 'AbortError' }, 'HTTP'],
  [{ status: 500, message: 'HTTP 401' }, 'HTTP'],
  [{ status: 502, message: 'unauthorized' }, 'HTTP'],
  [{ status: 200, message: 'HTTP 503' }, 'HTTP'],
  [{ status: 200, statusCode: 401, message: 'timed out' }, 'auth'],
  [{ status: 204, statusCode: '200', response: { status: '403' }, message: 'HTTP 500' }, 'auth'],
  [{ status: 200, message: 'unauthorized fetch failed' }, 'auth'],
  [{ status: 200, message: 'authentication failed timed out' }, 'auth'],
  [{ status: 200, message: 'invalid API token ECONNRESET' }, 'auth'],
  [{ message: 'HTTP 401 HTTP 502' }, 'auth'],
  [{ message: 'HTTP 404 HTTP 500' }, 'permanent'],
  [{ message: 'HTTP 429' }, 'HTTP'],
  [{ status: 600, message: 'HTTP 600' }, 'permanent'],
  [{ status: ' 429', message: 'HTTP 5030' }, 'permanent'],
  [{ statusCode: 408.5 }, 'permanent'],
  [{ status: ['429'] }, 'permanent'],
  [{ message: 'credentials missing, aborted', name: 'AbortError' }, 'auth'],
  [{ name: 'TimeoutError', message: 'fetch failed' }, 'timeout'],
  [{ name: 'AbortError' }, 'timeout'],
  [{ message: 'request timed out' }, 'timeout'],
  [{ message: 'request aborted' }, 'timeout'],
  [{ message: 'fetch failed' }, 'network'],
  [{ code: 'ETIMEDOUT' }, 'network'],
  [{ cause: { code: 'ECONNRESET' } }, 'network'],
  [{ message: 'EAI_AGAIN' }, 'network'],
  [{ message: 'HTTP 503: invalid credentials' }, 'HTTP'],
  [{ message: 'HTTP 401 credentials missing ETIMEDOUT' }, 'auth'],
  [null, 'permanent'], [undefined, 'permanent'], [{}, 'permanent'],
];

test('provider reads use status precedence and mutually exclusive causes', () => {
  for (const [err, kind] of cases) {
    assert.equal(retry.isAuthFetchError(err), kind === 'auth');
    assert.equal(retry.isTransientFetchError(err), ['network', 'timeout', 'HTTP'].includes(kind));
    assert.equal(retry.isTransientHttpError(err), kind === 'HTTP');
    assert.equal(retry.isAbortError(err), kind === 'timeout');
    assert.equal(retry.isTransientNetworkError(err), kind === 'network');
  }
});

test('at most one retry with a fixed cause and delay, with no provider or caller text in logs', async (t) => {
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => { warnings.push(args.join(' ')); });
  for (const [input, kind] of cases) {
    const delays = [];
    const first = input == null ? input : { ...input, message: (input.message || '') + ' private-canary' };
    const last = new Error('HTTP 503 private-canary');
    const transient = ['network', 'timeout', 'HTTP'].includes(kind);
    let calls = 0;
    warnings.length = 0;
    await assert.rejects(retry.fetchWithOneRetry(async () => { throw ++calls === 1 ? first : last; },
      'private-canary', { logPrefix: '[monday-email]', sleep: async (ms) => { delays.push(ms); } }),
    (err) => err === (transient ? last : first));
    assert.equal(calls, transient ? 2 : 1);
    assert.deepEqual(delays, transient ? [kind === 'timeout' ? 2000 : 15000] : []);
    assert.equal(warnings.length, delays.length);
    if (transient) assert.ok(warnings[0].startsWith('[monday-email] fetch:'));
    assert.doesNotMatch(warnings.join(' '), /private-canary/);
  }
});

test('unknown prefixes still allow a safe retry without disclosing caller input', async (t) => {
  const warnings = [];
  t.mock.method(console, 'warn', (s) => warnings.push(s));
  let calls = 0;
  const val = await retry.fetchWithOneRetry(async () => {
    if (!calls++) throw new Error('HTTP 429 private-canary');
    return 'ok';
  }, 'impact', { logPrefix: 'private-canary', sleep: async () => {} });
  assert.equal(val, 'ok');
  assert.deepEqual(warnings, ['[affiliate] impact: transient error (HTTP 429), retrying once in 15s']);
});
