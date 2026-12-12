// BRO-6241: visual approvals via the decision card (binding, signed approval, lander plan, real-git patch-id).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
const require = createRequire(import.meta.url);
const link = require('../../src/lib/owner-decision-link.js');
const va = require('./visual-approval.js');
const { planCard } = require('../visual-approval-land.js');
const { buildDecisionEmail } = require('./owner-decision-email.js');

const S = 'test-secret';
const PATCH = 'a'.repeat(40);
const VERDICT = 'b'.repeat(16);
const EV = 'https://raw.githubusercontent.com/thomaspryor/Broadwayscore/visual-evidence/bro-7/home.png';

const block = () => va.buildBlock({ what: 'the home page header', patch: PATCH, verdict: VERDICT, hold: 'visual-hold/bro-7', evidence: [{ label: 'Home', url: EV }], summary: 'no overflow found' });

test('buildBlock parses back: question carries the binding, evidence and machine line survive', () => {
  const d = block();
  const q = link.markerLines(d)[0].question;
  assert.match(q, /^Does the change to the home page header look right\? \(ref [0-9a-f]{32}\)$/);
  assert.deepEqual(link.parseVisualApproval(d), { patch: PATCH, verdict: VERDICT, hold: 'visual-hold/bro-7' });
  assert.ok(link.visualBindingFor(d, q));
  const b = link.parseDecisionBlock(d);
  assert.equal(b.options.length, 2);
  assert.deepEqual(b.evidence, [{ label: 'Home', url: EV }]);
  assert.equal(b.defaultText, 'Nothing ships; the change waits.');
});

test('binding: swapping the machine line (different patch) breaks it, as does a doctored question tag', () => {
  const d = block();
  const q = link.markerLines(d)[0].question;
  const swapped = d.replace(PATCH, 'c'.repeat(40));
  assert.equal(link.visualBindingFor(swapped, q), null);
  assert.equal(link.visualBindingFor(d, q.replace(/\w\)$/, '0)')), null);
  assert.equal(link.visualBindingFor('no machine line here', q), null);
});

test('evidence: only this repo on raw.githubusercontent.com images, capped, no traversal', () => {
  const ok = 'https://raw.githubusercontent.com/thomaspryor/Broadwayscore/x/a.png';
  const machine = `VISUAL-APPROVAL: patch=${PATCH} verdict=${VERDICT} hold=visual-hold/bro-7`;
  const d = [machine, `Evidence: a | ${ok}`, 'Evidence: b | https://evil.example/a.png', 'Evidence: c | https://raw.githubusercontent.com/other/repo/x/a.png',
    'Evidence: d | https://raw.githubusercontent.com/thomaspryor/Broadwayscore/x/../../a.png', 'Evidence: e | javascript:alert(1)'].join('\n');
  assert.deepEqual(link.parseDecisionBlock(d).evidence.map((e) => e.url), [ok]);
  const many = [machine, ...Array.from({ length: 12 }, (_, i) => `Evidence: s${i} | https://raw.githubusercontent.com/thomaspryor/Broadwayscore/x/${i}.png`)].join('\n');
  assert.equal(link.parseDecisionBlock(many).evidence.length, 8);
});

test('malformed machine lines are ignored', () => {
  for (const bad of ['VISUAL-APPROVAL: patch=zz verdict=bb hold=visual-hold/bro-1', `VISUAL-APPROVAL: patch=${PATCH} verdict=${VERDICT} hold=main`, `VISUAL-APPROVAL: patch=${PATCH} verdict=${VERDICT} hold=visual-hold/../x`]) {
    assert.equal(link.parseVisualApproval(bad), null);
  }
});

