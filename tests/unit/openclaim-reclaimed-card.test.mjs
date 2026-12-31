import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { resolveOpenClaims } = createRequire(import.meta.url)('../../scripts/lib/child-session-wait-guard.js');
const self = 'https://claude.ai/code/session_old';
const other = 'https://claude.ai/code/session_new';
const claim = (ref, time) => ({ body: `Claimed by ${ref} at ${time}`, createdAt: time });
const old = '2026-12-30T01:00:00Z', newer = '2026-12-30T02:00:00Z';
const input = { firstPrompt: 'no human is watching', openClaim: true, keepOpen: false, tools: ['BRO-10289', 'BRO-10270'].map((id, idx) => ({ idx, name: 'Bash', ok: true, input: { command: `node scripts/linear-session.js claim --issue=${id}` } })) };
const run = (comments, ref = self) => resolveOpenClaims(input, { selfRef: ref, readComments: async () => comments });

test('newer claims by another session release both historical cards', async () => {
  const result = await run(new Map(input.tools.map((t) => [t.input.command.match(/BRO-\d+/)[0], [claim(other, newer), claim(self, old)]])));
  assert.equal(result.block, false);
});
test('own, older, unidentifiable, and unavailable claims still block', async () => {
  for (const comments of [[claim(self, newer)], [claim(other, old), claim(self, newer)], [claim(other, newer)], []]) {
    const result = await run(new Map([['BRO-10289', comments], ['BRO-10270', comments]]));
    assert.equal(result.block, true);
  }
  assert.equal((await run(new Map([['BRO-10289', [claim(self, old), claim(other, newer)]]]), 'a session on host')).block, true);
  assert.equal((await resolveOpenClaims(input, { selfRef: self, readComments: async () => { throw Error('offline'); } })).block, true);
});
