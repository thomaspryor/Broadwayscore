// BRO-9699: the owner's wording for an unsent weekly draft (subject, preview
// line, opening paragraph) is set by one newsletter-draft-refresh.yml
// dispatch and must survive every later refresh of the same issue.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const require_ = createRequire(import.meta.url);
const W = require_('../lib/newsletter-owner-wording.js');
const { carrySentFields } = require_('../lib/newsletter-sent-edits.js');
const { mergeNewsletterState } = require_('../lib/merge-newsletter-state.js');
const read = (p) => fs.readFileSync(path.join(repo, p), 'utf8');

const state = () => ({ issues: [
  { weekStart: '2026-12-14', edition: 'broadway', subject: 'Old subject', featuredShowIds: [] },
  { weekStart: '2026-12-14', edition: 'west-end', subject: 'WE subject', featuredShowIds: [] },
] });

test('setOwnerWording stores the words on the right issue, pending until applied', () => {
  const s = state();
  const r = W.setOwnerWording(s, { weekStart: '2026-12-14', edition: 'broadway', subject: '  A View from the Bridge leads  ', lede: 'Line one.\nLine two.' }, '2026-12-21T00:00:00Z');
  assert.deepEqual(r.changed, ['subject', 'lede']);
  assert.deepEqual(s.issues[0].ownerWording, { subject: 'A View from the Bridge leads', lede: 'Line one. Line two.', pending: ['subject', 'lede'], updatedAt: '2026-12-21T00:00:00Z' });
  assert.equal(s.issues[1].ownerWording, undefined, 'other edition untouched');
  assert.equal(W.markOwnerWordingApplied(s, '2026-12-14', 'broadway'), true);
  assert.equal(s.issues[0].ownerWording.pending, undefined);
  assert.equal(W.markOwnerWordingApplied(s, '2026-12-14', 'broadway'), false);
  assert.throws(() => W.markOwnerWordingApplied(s, '2026-12-14', 'both'), /edition/);
  assert.throws(() => W.markOwnerWordingApplied(s, '2026-12-07', 'broadway'), /no broadway issue/);
});

test('setOwnerWording refuses bad requests with a plain reason', () => {
  const s = state();
  assert.throws(() => W.setOwnerWording(s, { weekStart: '2026-12-14', edition: 'both', subject: 'x' }), /edition/);
  assert.throws(() => W.setOwnerWording(s, { weekStart: '2026-12-07', edition: 'broadway', subject: 'x' }), /no broadway issue/);
  assert.throws(() => W.setOwnerWording(s, { weekStart: '2026-12-14', edition: 'broadway' }), /nothing to change/);
  assert.throws(() => W.setOwnerWording(s, { weekStart: '2026-12-14', edition: 'broadway', subject: 'A \u2014 B' }), /long dash/);
  assert.throws(() => W.setOwnerWording(s, { weekStart: '2026-12-14', edition: 'broadway', subject: 'Scorecard Weekly: hi' }), /banned/);
  assert.throws(() => W.setOwnerWording(s, { weekStart: '2026-12-14', edition: 'broadway', subject: 'x'.repeat(151) }), /limit 150/);
  assert.throws(() => W.setOwnerWording(s, { weekStart: '2026-12-14', edition: 'broadway', preheader: 'I <3 it' }), /HTML/);
  assert.equal(s.issues[0].ownerWording, undefined, 'a refused request changes nothing');
});

test('(clear) removes one field and keeps the object so a merge cannot undo it', () => {
  const s = state();
  W.setOwnerWording(s, { weekStart: '2026-12-14', edition: 'broadway', subject: 'S', preheader: 'P' });
  W.setOwnerWording(s, { weekStart: '2026-12-14', edition: 'broadway', subject: '(clear)' });
  const ow = s.issues[0].ownerWording;
  assert.equal(ow.subject, undefined);
  assert.equal(ow.preheader, 'P');
  assert.deepEqual(ow.pending, ['preheader']);
});