test('MAC: bound to card, patch and verdict; own domain; TTL', () => {
  const m = link.visualMac(S, 'BRO-7', PATCH, VERDICT);
  assert.match(m, /^[0-9a-f]{32}$/);
  assert.notEqual(m, link.visualMac(S, 'BRO-8', PATCH, VERDICT));
  assert.notEqual(m, link.visualMac(S, 'BRO-7', 'd'.repeat(40), VERDICT));
  assert.notEqual(m, link.visualMac(S, 'BRO-7', PATCH, 'e'.repeat(16)));
  assert.notEqual(m, link.decisionRef(S, 'BRO-7', 'f'.repeat(12)).padEnd(32, '0'));
  const now = Date.now();
  const c = (age) => ({ nodes: [{ body: link.visualMarker(m), createdAt: new Date(now - age).toISOString() }] });
  const args = { secret: S, id: 'BRO-7', patch: PATCH, verdict: VERDICT, now };
  assert.equal(link.hasVisualApproval({ ...args, comments: c(1000) }), true);
  assert.equal(link.hasVisualApproval({ ...args, comments: c(link.VISUAL_TTL_MS + 1000) }), false);
  assert.equal(link.hasVisualApproval({ ...args, secret: 'x', comments: c(1000) }), false);
  assert.equal(link.hasVisualApproval({ ...args, id: 'BRO-9', comments: c(1000) }), false);
});

// ── recordAnswer against a fake board ─────────────────────────────────────────
function fakeBoard(description, state = 'In Progress') {
  const issue = { id: 'uuid-1', identifier: 'BRO-7', title: 'UI work', description, url: 'https://linear.app/x/BRO-7', state: { id: 's1', name: state, type: 'started' },
    labels: { nodes: [{ id: 'l1', name: 'awaiting-owner' }] }, team: { states: { nodes: [{ id: 'todo1', name: 'Todo', type: 'unstarted' }] } }, comments: { nodes: [] } };
  const updates = [];
  let n = 0;
  const graphql = async (query, vars) => {
    if (/commentCreate/.test(query)) { const c = { id: `c${++n}`, body: vars.input.body, createdAt: new Date(Date.now() + n).toISOString() }; issue.comments.nodes.push(c); return { commentCreate: { success: true, comment: c } }; }
    if (/commentDelete/.test(query)) { issue.comments.nodes = issue.comments.nodes.filter((c) => c.id !== vars.id); return { commentDelete: { success: true } }; }
    if (/issueUpdate/.test(query)) { updates.push(vars.input); return { issueUpdate: { success: true } }; }
    return { issue };
  };
  return { issue, updates, graphql };
}
const hashOf = (d) => link.questionHash(link.markerLines(d)[0].question);

test('Approve writes the signed approval the lander verifies; description gets ANSWERED', async () => {
  const d = block();
  const b = fakeBoard(d);
  const r = await link.recordAnswer({ graphql: b.graphql, id: 'BRO-7', hash: hashOf(d), secret: S, choiceKey: 'a', text: '' });
  assert.equal(r.status, 'recorded');
  assert.equal(link.hasVisualApproval({ comments: b.issue.comments, secret: S, id: 'BRO-7', patch: PATCH, verdict: VERDICT }), true);
  assert.equal(b.updates[0].stateId, undefined, 'approved change must not be moved to Todo');
  assert.match(b.updates[0].description, /ANSWERED by the owner/);
});

test('Reject writes NO approval and returns the card to Todo; own words count as reject', async () => {
  for (const [choiceKey, text] of [['b', ''], ['own', 'the header is too tall']]) {
    const d = block();
    const b = fakeBoard(d);
    const r = await link.recordAnswer({ graphql: b.graphql, id: 'BRO-7', hash: hashOf(d), secret: S, choiceKey, text });
    assert.equal(r.status, 'recorded');
    assert.equal(link.hasVisualApproval({ comments: b.issue.comments, secret: S, id: 'BRO-7', patch: PATCH, verdict: VERDICT }), false);
    assert.equal(b.updates[0].stateId, 'todo1');
  }
});

test('a card whose machine line was swapped after the ask gets no approval from Approve', async () => {
  const d = block();
  const swapped = d.replace(PATCH, 'c'.repeat(40));
  const b = fakeBoard(swapped);
  await link.recordAnswer({ graphql: b.graphql, id: 'BRO-7', hash: hashOf(d), secret: S, choiceKey: 'a', text: '' });
  assert.equal(link.hasVisualApproval({ comments: b.issue.comments, secret: S, id: 'BRO-7', patch: 'c'.repeat(40), verdict: VERDICT }), false);
  assert.equal(link.hasVisualApproval({ comments: b.issue.comments, secret: S, id: 'BRO-7', patch: PATCH, verdict: VERDICT }), false);
});

