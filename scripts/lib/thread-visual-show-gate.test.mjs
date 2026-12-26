// BRO-9346: no image or Artifact reaches the owner from a thread without a live-site side-by-side at phone width
// and an independent review after it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { verdict, shownVisuals } from './thread-visual-show-gate.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const T0 = Date.parse('2026-12-14T20:00:00Z');
const at = (min) => new Date(T0 + min * 60000).toISOString();
const call = (min, name, input) => ({ type: 'assistant', timestamp: at(min), message: { content: [{ type: 'tool_use', name, input }] } });
const post = { text: 'Here is the new email.', attached_outputs: [{ kind: 'file', ref: '/mnt/project-files/x/email-phone.png' }] };
const mtime = () => T0; // the image was made at minute 0
const IMG = '/mnt/project-files/x/email-phone.png';
const compare = (min, extra = {}) => ({ kind: 'compare', at: at(min), session: 's', width: 390, phone: true, new: IMG, out: '/mnt/project-files/x/compare.png', ...extra });
const review = (min) => call(min, 'Skill', { skill: 'second-opinion' });

test('what counts as showing visual work', () => {
  assert.deepEqual(shownVisuals({ text: 'no pictures' }), { files: [], frame: false });
  assert.deepEqual(shownVisuals({ attached_outputs: [{ kind: 'file', ref: '/mnt/project-files/a/plan.md' }] }).files, []);
  assert.equal(shownVisuals({ attached_outputs: [{ kind: 'frame', ref: 'https://claude.ai/x' }] }).frame, true);
  assert.deepEqual(shownVisuals({ text: 'see [shot](/mnt/project-files/a/b.png)' }).files, ['/mnt/project-files/a/b.png']);
  assert.deepEqual(shownVisuals({ text: 'the log went to /mnt/project-files/a/log.png' }).files, [], 'a bare path in prose is not showing an image');
});

test('text-only messages always pass', () => {
  assert.equal(verdict({ toolInput: { text: 'done' }, records: [], ledger: [], mtime }), null);
});

test('the welcome-email case: screenshots with no comparison are refused', () => {
  assert.match(verdict({ toolInput: post, records: [], ledger: [], mtime }), /never put side by side with the live site/);
});

test('a comparison made before the image last changed, or only at desktop width, does not count', () => {
  assert.match(verdict({ toolInput: post, records: [review(5)], ledger: [compare(-1)], mtime }), /side by side/);
  assert.match(verdict({ toolInput: post, records: [review(5)], ledger: [compare(2, { width: 1280, phone: false })], mtime }), /side by side/);
});

test('a fresh phone comparison still needs an independent review after it', () => {
  assert.match(verdict({ toolInput: post, records: [review(1)], ledger: [compare(2)], mtime }), /no independent review/);
  assert.equal(verdict({ toolInput: post, records: [review(3)], ledger: [compare(2)], mtime }), null);
  assert.equal(verdict({ toolInput: post, records: [call(3, 'Agent', { subagent_type: 'review-panelist' })], ledger: [compare(2)], mtime }), null);
  assert.match(verdict({ toolInput: post, records: [call(3, 'Agent', { subagent_type: 'general-purpose' })], ledger: [compare(2)], mtime }), /no independent review/);
});

test('evidence must be about the attached image, and the review must follow the last of it and not have failed', () => {
  assert.match(verdict({ toolInput: post, records: [review(5)], ledger: [compare(2, { new: '/mnt/project-files/y/other.png', out: '/mnt/project-files/y/c.png' })], mtime }), /side by side/);
  assert.equal(verdict({ toolInput: { text: '[side by side](/mnt/project-files/x/compare.png)' }, records: [review(5)], ledger: [compare(2)], mtime }), null, 'the side-by-side itself is covered by its own record');
  const two = { text: 'two', attached_outputs: [{ kind: 'file', ref: IMG }, { kind: 'file', ref: '/mnt/project-files/x/b.png' }] };
  assert.match(verdict({ toolInput: two, records: [review(3)], ledger: [compare(2), compare(4, { new: '/mnt/project-files/x/b.png' })], mtime }), /no independent review/);
  const failedReview = [{ ...review(3), message: { content: [{ type: 'tool_use', id: 'r1', name: 'Skill', input: { skill: 'second-opinion' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'r1', is_error: true, content: 'Unknown skill' }] } }];
  assert.match(verdict({ toolInput: post, records: failedReview, ledger: [compare(2)], mtime }), /no independent review/);
});

test('a waiver replaces the comparison, never the review', () => {
  const w = { kind: 'waiver', at: at(2), session: 's', reason: 'a data chart, nothing like it on the site', for: [IMG] };
  assert.match(verdict({ toolInput: post, records: [], ledger: [w], mtime }), /no independent review/);
  assert.equal(verdict({ toolInput: post, records: [review(3)], ledger: [w], mtime }), null);
});

test('an Artifact needs a comparison after its last publish', () => {
  const art = { text: 'Design', attached_outputs: [{ kind: 'frame', ref: 'https://claude.ai/a' }] };
  const pub = call(4, 'mcp__claude-artifacts__publish_version', {});
  assert.match(verdict({ toolInput: art, records: [pub, review(5)], ledger: [compare(2)], mtime }), /side by side/);
  assert.equal(verdict({ toolInput: art, records: [pub, review(6)], ledger: [compare(5)], mtime }), null);
});


test('the CLI blocks in a thread and is silent elsewhere', () => {
  const d = mkdtempSync(join(tmpdir(), 'tvsg-'));
  try {
    const input = JSON.stringify({ session_id: 's', transcript_path: join(d, 'none.jsonl'), tool_name: 'mcp__hearthbot__post_message', tool_input: post });
    const env = { ...process.env, VISUAL_COMPARE_LEDGER: join(d, 'l.jsonl') };
    const run = (e) => spawnSync('node', [join(ROOT, 'scripts/lib/thread-visual-show-gate.mjs')], { input, encoding: 'utf8', env: { ...env, ...e } });
    const blocked = run({ CLAUDE_CODE_ENTRYPOINT: 'remote_projects' });
    assert.equal(blocked.status, 2);
    assert.match(blocked.stderr, /visual-compare\.mjs/);
    assert.equal(run({ CLAUDE_CODE_ENTRYPOINT: 'cli' }).status, 0);
    assert.equal(run({ CLAUDE_CODE_ENTRYPOINT: 'remote_projects', THREAD_VISUAL_SHOW_GATE_DISABLED: '1' }).status, 0);
    writeFileSync(join(d, 'l.jsonl'), '');
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('the side-by-side itself counts when the network mount stamps it a second after the ledger row', () => {
  const out = '/mnt/project-files/x/compare.png';
  const shown = { text: 'here', attached_outputs: [{ kind: 'file', ref: out }] };
  const lateMtime = () => T0 + 1200; // live case: row 22:22:38.5, file mtime 22:22:39.7
  assert.equal(verdict({ toolInput: shown, records: [review(2)], ledger: [compare(0)], mtime: lateMtime }), null);
  // An edit well after the comparison still needs a new one.
  assert.match(verdict({ toolInput: shown, records: [review(5)], ledger: [compare(0)], mtime: () => T0 + 60000 }), /side by side/);
});
