import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import checks from '../../scripts/lib/ledger-proof-checks.js';
import retro from '../../scripts/lib/session-retro.js';
import policy from '../../scripts/lib/check-paths.js';
import { cardBody } from '../../scripts/lib/landed-change-proof.mjs';

const { readRows, landedProof, sessionSignal, landedMain, retroMain } = checks;
const NOW = Date.parse('2026-12-26T00:00:00Z');
const SHA = 'a'.repeat(40);
const SIGNAL = 'hook:[VE:RCOV]';
const hex = value => Buffer.from(value, 'utf8').toString('hex');
const proof = (verdict, auditDay = '2026-12-25', sha = SHA) => ({ sha, verdict, auditDay });
const session = (sessionId, signals, endAt = '2026-12-25T12:00:00Z') => ({ sessionId, signals, endAt, recordedAt: endAt });
const quiet = session('quiet', []);
const run = (main, args, rows) => {
  const output = [];
  const status = main(args, { read: () => rows, log: line => output.push(line), now: NOW });
  return { status, output: output.join('\n') };
};

test('landed checker preserves the audit verdict contract', () => {
  for (const verdict of ['proven', 'deployed', 'waiting']) {
    assert.equal(run(landedMain, [`--sha=${SHA}`], [proof(verdict)]).status, 0, verdict);
  }
  for (const verdict of ['not_run', 'failed', 'unknown', 'no_signal', 'failed_preexisting']) {
    assert.equal(run(landedMain, [`--sha=${SHA}`], [proof(verdict)]).status, 1, verdict);
  }
});

test('landed checker uses newest audit, then last row on that day', () => {
  assert.equal(landedProof([proof('proven'), proof('failed', '2026-12-24')], SHA)[0].ok, true);
  assert.equal(landedProof([proof('proven'), proof('failed')], SHA)[0].ok, false);
  assert.equal(landedProof([proof('failed'), proof('proven')], SHA)[0].ok, true);
});

test('missing commits, ambiguous prefixes and incomplete multi-SHA evidence cannot pass', () => {
  const rows = [proof('proven'), proof('failed', '2026-12-25', `${'a'.repeat(39)}b`)];
  assert.equal(landedProof(rows, 'aaaaaaa')[0].verdict, 'ambiguous');
  assert.equal(landedProof(rows, 'bbbbbbb')[0].verdict, 'missing');
  assert.equal(run(landedMain, [`--sha=${SHA},bbbbbbb`], rows).status, 1);
  assert.equal(run(landedMain, [`--sha=${SHA}`], []).status, 1);
  assert.equal(landedProof([{ ...proof('proven'), marker: 'audit-ran' }], SHA)[0].ok, false);
});

test('landed card checks every commit, including failures after the first ten', () => {
  const rows = Array.from({ length: 11 }, (_, i) => ({ ...proof(i === 10 ? 'failed' : 'proven', '2026-12-25', String(i).padStart(40, 'a')), files: [] }));
  const command = cardBody(rows, { auditDay: '2026-12-25' }).match(/^VERIFY: (.*)$/m)[1];
  assert.equal(policy.explainUnsafeCheckCommand(command).sandbox, true);
  assert.equal(command.match(/--sha=(.*)/)[1].split(',').length, 11);
  const result = run(landedMain, command.split(' ').slice(2), rows);
  assert.equal(result.status, 1);
  assert.match(result.output, new RegExp(`${rows[10].sha}: failed`));
});

test('retro checker fails for recurrence, passes for zero or one hit with measured sessions', () => {
  const args = [`--signal-hex=${hex(SIGNAL)}`, '--days=7'];
  assert.equal(run(retroMain, args, [session('a', [SIGNAL]), session('b', [SIGNAL])]).status, 1);
  assert.equal(run(retroMain, args, [session('a', [SIGNAL]), quiet]).status, 0);
  assert.equal(run(retroMain, args, [session('a', []), quiet]).status, 0);
});

test('retro checker shares rollup dedupe, window, marker and generic-hook rules', () => {
  const rows = [
    session('a', [SIGNAL, SIGNAL]), session('a', []), session('b', [SIGNAL]), quiet,
    session('old', [SIGNAL], '2026-11-01T00:00:00Z'),
    { rollup: true, recordedAt: '2026-12-25T00:00:00Z', signals: [SIGNAL] },
    session('generic', ['hook:git-check']),
  ];
  const actual = sessionSignal(rows, hex(SIGNAL), 7, NOW);
  assert.deepEqual(actual, { signal: SIGNAL, count: 1, sessions: 4, days: 7, ok: true });
  assert.equal(retro.signalRollup(rows, 7, NOW).count.get(SIGNAL), actual.count);
  assert.equal(sessionSignal(rows, hex('hook:git-check'), 7, NOW).count, 0);
  assert.equal(sessionSignal([session('a', [SIGNAL, SIGNAL]), quiet], hex(SIGNAL), 7, NOW).count, 1);
});