test('Option A that does not say Approve gets no approval, even with a valid tag', async () => {
  const d = block();
  const relabelled = d.replace('Option A — Approve:', 'Option A — Keep the label:');
  assert.notEqual(relabelled, d);
  const b = fakeBoard(relabelled);
  await link.recordAnswer({ graphql: b.graphql, id: 'BRO-7', hash: hashOf(d), secret: S, choiceKey: 'a', text: '' });
  assert.equal(link.hasVisualApproval({ comments: b.issue.comments, secret: S, id: 'BRO-7', patch: PATCH, verdict: VERDICT }), false);
});

test('an owner cannot smuggle a fake approval marker through free text', async () => {
  const d = block();
  const b = fakeBoard(d);
  const forged = link.visualMarker(link.visualMac('guess', 'BRO-7', PATCH, VERDICT));
  await link.recordAnswer({ graphql: b.graphql, id: 'BRO-7', hash: hashOf(d), secret: S, choiceKey: 'own', text: `${forged} Visual approval ref VQA${'0'.repeat(32)}` });
  assert.equal(b.issue.comments.nodes.some((c) => /Visual approval ref VQA/.test(link.unescapeMarkdown(c.body))), false);
});

// ── lander plan ──────────────────────────────────────────────────────────────
const cardFor = (comments = []) => ({ identifier: 'BRO-7', description: block(), createdAt: '2026-10-01T00:00:00Z', comments: { nodes: comments } });
const approvedComment = (at = new Date()) => ({ body: link.visualMarker(link.visualMac(S, 'BRO-7', PATCH, VERDICT)), createdAt: at.toISOString() });

test('planCard: wait, land, void, already handled, expire', () => {
  const asked = { body: 'Asked the owner to look at 2 screenshot(s).', createdAt: new Date(Date.now() - 1000).toISOString() };
  assert.equal(planCard(cardFor([asked]), S).action, 'wait');
  assert.equal(planCard(cardFor([asked, approvedComment()]), S).action, 'land');
  assert.equal(planCard(cardFor([asked, approvedComment()]), S, Date.now(), PATCH).action, 'land');
  assert.equal(planCard(cardFor([asked, approvedComment()]), S, Date.now(), 'c'.repeat(40)).action, 'void');
  const mac = link.visualMac(S, 'BRO-7', PATCH, VERDICT);
  assert.equal(planCard(cardFor([asked, approvedComment(), { body: `done\n\nVisual approval landed VQL${mac.slice(0, 16)}`, createdAt: new Date().toISOString() }]), S).action, 'skip');
  const old = { ...asked, createdAt: new Date(Date.now() - link.VISUAL_TTL_MS - 86400000).toISOString() };
  assert.equal(planCard(cardFor([old]), S).action, 'expire');
  assert.equal(planCard(cardFor([]), S).action, 'wait', 'no ask comment means never expire');
  assert.equal(planCard({ identifier: 'BRO-7', description: 'nothing', comments: { nodes: [] } }, S).action, 'skip');
});

test('planCard: an approval for a different diff on the same card does not land the new one', () => {
  const other = { body: link.visualMarker(link.visualMac(S, 'BRO-7', 'd'.repeat(40), VERDICT)), createdAt: new Date().toISOString() };
  assert.equal(planCard(cardFor([other]), S).action, 'wait');
});

