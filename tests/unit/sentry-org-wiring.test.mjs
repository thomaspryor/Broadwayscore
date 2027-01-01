// BRO-10311 class guard: a workflow that hands a script the Sentry token must
// hand it the org too, or the health check and the watcher can query different orgs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const dir = new URL('../../.github/workflows/', import.meta.url);
// Per step, not per file: one step's org must not cover another step's token.
const lacksOrg = (s) => s.split(/^ *- (?=name:|uses:|run:)/m)
  .some((step) => /^\s+SENTRY_AUTH_TOKEN:/m.test(step) && !/^\s+SENTRY_ORG:/m.test(step));

test('every step that gets SENTRY_AUTH_TOKEN also gets SENTRY_ORG', () => {
  assert.equal(lacksOrg('  - name: a\n    SENTRY_ORG: x\n  - name: b\n    SENTRY_AUTH_TOKEN: y\n'), true);
  const missing = fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f))
    .filter((f) => lacksOrg(fs.readFileSync(new URL(f, dir), 'utf8')));
  assert.deepEqual(missing, []);
});

test('a failed secret check cannot skip the later weekly health checks', () => {
  const s = fs.readFileSync(new URL('check-secrets-health.yml', dir), 'utf8');
  for (const name of ['Check Formspree form health', 'Check model health', 'Check API contracts']) {
    assert.match(s, new RegExp(`- name: ${name}\\n        if: \\$\\{\\{ !cancelled\\(\\) \\}\\}`), name);
  }
});

test('steps that read crash sessions prefer the sessions key; the triage job keeps the key it writes with', () => {
  const token = (f) => fs.readFileSync(new URL(f, dir), 'utf8').match(/^\s+SENTRY_AUTH_TOKEN: (.*)$/m)[1];
  for (const f of ['app-health-watch.yml', 'check-secrets-health.yml', 'press-night-preflight.yml']) {
    assert.equal(token(f), '${{ secrets.SENTRY_SESSIONS_TOKEN || secrets.SENTRY_AUTH_TOKEN }}', f);
  }
  assert.equal(token('sentry-triage.yml'), '${{ secrets.SENTRY_AUTH_TOKEN }}');
});
