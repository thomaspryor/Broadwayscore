// The fantasy job created its draft, then failed: it mailed the "draft ready" note FROM the owner's own address, which is
// gmail.com and which Resend refuses (403). A sender is always one of our own verified addresses, never the recipient's.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const BAD = '(from|FROM[A-Z_]*) *[:=] *[^,;]*(OWNER_EMAIL|ownerEmail|@gmail\\.com)';
const badSenders = (text) => text.split('\n').filter((l) => new RegExp(BAD).test(l));

test('no email is sent from the owner address or a gmail.com address', () => {
  let out = '';
  try {
    out = execFileSync('git', ['grep', '-nE', BAD, '--', 'scripts', 'src', 'supabase', ':!*.test.*'], { cwd: root, encoding: 'utf8' });
  } catch (e) { if (e.status !== 1) throw e; } // 1 = no match
  assert.deepEqual(out.split('\n').filter(Boolean), []);
});

test('the check sees the sender that failed, and accepts ours', () => {
  assert.equal(badSenders('        from: `Broadway Scorecard <${OWNER_EMAIL}>`,').length, 1);
  assert.equal(badSenders("const FROM_EMAIL = 'League <fantasy@broadwayscorecard.com>';\n from: FROM_EMAIL,\n to: [OWNER_EMAIL],").length, 0);
});