// ── patch-id is stable across a rebase / main moving ─────────────────────────
test('patchId survives main moving and a rebase; changes when the diff changes', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'va-'));
  const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, encoding: 'utf8' }).trim();
  g('init', '-q', '-b', 'main');
  writeFileSync(path.join(dir, 'a.txt'), 'one\ntwo\nthree\n'); g('add', '.'); g('commit', '-qm', 'base');
  g('checkout', '-qb', 'hold');
  writeFileSync(path.join(dir, 'a.txt'), 'one\ntwo\nthree\nfour\n'); g('commit', '-qam', 'change');
  const before = va.patchId('main', 'hold', dir);
  g('checkout', '-q', 'main');
  writeFileSync(path.join(dir, 'b.txt'), 'other\n'); g('add', '.'); g('commit', '-qm', 'main moves');
  assert.equal(va.patchId('main', 'hold', dir), before, 'main moving must not change the id');
  g('checkout', '-q', 'hold'); g('rebase', '-q', 'main');
  assert.equal(va.patchId('main', 'hold', dir), before, 'a rebase must not change the id');
  writeFileSync(path.join(dir, 'a.txt'), 'one\ntwo\nthree\nfour\nfive\n'); g('commit', '-qam', 'more');
  assert.notEqual(va.patchId('main', 'hold', dir), before);
});

test('patchId sees a whitespace-only change inside a line (class list edit)', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'va-'));
  const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, encoding: 'utf8' }).trim();
  g('init', '-q', '-b', 'main');
  writeFileSync(path.join(dir, 'a.tsx'), 'x\n'); g('add', '.'); g('commit', '-qm', 'base');
  g('checkout', '-qb', 'hold');
  writeFileSync(path.join(dir, 'a.tsx'), 'const cls = "hidden md:block";\n'); g('commit', '-qam', 'a');
  const approved = va.patchId('main', 'hold', dir);
  writeFileSync(path.join(dir, 'a.tsx'), 'const cls = "hiddenmd:block";\n'); g('commit', '-qam', 'b');
  assert.notEqual(va.patchId('main', 'hold', dir), approved);
});

test('email shows the screenshots', () => {
  const d = block();
  const q = link.markerLines(d)[0].question;
  const mail = buildDecisionEmail({ decision: { identifier: 'BRO-7', title: 'UI', url: 'https://linear.app/x', question: q }, description: d, secret: S });
  assert.ok(mail.html.includes(EV));
  assert.ok(!mail.html.includes('—'));
});

test('email: one small phone-width screenshot, the rest as links (BRO-6876)', () => {
  const ev = ['1440', '414', '768'].map((w) => ({ label: `show ${w}`, url: `https://raw.githubusercontent.com/thomaspryor/Broadwayscore/visual-evidence/bro-7/show_${w}.png` }));
  const d = va.buildBlock({ what: 'the card', patch: PATCH, verdict: VERDICT, hold: 'visual-hold/bro-7', evidence: ev, summary: 'ok' });
  const q = link.markerLines(d)[0].question;
  const mail = buildDecisionEmail({ decision: { identifier: 'BRO-7', title: 'UI', url: 'https://linear.app/x', question: q }, description: d, secret: S });
  assert.equal((mail.html.match(/<img /g) || []).length, 1);
  assert.ok(mail.html.includes(`<img src="${ev[1].url}"`), 'phone-width shot is the picture');
  assert.ok(mail.html.includes(`href="${ev[0].url}"`) && mail.html.includes(`href="${ev[2].url}"`), 'others stay reachable as links');
  assert.equal(va.pickEmailImage([]), null);
});

test('visualSurfaceFiles: data/scraper/lib diffs have no UI surface; tsx and css do; copy-only tsx does not (BRO-6876)', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'vsf-'));
  const g = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' });
  g('init', '-q', '-b', 'main'); g('config', 'user.email', 'a@b.c'); g('config', 'user.name', 't');
  execFileSync('mkdir', ['-p', path.join(dir, 'src/lib'), path.join(dir, 'src/components'), path.join(dir, 'data'), path.join(dir, 'scripts')]);
  writeFileSync(path.join(dir, 'src/components/Card.tsx'), 'export const C = () => <p>Hello there friend.</p>;\n');
  writeFileSync(path.join(dir, 'data/x.json'), '{}\n'); g('add', '-A'); g('commit', '-qm', 'base');
  g('checkout', '-qb', 'data-only');
  writeFileSync(path.join(dir, 'data/x.json'), '{"a":1}\n'); writeFileSync(path.join(dir, 'src/lib/data-lottery.ts'), 'export const x = 1;\n'); writeFileSync(path.join(dir, 'scripts/s.js'), 'x\n');
  g('add', '-A'); g('commit', '-qm', 'data');
  assert.deepEqual(va.visualSurfaceFiles('main...data-only', dir), []);
  g('checkout', '-q', 'main'); g('checkout', '-qb', 'copy-only');
  writeFileSync(path.join(dir, 'src/components/Card.tsx'), 'export const C = () => <p>Hello there pal.</p>;\n'); g('commit', '-qam', 'copy');
  assert.deepEqual(va.visualSurfaceFiles('main...copy-only', dir), []);
  g('checkout', '-q', 'main'); g('checkout', '-qb', 'ui');
  writeFileSync(path.join(dir, 'src/components/Card.tsx'), 'export const C = () => <p className="mt-4">Hello there friend.</p>;\n'); g('commit', '-qam', 'ui');
  assert.deepEqual(va.visualSurfaceFiles('main...ui', dir), ['src/components/Card.tsx']);
});

