// BRO-10311 class guard: a workflow that hands a script the Sentry token must
// hand it the org too, or the health check and the watcher can query different orgs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const dir = new URL('../../.github/workflows/', import.meta.url);
const count = (s, re) => (s.match(re) || []).length;

test('every workflow that passes SENTRY_AUTH_TOKEN also passes SENTRY_ORG', () => {
  const missing = fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).filter((f) => {
    const s = fs.readFileSync(new URL(f, dir), 'utf8');
    return count(s, /^\s+SENTRY_AUTH_TOKEN:/gm) > count(s, /^\s+SENTRY_ORG:/gm);
  });
  assert.deepEqual(missing, []);
});

test('a failed secret check cannot skip the later weekly health checks', () => {
  const s = fs.readFileSync(new URL('check-secrets-health.yml', dir), 'utf8');
  for (const name of ['Check Formspree form health', 'Check model health', 'Check API contracts']) {
    assert.match(s, new RegExp(`- name: ${name}\\n        if: \\$\\{\\{ !cancelled\\(\\) \\}\\}`), name);
  }
});
