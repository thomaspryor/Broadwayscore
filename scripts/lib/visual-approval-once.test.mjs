// BRO-9220: the owner is asked ONE time per UI change, and never for a change that cannot alter pixels.
//   A. a yes that followed this session's screenshots of the same diff counts although it predates the verdict
//   B. a clear leading yes followed by an unrelated question or complaint is approval; conditionals about the change are not
//   C. removing telemetry components / track() calls is non-rendering (no ask at all)
// Each part calls the real functions. The "red when reverted" rows: A passes the old call shape (no `shot`), C flips the
// kill switch VISUAL_TELEMETRY_QUIET_DISABLED=1, B is the fixture list itself (the old classifier refused all of it).
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { createRequire } from 'node:module';
import { writeFileSync, utimesSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { classifyOwnerReply, classifyOwnerReplyTier } from './owner-reply-classifier.mjs';
import { queryApprovalOf, findShotAfterUiEdit } from './transcript-scan.mjs';
import { OWNER_YES, GRAY_YES } from './owner-reply-fixtures.mjs';
const { makeTmpDir } = createRequire(import.meta.url)('./tmpdir-for-tests.js');

const require = createRequire(import.meta.url);
const D = require('./visual-design-diff.js');
const HASH = 'a160efdea00f0bc7';

// ---------- B ----------
const CARD_MSG = OWNER_YES.find((m) => m.startsWith('Yes. But also, you had sent'));

test('B: the card message (yes, then a complaint about being asked) approves, on both paths', () => {
  assert.ok(CARD_MSG);
  assert.equal(classifyOwnerReply(CARD_MSG), 'approve');
  assert.equal(classifyOwnerReplyTier(CARD_MSG), 'hard-approve');
  assert.equal(classifyOwnerReply('Yes. Why do I keep getting asked this?'), 'approve');
});

test('B: conditionals and time words about the change still refuse', () => {
  for (const m of ['yes but fix the color', 'Yes\nhmm the mobile is off', "yes. kidding. don't.", 'Yes. Later.', 'Yes. Once CI passes.',
    'Yes. When ready.', 'Yes. After I look.', 'Yes. Soon.', "Yes. Don't ship it yet.", 'Yes. But fix the padding.', 'Yes. Wait.', 'Should I ship? Yes. later']) {
    assert.notEqual(classifyOwnerReply(m), 'approve', m);
  }
});

test('B: a deliberately gray yes stays gray (goes to the judge, never auto-approves)', () => {
  for (const m of GRAY_YES) assert.notEqual(classifyOwnerReplyTier(m), 'hard-approve', m);
});

test('B: version numbers and "e.g." do not split a sentence into a fake stop', () => {
  assert.equal(classifyOwnerReply('Yes. v1.2 looks fine, e.g. the header.'), 'approve');
});

// ---------- A ----------
const T = (min) => `2026-12-11T10:${String(min).padStart(2, '0')}:00.000Z`;
const edit = (min) => ({ kind: 'assistant_tool_use', name: 'Edit', input: { file_path: 'src/components/AnalyticsWrapper.tsx' }, ts: T(min) });
const shots = (min, files = ['/tmp/m390.png', '/tmp/d1440.png']) => ({ kind: 'assistant_tool_use', name: 'SendUserFile', input: { files }, ts: T(min) });
const yes = (min, text = 'Yes, ship it') => ({ kind: 'user_text', text, ts: T(min), synthetic: false });
const UI_MTIME = Date.parse(T(5)); // last UI edit
const VERDICT_AFTER = T(20); // visual-qa wrote its verdict AFTER the owner's yes (the BRO-8705 sequence)

test('A: BRO-8705 sequence (edit, screenshots, yes, THEN verdict) asks once', () => {
  const events = [edit(5), shots(8), yes(10)];
  const shot = findShotAfterUiEdit(events, UI_MTIME);
  assert.deepEqual(shot, [{ index: 1, ts: T(8) }]);
  assert.equal(queryApprovalOf(events, HASH, { after: VERDICT_AFTER, shot }).approved, true);
  // red when reverted: without the shot bound (old behaviour) the same yes is "older than the verdict"
  assert.equal(queryApprovalOf(events, HASH, { after: VERDICT_AFTER }).approved, false);
});

test('A: screenshots sent BEFORE the last UI edit do not count (a mutation after the shots forces a new ask)', () => {
  const events = [shots(2), edit(5), yes(10)];
  assert.equal(findShotAfterUiEdit(events, UI_MTIME), null);
  assert.equal(queryApprovalOf(events, HASH, { after: VERDICT_AFTER, shot: null }).approved, false);
});

test('A: a non-image upload is not a screenshot', () => {
  assert.equal(findShotAfterUiEdit([edit(5), shots(8, ['/tmp/report.csv'])], UI_MTIME), null);
});

test('A: the yes must be the FIRST owner message after the shots', () => {
  const events = [edit(5), shots(8), yes(9, 'what does this change?'), yes(10)];
  const shot = findShotAfterUiEdit(events, UI_MTIME);
  assert.equal(queryApprovalOf(events, HASH, { after: VERDICT_AFTER, shot }).approved, false);
});

test('A: a yes BEFORE the screenshots never counts', () => {
  const events = [edit(5), yes(6), shots(8)];
  const shot = findShotAfterUiEdit(events, UI_MTIME);
  assert.equal(queryApprovalOf(events, HASH, { after: VERDICT_AFTER, shot }).approved, false);
});

test('A: "Yes. Later." and a bare option letter do not ride the lowered bound', () => {
  for (const text of ['Yes. Later.', 'A']) {
    const events = [edit(5), shots(8), yes(10, text)];
    const shot = findShotAfterUiEdit(events, UI_MTIME);
    assert.equal(queryApprovalOf(events, HASH, { after: VERDICT_AFTER, shot }).approved, false, text);
  }
});

test('A: the card message approves through the lowered bound', () => {
  const events = [edit(5), shots(8), yes(10, CARD_MSG)];
  const shot = findShotAfterUiEdit(events, UI_MTIME);
  assert.equal(queryApprovalOf(events, HASH, { after: VERDICT_AFTER, shot }).approved, true);
});

test('A: the CLI wires --ui-files/--cwd (file mtime after the shots refuses, before accepts)', (t) => {
  const dir = makeTmpDir(t, 'bro9220-');
  mkdirSync(join(dir, 'src'));
  const ui = join(dir, 'src/x.tsx'); writeFileSync(ui, 'x');
  const line = (o) => JSON.stringify(o);
  const tr = join(dir, 't.jsonl');
  writeFileSync(tr, [
    line({ type: 'assistant', timestamp: T(8), message: { id: 'm1', content: [{ type: 'tool_use', name: 'SendUserFile', id: 'u1', input: { files: ['/tmp/a.png'] } }] } }),
    line({ type: 'user', timestamp: T(10), message: { id: 'm2', content: [{ type: 'text', text: 'Yes, ship it' }] } }),
  ].join('\n') + '\n');
  const verdict = join(dir, 'verdict.json'); writeFileSync(verdict, '{}');
  const run = () => JSON.parse(spawnSync('node', [new URL('./transcript-scan.mjs', import.meta.url).pathname, '--query=approval-of', HASH, `--transcript=${tr}`, `--after=${VERDICT_AFTER}`, '--ui-files=src/x.tsx', `--cwd=${dir}`], { encoding: 'utf8' }).stdout);
  utimesSync(ui, new Date(T(5)), new Date(T(5))); // edited before the shots
  assert.equal(run().approved, true);
  utimesSync(ui, new Date(T(9)), new Date(T(9))); // edited after the shots
  assert.equal(run().approved, false);
});

// ---------- C ----------
const BEFORE = `'use client';
import { Analytics } from '@vercel/analytics/react';
import { SpeedInsights } from '@vercel/speed-insights/next';
import { track } from '@vercel/analytics';
import Script from 'next/script';
function vercelBeforeSend(e){ if (e.url.includes('/x')) return null; return e; }
export default function W(){
  track('mount', { a: 1 });
  return (<>
    <Analytics beforeSend={vercelBeforeSend} />
    <SpeedInsights beforeSend={vercelBeforeSend} />
    <Script id="g" strategy="lazyOnload">{'x'}</Script>
  </>);
}`;
const AFTER = `'use client';
import Script from 'next/script';
export default function W(){
  return (<>
    <Script id="g" strategy="lazyOnload">{'x'}</Script>
  </>);
}`;
const cls = (oldSource, newSource, env) => D.classifyFile({ file: 'src/components/W.tsx', oldSource, newSource, env });

test('C: removing <Analytics/>, <SpeedInsights/>, their helper and a track() call is non-rendering', () => {
  assert.equal(cls(BEFORE, AFTER).design, false);
  assert.equal(cls(AFTER, BEFORE).design, false, 'adding them is just as quiet');
});

test('C: red when reverted (kill switch restores the old false positive)', () => {
  const prev = process.env.VISUAL_TELEMETRY_QUIET_DISABLED;
  process.env.VISUAL_TELEMETRY_QUIET_DISABLED = '1';
  try { assert.equal(cls(BEFORE, AFTER).design, true); } finally { if (prev === undefined) delete process.env.VISUAL_TELEMETRY_QUIET_DISABLED; else process.env.VISUAL_TELEMETRY_QUIET_DISABLED = prev; }
});

test('C: things that DO draw stay design', () => {
  const local = AFTER.replace('<>', '<><Analytics/>').replace('import Script', "import Analytics from './Analytics';\nimport Script");
  assert.equal(cls(AFTER, local).design, true, 'a local component named Analytics');
  assert.equal(cls(BEFORE, AFTER.replace('<Script id="g" strategy="lazyOnload">{\'x\'}</Script>', '')).design, true, 'a real element removed too');
  assert.equal(cls(BEFORE, BEFORE.replace("'@vercel/analytics/react'", "'./fake-analytics'")).design, true, 'retargeted import');
  assert.equal(cls(AFTER.replace('<>', '<><Analytics/>').replace('import Script', "import { Analytics } from '@vercel/analytics/react';\nimport Script"),
    AFTER.replace('<>', '<><Analytics>hi</Analytics>').replace('import Script', "import { Analytics } from '@vercel/analytics/react';\nimport Script")).design, true, 'children with text');
  assert.equal(cls(AFTER.replace("return (", "track('a', setX(1));\n  return (").replace('import Script', "import { track } from '@vercel/analytics';\nimport Script"), AFTER).design, true, 'track() with a call argument');
});

// ---------- review findings (ship-check) ----------
test('B: a tail that critiques the change is never swallowed by the leading yes', () => {
  // (A yes plus a critique with no stop word was already approved before BRO-9220; the rule here is not to widen that.)
  for (const m of ["Yes. I don't want this.", 'Yes. I already said after the redesign', 'Yes. Honestly I hate it, hold on']) {
    assert.notEqual(classifyOwnerReply(m), 'approve', m);
    assert.notEqual(classifyOwnerReplyTier(m), 'hard-approve', m);
  }
});

test('A: a deleted UI file (no mtime) does not disable the shot bound', (t) => {
  const dir = makeTmpDir(t, 'bro9220b-');
  mkdirSync(join(dir, 'src'));
  const ui = join(dir, 'src/x.tsx'); writeFileSync(ui, 'x'); utimesSync(ui, new Date(T(5)), new Date(T(5)));
  const tr = join(dir, 't.jsonl');
  writeFileSync(tr, [
    JSON.stringify({ type: 'assistant', timestamp: T(8), message: { id: 'm1', content: [{ type: 'tool_use', name: 'SendUserFile', id: 'u1', input: { files: ['/tmp/a.png'] } }] } }),
    JSON.stringify({ type: 'user', timestamp: T(10), message: { id: 'm2', content: [{ type: 'text', text: 'Yes, ship it' }] } }),
  ].join('\n') + '\n');
  const run = (extra) => JSON.parse(spawnSync('node', [new URL('./transcript-scan.mjs', import.meta.url).pathname, '--query=approval-of', HASH, `--transcript=${tr}`, `--after=${VERDICT_AFTER}`, '--ui-files=src/x.tsx,src/gone.tsx', `--cwd=${dir}`, ...extra], { encoding: 'utf8' }).stdout);
  assert.equal(run([]).approved, true);
  assert.equal(run(['--shot-bound=off']).approved, false, 'kill switch path');
});

test('C: a telemetry element whose attribute runs code stays design', () => {
  const withCall = AFTER.replace('<>', "<><Analytics beforeSend={setTheme('dark')} />").replace('import Script', "import { Analytics } from '@vercel/analytics/react';\nimport Script");
  assert.equal(cls(AFTER.replace('import Script', "import { Analytics } from '@vercel/analytics/react';\nimport Script"), withCall).design, true);
});

test('A: a second screenshot round (desktop after mobile) still pairs the yes with the last shot', () => {
  const events = [edit(5), shots(8), yes(9, 'show me desktop too'), shots(10), yes(11)];
  const shot = findShotAfterUiEdit(events, UI_MTIME);
  assert.equal(queryApprovalOf(events, HASH, { after: VERDICT_AFTER, shot }).approved, true);
});

test('B: a future condition built on a past participle is still a stop', () => {
  for (const m of ["Yes. Once you've sent the mobile screenshots.", "Yes. After you've sent the desktop view."]) {
    assert.notEqual(classifyOwnerReply(m), 'approve', m);
  }
});

test('C: a telemetry element carrying JSX or a state-writing helper stays design', () => {
  const imp = "import { Analytics } from '@vercel/analytics/react';\nimport Script";
  const base = AFTER.replace('import Script', imp);
  assert.equal(cls(base, AFTER.replace('<>', '<><Analytics prop={<Banner />} />').replace('import Script', imp)).design, true);
  const helperB = base.replace('export default', "function bs(e){ setOpen(true); return e; }\nexport default").replace('<>', '<><Analytics beforeSend={bs} />');
  assert.equal(cls(base, helperB).design, true);
});

test('C: captureEvent() from the repo PostHog wrapper is non-rendering, a look-alike module is not', () => {
  const withCap = "import { captureEvent } from '@/lib/posthog-events';\nexport default function W(){\n  captureEvent('x', { a: 1 });\n  return <div className=\"a\">hi</div>;\n}";
  const without = "export default function W(){\n  return <div className=\"a\">hi</div>;\n}";
  assert.equal(cls(withCap, without).design, false);
  assert.equal(cls(withCap.replace('@/lib/posthog-events', '@/lib/other'), without).design, true);
});

// ---------- BRO-9402: thread screenshots ----------
const post = (min, input, id = `p${min}`) => ({ kind: 'assistant_tool_use', name: 'mcp__hearthbot__post_message', input, id, ts: T(min) });
const result = (id, min = 9, isError = false) => ({ kind: 'tool_result', tool_use_id: id, content: '', isError, ts: T(min) });
const IMG = { text: 'Live on the left, new on the right.', attached_outputs: [{ kind: 'file', ref: '/mnt/project-files/x/phone.png' }] };
const fresh = { mtime: () => Date.parse(T(7)) }; // screenshot written after the last UI edit (T5)

test('BRO-9402: a delivered project-thread post with a fresh screenshot is the shot, so the tap before the verdict counts', () => {
  const events = [edit(5), post(8, IMG), result('p8'), yes(10, 'Yes, put it live')];
  const shot = findShotAfterUiEdit(events, UI_MTIME, fresh);
  assert.deepEqual(shot, [{ index: 2, ts: T(9) }]);
  assert.equal(queryApprovalOf(events, HASH, { after: VERDICT_AFTER, shot }).approved, true);
});

test('BRO-9402: an image link in the text counts too', () => {
  assert.ok(findShotAfterUiEdit([edit(5), post(8, { text: 'See [phone](/mnt/project-files/a/b.png)' }), result('p8')], UI_MTIME, fresh));
});

test('BRO-9402: refused, pending, text-only, frame-only, stale-image and decision-card posts are not shots', () => {
  assert.equal(findShotAfterUiEdit([edit(5), post(8, IMG), result('p8', 9, true)], UI_MTIME, fresh), null, 'refused');
  assert.equal(findShotAfterUiEdit([edit(5), post(8, IMG)], UI_MTIME, fresh), null, 'no result yet');
  assert.equal(findShotAfterUiEdit([edit(5), post(8, { text: 'no pictures' }), result('p8')], UI_MTIME, fresh), null, 'text only');
  assert.equal(findShotAfterUiEdit([edit(5), post(8, { text: 'x', attached_outputs: [{ kind: 'frame', ref: 'https://claude.ai/artifact/x' }] }), result('p8')], UI_MTIME, fresh), null, 'frame');
  assert.equal(findShotAfterUiEdit([edit(5), post(8, IMG), result('p8')], UI_MTIME, { mtime: () => Date.parse(T(2)) }), null, 'old screenshot');
  assert.equal(findShotAfterUiEdit([edit(5), { ...post(8, IMG), name: 'mcp__hearthbot__request_decision' }, result('p8')], UI_MTIME, fresh), null, 'card');
});

test('BRO-9402: a yes sent while the post was still pending does not follow the shot', () => {
  const events = [edit(5), post(8, IMG), yes(9, 'Yes, ship it'), result('p8', 10)];
  const shot = findShotAfterUiEdit(events, UI_MTIME, fresh);
  assert.equal(queryApprovalOf(events, HASH, { after: VERDICT_AFTER, shot }).approved, false);
});