test('showInlineHint names every crop by absolute path and says to render them inline', async () => {
  const va = await import('./visual-approval.js').then((m) => m.default || m);
  const hint = va.showInlineHint(['.claude/visual-qa/b/a__1.png', '.claude/visual-qa/b/a__2.png'], '/repo');
  assert.match(hint, /SendUserFile files=\["\/repo\/\.claude\/visual-qa\/b\/a__1\.png","\/repo\/\.claude\/visual-qa\/b\/a__2\.png"\]/);
  assert.match(hint, /display="render"/);
  assert.match(hint, /push land\/<name> yourself/);
});

// BRO-7501: a held change must carry a land-local-check verdict, or an approved change can fail its land (BRO-7494).
const lcl = require('./land-local-check-log.js');

test('landCheckGate: clean passes silently; everything else warns by default (advisory first)', () => {
  assert.deepEqual(va.landCheckGate({ status: 'clean', sha: 'a'.repeat(40) }), { action: 'ok', message: null, reason: null });
  for (const status of ['none', 'new-failures', 'not-ready', 'skipped', 'unknown', 'weird']) {
    const g = va.landCheckGate({ status, sha: 'a'.repeat(40), env: {} });
    assert.equal(g.action, 'warn', status);
    assert.match(g.message, /^WARNING: /);
    assert.ok(g.message.includes('node scripts/lib/land-local-check.js'), status);
  }
});

test('landCheckGate strict: refuses none/new-failures/not-ready, only warns for unknown, reason overrides', () => {
  const env = { VISUAL_APPROVAL_LAND_CHECK: 'strict' };
  for (const status of ['none', 'new-failures', 'not-ready', 'skipped']) {
    const g = va.landCheckGate({ status, sha: 'b'.repeat(40), env });
    assert.equal(g.action, 'refuse', status);
    assert.match(g.message, /^Refused: .*--land-check-ok=/);
    assert.equal(va.landCheckGate({ status, sha: 'b'.repeat(40), env, okReason: '   ' }).action, 'refuse', 'blank reason is not a reason');
    const o = va.landCheckGate({ status, sha: 'b'.repeat(40), env, okReason: 'docs only' });
    assert.equal(o.action, 'warn');
    assert.equal(o.reason, 'docs only');
  }
  assert.equal(va.landCheckGate({ status: 'unknown', sha: 'b'.repeat(40), env }).action, 'warn');
  assert.equal(va.landCheckGate({ status: 'clean', env }).action, 'ok');
});

test('verdictForRef (real git + log): none, sha hit, tree fallback after an amend, new-failures', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'va-lc-'));
  const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, encoding: 'utf8' }).trim();
  g('init', '-q'); writeFileSync(path.join(dir, 'f.txt'), '1'); g('add', '.'); g('commit', '-qm', 'one');
  assert.equal(lcl.verdictForRef(dir, 'HEAD').status, 'none');
  const first = g('rev-parse', 'HEAD');
  lcl.recordVerdict(dir, 0, { head: first });
  assert.deepEqual(lcl.verdictForRef(dir, 'HEAD'), { status: 'clean', sha: first });
  g('commit', '--amend', '-qm', 'one again'); // new sha, same tree
  const amended = g('rev-parse', 'HEAD');
  assert.notEqual(amended, first);
  assert.deepEqual(lcl.verdictForRef(dir, 'HEAD'), { status: 'clean', sha: amended });
  writeFileSync(path.join(dir, 'f.txt'), '2'); g('commit', '-aqm', 'two');
  assert.equal(lcl.verdictForRef(dir, 'HEAD').status, 'none');
  lcl.recordVerdict(dir, 1, { head: g('rev-parse', 'HEAD') });
  assert.equal(lcl.verdictForRef(dir, 'HEAD').status, 'new-failures');
  assert.equal(lcl.verdictForRef(dir, 'nope').status, 'unknown');
});