test('missing, stale or unmeasured retro evidence cannot look clean', () => {
  for (const rows of [[], [quiet], [session('old', [], '2026-11-01T00:00:00Z')], [session('a'), quiet]]) {
    const result = run(retroMain, [`--signal-hex=${hex(SIGNAL)}`], rows);
    assert.equal(result.status, 2);
    assert.match(result.output, /measured signals/);
  }
});

test('invalid, duplicate and unknown CLI arguments fail closed', () => {
  for (const args of [[], ['--sha='], ['--sha=x'], ['--sha=aaaaaaa,'], [`--sha=${SHA}`, '--sha=bbbbbbb'], [`--sha=${SHA}`, '--write']]) {
    assert.equal(run(landedMain, args, [proof('proven')]).status, 2, JSON.stringify(args));
  }
  for (const args of [[], ['--signal-hex=x'], ['--signal-hex=f'], ['--signal-hex=ff'], ['--signal-hex=20'], [`--signal-hex=${hex(SIGNAL)}`, '--days=0'], [`--signal-hex=${hex(SIGNAL)}`, '--days=1.5'], [`--signal-hex=${hex(SIGNAL)}`, '--days=367'], [`--signal-hex=${hex(SIGNAL)}`, '--file-card']]) {
    assert.equal(run(retroMain, args, [session('a', []), quiet]).status, 2, JSON.stringify(args));
  }
});

test('ledger reader rejects corruption and missing files without writing', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-proof-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'ledger.jsonl');
  assert.throws(() => readRows(file), /ENOENT/);
  for (const invalid of ['broken', 'null', '[]']) {
    const text = `${JSON.stringify(proof('proven'))}\n${invalid}\n`;
    fs.writeFileSync(file, text);
    assert.throws(() => readRows(file), /Invalid ledger/);
    assert.equal(fs.readFileSync(file, 'utf8'), text);
    assert.equal(landedMain([`--sha=${SHA}`], { read: () => readRows(file), log() {} }), 2);
    assert.equal(retroMain([`--signal-hex=${hex(SIGNAL)}`], { read: () => readRows(file), log() {} }), 2);
  }
  fs.writeFileSync(file, `${JSON.stringify(proof('proven'))}\n\n`);
  assert.deepEqual(readRows(file), [proof('proven')]);
});

test('both entry points read their tracked ledger, independent of a transcript override', () => {
  const files = [];
  const read = file => { files.push(file); throw new Error('missing'); };
  assert.equal(landedMain([`--sha=${SHA}`], { read, log() {} }), 2);
  assert.equal(retroMain([`--signal-hex=${hex(SIGNAL)}`], { read, log() {} }), 2);
  assert.ok(files[0].endsWith('/data/audit/landed-change-proof.jsonl'));
  assert.ok(files[1].endsWith('/data/audit/session-retro.jsonl'));
});

test('weekly generator emits a safe command for its exact signal and window', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'retro-card-proof-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ledger = path.join(dir, 'retro.jsonl');
  const signal = 'rerun:node check --why="spaces & [brackets]"';
  const date = new Date().toISOString();
  const rows = [session('a', [signal], date), session('b', [signal], date)];
  const original = rows.map(row => JSON.stringify(row)).join('\n') + '\n';
  fs.writeFileSync(ledger, original);
  let command;
  retro.rollup(14, true, { ledger, log() {}, spawn(_bin, argv) {
    command = argv[argv.indexOf('--notes') + 1].match(/VERIFY: (.*)$/)[1];
    return { status: 0, stdout: '' };
  } });
  assert.equal(policy.explainUnsafeCheckCommand(command).sandbox, true, command);
  assert.ok(command.endsWith('--days=14'));
  assert.ok(command.includes(`--signal-hex=${hex(signal)}`));
  assert.equal(retroMain(command.split(' ').slice(2), { read: () => rows, log() {} }), 1);
  assert.equal(fs.readFileSync(ledger, 'utf8'), original);
});