test('resolveOwnerWording: stored words win; a pending subject beats a Resend hand edit', () => {
  const cur = { subject: null, preheader: null, lede: 'Writer lede.' };
  assert.deepEqual(W.resolveOwnerWording(undefined, cur, null).used, {});
  assert.equal(W.resolveOwnerWording(undefined, cur, null).next, undefined);
  const r = W.resolveOwnerWording({ subject: 'Mine', lede: 'My lede.', pending: ['subject'] }, cur, 'Typed in Resend');
  assert.equal(r.subject, 'Mine');
  assert.equal(r.lede, 'My lede.');
  assert.deepEqual(r.used, { subject: true, lede: true, preheader: true });
  assert.deepEqual(r.next.pending, ['subject'], 'generate never clears pending; --applied does');
});

test('resolveOwnerWording: once applied, a subject Tom types in Resend wins and drops ours', () => {
  const r = W.resolveOwnerWording({ subject: 'Mine', updatedAt: '2026-12-21T01:00:00Z' }, { subject: null, preheader: null, lede: 'L' }, 'Tom typed this', '2026-12-21T05:00:00Z');
  assert.equal(r.next.updatedAt, '2026-12-21T05:00:00Z', 'newer stamp so a stale copy with our subject loses a merge');
  assert.equal(r.subject, 'Tom typed this');
  assert.equal(r.used.subject, true, 'his subject is used even when the AI writer is off');
  assert.equal(r.next.subject, undefined);
  // Same subject in Resend as ours (the normal case): ours stays.
  const same = W.resolveOwnerWording({ subject: 'Mine' }, { subject: null, preheader: null, lede: 'L' }, null);
  assert.equal(same.subject, 'Mine');
});

test('a new opening without its own preview line previews its first two sentences', () => {
  const r = W.resolveOwnerWording({ lede: 'One *big* week. Two openings. Three closings.' }, { subject: null, preheader: null, lede: 'Old.' }, null);
  assert.equal(r.preheader, 'One big week. Two openings.');
  assert.equal(r.used.preheader, true);
  assert.equal(r.derivedPreheader, true, 'generate.mjs drops a derived preview when LEDE_OVERRIDE wins');
  const own = W.resolveOwnerWording({ lede: 'A. B. C.', preheader: 'Mine' }, { subject: null, preheader: null, lede: 'Old.' }, null);
  assert.equal(own.preheader, 'Mine');
});

test('a racing older copy of the wording never beats a newer edit or clear', () => {
  const older = { subject: 'Old words', updatedAt: '2026-12-21T01:00:00Z' };
  const cleared = { updatedAt: '2026-12-21T02:00:00Z' };
  assert.deepEqual(carrySentFields({ ownerWording: older }, { ownerWording: cleared }).ownerWording, cleared);
  assert.deepEqual(carrySentFields({ ownerWording: cleared }, { ownerWording: older }).ownerWording, cleared);
  const ours = { issues: [{ weekStart: '2026-12-14', edition: 'broadway', featuredShowIds: ['a'], ownerWording: older }] };
  const theirs = { issues: [{ weekStart: '2026-12-14', edition: 'broadway', featuredShowIds: [], ownerWording: cleared }] };
  const m = mergeNewsletterState(ours, theirs, null);
  assert.deepEqual((m.doc || m.merged || m).issues[0].ownerWording, cleared);
});

test('ownerWording survives the generator rebuild and a ledger merge', () => {
  const prev = { weekStart: '2026-12-14', subject: 'S', ownerWording: { subject: 'Mine' } };
  const rebuilt = carrySentFields(prev, { weekStart: '2026-12-14', edition: 'broadway', featuredShowIds: [] });
  assert.deepEqual(rebuilt.ownerWording, { subject: 'Mine' });
  // Ours (a concurrent rebuild without the field) vs theirs (has it): kept.
  const ours = { issues: [{ weekStart: '2026-12-14', edition: 'broadway', featuredShowIds: ['a'] }] };
  const theirs = { issues: [{ weekStart: '2026-12-14', edition: 'broadway', featuredShowIds: [], ownerWording: { subject: 'Mine' } }] };
  const merged = mergeNewsletterState(ours, theirs, null);
  const doc = merged.doc || merged.merged || merged;
  assert.deepEqual(doc.issues[0].ownerWording, { subject: 'Mine' });
});