// BRO-9065: UI work waiting on the owner's yes is parked off the container (a reclaimed container lost BRO-7692's branch).
test('parkHeld pushes the branch to parked/<branch> on a real origin, never a land ref; skips main and hold refs', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'park-'));
  try {
    const g = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
    const origin = path.join(root, 'origin.git');
    g(root, 'init', '-q', '--bare', '-b', 'main', origin);
    const work = path.join(root, 'work');
    g(root, 'clone', '-q', origin, work);
    for (const [k, v] of [['user.email', 't@t'], ['user.name', 't'], ['commit.gpgsign', 'false'], ['core.hooksPath', '/dev/null']]) g(work, 'config', k, v);
    g(work, 'checkout', '-q', '-b', 'main');
    writeFileSync(path.join(work, 'a.txt'), '1\n'); g(work, 'add', '.'); g(work, 'commit', '-qm', 'base'); g(work, 'push', '-q', 'origin', 'main');
    // Nothing ahead of main: not parked.
    g(work, 'checkout', '-q', '-b', 'claude/bro-7692-popup');
    assert.equal(va.parkHeld({ cwd: work }).ok, false);
    writeFileSync(path.join(work, 'Popup.tsx'), 'x\n'); g(work, 'add', '.'); g(work, 'commit', '-qm', 'ui');
    const r = va.parkHeld({ cwd: work });
    assert.deepEqual(r, { ok: true, ref: 'parked/claude/bro-7692-popup', reason: null });
    const refs = g(work, 'ls-remote', origin);
    assert.match(refs, new RegExp(`^${g(work, 'rev-parse', 'HEAD')}\\trefs/heads/parked/claude/bro-7692-popup$`, 'm'));
    assert.doesNotMatch(refs, /refs\/heads\/(land|visual-hold)\//);
    // A new commit on top fast-forwards the same parked ref.
    const parked1 = g(work, 'rev-parse', 'HEAD');
    writeFileSync(path.join(work, 'Popup.tsx'), 'y\n'); g(work, 'commit', '-qam', 'ui2');
    assert.equal(va.parkHeld({ cwd: work }).ref, 'parked/claude/bro-7692-popup');
    assert.match(g(work, 'ls-remote', origin, 'refs/heads/parked/claude/bro-7692-popup'), new RegExp(g(work, 'rev-parse', 'HEAD')));
    // A diverged tip (amend, or a same-named branch in another container) never overwrites: it gets its own ref.
    const parked2 = g(work, 'rev-parse', 'HEAD');
    writeFileSync(path.join(work, 'Popup.tsx'), 'z\n'); g(work, 'commit', '-qam', 'ui3', '--amend');
    const dv = va.parkHeld({ cwd: work });
    assert.equal(dv.ok, true);
    assert.equal(dv.ref, `parked/claude/bro-7692-popup-${g(work, 'rev-parse', '--short=10', 'HEAD')}`);
    assert.match(g(work, 'ls-remote', origin, 'refs/heads/parked/claude/bro-7692-popup'), new RegExp(`^${parked2}`), 'old parked tip kept');
    assert.notEqual(parked1, parked2);
    for (const b of ['main', 'land/x', 'visual-hold/bro-1', 'parked/y', '', 'detached']) assert.equal(va.parkRef(b), null, b);
    // A push failure is reported, never thrown.
    g(work, 'remote', 'set-url', 'origin', path.join(root, 'missing.git'));
    const bad = va.parkHeld({ cwd: work });
    assert.equal(bad.ok, false); assert.ok(bad.reason);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