test('CLI writes the ledger from env values and --applied clears pending', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-wording-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const p = path.join(dir, 'state.json');
  fs.writeFileSync(p, JSON.stringify(state()));
  const cli = path.join(repo, 'scripts/newsletter/set-owner-wording.mjs');
  const env = { ...process.env, NEWSLETTER_STATE_PATH: p, OWNER_WORDING_SUBJECT: 'From env', OWNER_WORDING_PREHEADER: '', OWNER_WORDING_LEDE: '' };
  const out = execFileSync('node', [cli, '2026-12-14', '--edition=west-end'], { env, encoding: 'utf8' });
  assert.match(out, /subject: From env/);
  let s = JSON.parse(fs.readFileSync(p, 'utf8'));
  assert.equal(s.issues[1].ownerWording.subject, 'From env');
  assert.deepEqual(s.issues[1].ownerWording.pending, ['subject']);
  execFileSync('node', [cli, '2026-12-14', '--edition=west-end', '--applied'], { env: { ...process.env, NEWSLETTER_STATE_PATH: p }, encoding: 'utf8' });
  s = JSON.parse(fs.readFileSync(p, 'utf8'));
  assert.equal(s.issues[1].ownerWording.pending, undefined);
  assert.throws(() => execFileSync('node', [cli, '2026-12-14', '--edition=both'], { env, stdio: 'pipe' }));
});

test('generate.mjs applies the stored wording to subject, preview and opening, and writes it back', () => {
  const g = read('scripts/newsletter/generate.mjs');
  assert.match(g, /_ownerWordingLib\.resolveOwnerWording\(/);
  assert.match(g, /const subjectLine = stripEmphasisMarkers\(_ownerWording\.used\.subject \? _ownerWording\.subject/);
  assert.match(g, /const ledePlain = _ownerWording\.used\.preheader \?/);
  assert.match(g, /if \(_ownerWording\.used\.lede\) \{\s*ledeText = _ownerWording\.lede;/);
  assert.match(g, /_e\.ownerWording = _ownerWording\.next/);
  assert.match(g, /LEDE_OVERRIDE && _ownerWording\.used\.lede\) \{ _ownerWording\.used\.lede = false; if \(_ownerWording\.derivedPreheader\) _ownerWording\.used\.preheader = false;/);
  // The opening rule runs after the editorial-note loop (owner's words exactly as written).
  assert.ok(g.indexOf('_ownerWordingLib.resolveOwnerWording(') > g.indexOf('waiveFreshRunGate)) {'));
});

test('refresh workflow: wording inputs are env-passed, edition is a choice, applied only after the PATCH, never sends', () => {
  const wf = read('.github/workflows/newsletter-draft-refresh.yml');
  assert.match(wf, /^\s{6}edition:\n\s+description:[^\n]*\n\s+type: choice\n\s+options: \[both, broadway, west-end\]/m);
  for (const f of ['subject', 'preheader', 'lede']) {
    assert.match(wf, new RegExp(`^\\s{6}${f}:`, 'm'), `${f} input`);
    assert.match(wf, new RegExp(`OWNER_WORDING_${f.toUpperCase()}: \\$\\{\\{ github\\.event\\.inputs\\.${f} \\}\\}`));
    assert.doesNotMatch(wf, new RegExp(`run:[^\\n]*\\$\\{\\{ github\\.event\\.inputs\\.${f}`), `${f} never inlined into a shell line`);
  }
  const store = wf.indexOf('name: Store owner wording');
  const gen = wf.indexOf('name: Generate newsletter HTML');
  const patch = wf.indexOf('name: PATCH Resend draft');
  const applied = wf.indexOf('name: Mark owner wording applied');
  const commit = wf.indexOf('name: Commit newsletter de-dup state');
  assert.ok(wf.indexOf('name: Verify de-dup state') < store && store < gen && patch < applied && applied < commit, 'step order');
  assert.match(wf, /run-name: [^\n]*\(wording\)[^\n]*\(preview\)/, '(preview) stays the title ending');
  assert.doesNotMatch(wf, /broadcasts\/[^\s]*\/send/);
});
