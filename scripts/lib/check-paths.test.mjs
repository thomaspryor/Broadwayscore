import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';

const require = createRequire(import.meta.url);

test('check-paths loads without filesystem reads or stats beyond loading its source', () => {
  const leaf = require.resolve('./check-paths.js');
  const result = spawnSync(process.execPath, ['-e', `
    const fs = require('fs');
    const read = fs.readFileSync;
    const leaf = ${JSON.stringify(leaf)};
    fs.readFileSync = function(file, ...args) {
      if (file !== leaf) throw new Error('Unexpected file read: ' + file);
      return read.call(this, file, ...args);
    };
    fs.statSync = () => { throw new Error('Unexpected filesystem stat'); };
    const { resolveCheckPaths } = require(leaf);
    if (typeof resolveCheckPaths !== 'function') throw new Error('Missing resolver');
  `], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

test('triage keeps its compatibility exports pointing to the leaf implementation', () => {
  const leaf = require('./check-paths.js');
  const triage = require('./autonomous-triage-core.js');
  for (const name of Object.keys(leaf)) assert.equal(triage[name], leaf[name], name);
});

test('loading dispatch guards does not load autonomous triage', () => {
  const result = spawnSync(process.execPath, ['-e', `
    require(${JSON.stringify(require.resolve('./dispatch-guards.js'))});
    const triage = ${JSON.stringify(require.resolve('./autonomous-triage-core.js'))};
    if (require.cache[triage]) throw new Error('Dispatch loaded autonomous triage');
  `], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

// BRO-5930
test('plain node --test on a .test.ts file stays refused (shape) but carries a verified tsx hint', () => {
  const { explainUnsafeCheckCommand } = require('./check-paths.js');
  const r = explainUnsafeCheckCommand('node --test --test-timeout 60 scripts/lib/x.test.ts');
  assert.equal(r.ok, false);
  assert.equal(r.kind, 'shape');
  assert.match(r.hint, /use: npx tsx --test --test-timeout 60 scripts\/lib\/x\.test\.ts$/);
  assert.equal(explainUnsafeCheckCommand('node --test scripts/lib/x.test.mjs').ok, true);
  assert.equal(explainUnsafeCheckCommand('node --test scripts/lib/x.test.ts.bak').hint, undefined);
});

// BRO-7098: the owner-alert-router "main red" cards carry the failing CI step's own command as VERIFY.
test('the tsc llm-scoring CI step is a safe check form; look-alikes stay refused', () => {
  const { isSafeCheckCommand } = require('./check-paths.js');
  assert.equal(isSafeCheckCommand('npx tsc --noEmit -p scripts/llm-scoring/tsconfig.json'), true);
  // Playwright is not read-only (writes screenshots, hits the prod baseURL), so it stays refused.
  assert.equal(isSafeCheckCommand('npx playwright test --project=chromium'), false);
  assert.equal(isSafeCheckCommand('npx tsc --noEmit -p ../evil/tsconfig.json'), false);
  assert.equal(isSafeCheckCommand('npx tsc --noEmit -p scripts/llm-scoring/tsconfig.json && rm -rf x'), false);
});

// BRO-7622: probes built for a card must be registered, or the gate refuses the
// real check and the recheck falls back to an older broken command (BRO-6794, BRO-6901).
test('registered card probes arm; vacuous thresholds and extra flags do not', () => {
  const { isSafeCheckCommand } = require('./check-paths.js');
  for (const c of [
    'node scripts/check-never-audited-backlog.js --max=100',
    'node scripts/check-never-audited-backlog.js --max=0',
    'node scripts/check-never-audited-backlog.js --max=200',
    'node scripts/audit-imageless-scored-shows.js --check-regional',
  ]) assert.equal(isSafeCheckCommand(c), true, c);
  for (const c of [
    'node scripts/check-never-audited-backlog.js --max=201',
    'node scripts/check-never-audited-backlog.js --max=99999',
    'node scripts/check-never-audited-backlog.js',
    'node scripts/audit-imageless-scored-shows.js',
    'node scripts/audit-imageless-scored-shows.js --check-regional --dry-run',
  ]) assert.equal(isSafeCheckCommand(c), false, c);
});

// BRO-7568: the West End season gate is a filable acceptance check; loose forms are not.
test('audit-we-historical-season.js --season=YYYY-YYYY is a safe check, other forms are not', () => {
  const { isSafeCheckCommand } = require('./check-paths.js');
  assert.equal(isSafeCheckCommand('node scripts/audit-we-historical-season.js --season=2011-2012'), true);
  assert.equal(isSafeCheckCommand('node scripts/audit-we-historical-season.js --season=2011-12'), false);
  assert.equal(isSafeCheckCommand('node scripts/audit-we-historical-season.js --season=2011-2012 --ids=a'), false);
  assert.equal(isSafeCheckCommand('node scripts/audit-we-historical-season.js'), false);
});

test('BRO-6751: the overdue acceptance arms, without admitting weaker or unbounded grades', () => {
  const { isSafeCheckCommand } = require('./check-paths.js');
  const { evaluateVerifiability } = require('./verify-gate.js');
  const command = 'node scripts/slow-market-grade.js --last-year --max-overdue-pct=5';
  assert.equal(isSafeCheckCommand(command), true);
  assert.equal(evaluateVerifiability(`VERIFY: ${command}`).cmd, command);
  for (const refused of [
    'node scripts/slow-market-grade.js --last-year',
    'node scripts/slow-market-grade.js --last-year --max-stale-pct=5',
    'node scripts/slow-market-grade.js --last-year --max-overdue-pct=50',
    'node scripts/slow-market-grade.js --last-year --max-overdue-pct=100',
    'node scripts/slow-market-grade.js --show=one-show --max-overdue-pct=5',
    `${command} --show=one-show`,
    `${command} --max-overdue-pct=100`,
    `${command} --write`,
    `${command} && echo passed`,
    `${command}; echo passed`,
  ]) assert.equal(isSafeCheckCommand(refused), false, refused);
});

test('BRO-6751: a corrected VERIFY supersedes the phantom in the nightly selector', () => {
  const { selectRecheckTargets } = require('./autonomous-recheck-core.js');
  const phantom = 'node --test scripts/verify-bro-6751-cadence.test.mjs';
  const command = 'node scripts/slow-market-grade.js --last-year --max-overdue-pct=5';
  const card = {
    id: 'BRO-6751', status: 'Paused',
    notes: `RECHECK-AFTER: 2026-11-20\n\n## Acceptance criteria\n\`${phantom}\` passes`,
    comments: ['VERIFY: retracted', `VERIFY: ${command}`],
    commentRecords: [
      { body: 'VERIFY: retracted', createdAt: '2026-11-28T16:21:00Z' },
      { body: `VERIFY: ${command}`, createdAt: '2026-11-28T16:22:00Z' },
    ],
  };
  // Retire a captured dispatch snapshot explicitly; retain the existing
  // coverage policy rather than weakening it to replace this one bad path.
  for (const launchEntries of [[], [{
    event: 'launch', linearId: card.id, verifyCmd: phantom,
    ts: '2026-11-01T13:35:00Z',
  }]]) {
    const [target] = selectRecheckTargets({
      doneCards: [card], launchEntries, now: Date.parse('2026-11-28T17:00:00Z'),
    });
    assert.equal(target.verifyCmd, command);
    assert.equal(target.reason, null);
    assert.equal(target.skip, null);
  }
});

test('BRO-7167: named-show --check-gaps arms; selector words, extra flags and chaining stay refused', () => {
  const { isSafeCheckCommand } = require('./check-paths.js');
  const command = 'node scripts/slow-market-grade.js --show=wanted-2022,a-few-good-men-2026 --check-gaps';
  assert.equal(isSafeCheckCommand(command), true);
  assert.equal(isSafeCheckCommand('node scripts/slow-market-grade.js --show=wanted-2022 --check-gaps'), true);
  for (const refused of [
    'node scripts/slow-market-grade.js --show=all --check-gaps',
    'node scripts/slow-market-grade.js --show=wanted-2022,none --check-gaps',
    'node scripts/slow-market-grade.js --show= --check-gaps',
    'node scripts/slow-market-grade.js --show=wanted-2022, --check-gaps',
    'node scripts/slow-market-grade.js --show=Wanted_2022 --check-gaps',
    'node scripts/slow-market-grade.js --check-gaps --show=wanted-2022',
    'node scripts/slow-market-grade.js --show=wanted-2022 --check-gaps --json',
    'node scripts/slow-market-grade.js --show=wanted-2022 --check',
    'node scripts/slow-market-grade.js --show=wanted-2022 --opened-from=2026-01-01 --opened-to=2026-02-01 --check-gaps',
    `${command} && echo passed`,
    `${command}; echo passed`,
  ]) assert.equal(isSafeCheckCommand(refused), false, refused);
  // The shared id grammar still holds for verify-data-backfill.
  assert.equal(isSafeCheckCommand('node scripts/lib/verify-data-backfill.js --show=a-b,c-d --images'), true);
  assert.equal(isSafeCheckCommand('node scripts/lib/verify-data-backfill.js --show=a-b,every'), false);
});

test('BRO-8240: the safe-form guidance steers single-show cards to slow-market-grade --show, not the date window', () => {
  const { SAFE_CHECK_DESCRIPTION } = require('./check-paths.js');
  assert.match(SAFE_CHECK_DESCRIPTION, /--opened-from=YYYY-MM-DD[^`]*`[^`]*NEVER for a card about one show[^`]*use --show=ID/);
});

test('BRO-8555: the window --check-fails grade arms (finished weekly audit cards); extra flags and chaining stay refused', () => {
  const { isSafeCheckCommand } = require('./check-paths.js');
  const command = 'node scripts/slow-market-grade.js --opened-from=2026-11-22 --opened-to=2026-11-28 --check-fails';
  assert.equal(isSafeCheckCommand(command), true);
  assert.equal(isSafeCheckCommand('node scripts/slow-market-grade.js --opened-from=2026-11-22 --opened-to=2026-11-28 --check-gaps'), true);
  for (const refused of [
    'node scripts/slow-market-grade.js --opened-from=2026-11-22 --opened-to=2026-11-28 --check-fails --json',
    'node scripts/slow-market-grade.js --opened-from=2026-11-22 --opened-to=2026-11-28 --check-other',
    'node scripts/slow-market-grade.js --check-fails',
    `${command} && echo passed`,
  ]) assert.equal(isSafeCheckCommand(refused), false, refused);
});

test('BRO-8763: the press-night verdict arms as an exact read-only form, nothing wider', () => {
  const { isSafeCheckCommand } = require('./check-paths.js');
  const { evaluateVerifiability } = require('./verify-gate.js');
  const command = 'node scripts/press-night-record.js --show=imitation-of-life-off-broadway-2026 --night=2026-12-03 --check';
  assert.equal(isSafeCheckCommand(command), true);
  assert.equal(evaluateVerifiability(`VERIFY: ${command}`).cmd, command);
  for (const refused of [
    'node scripts/press-night-record.js --show=imitation-of-life-off-broadway-2026 --night=2026-12-03',
    'node scripts/press-night-record.js --show=imitation-of-life-off-broadway-2026 --night=2026-12-03 --probe',
    'node scripts/press-night-record.js --show=imitation-of-life-off-broadway-2026 --night=2026-12-03 --finalize',
    'node scripts/press-night-record.js --show=imitation-of-life-off-broadway-2026 --check',
    'node scripts/press-night-record.js --show=all --night=2026-12-03 --check',
    'node scripts/press-night-record.js --show=a,b --night=2026-12-03 --check',
    `${command} --dir=/tmp`,
    `${command} --base=https://example.com`,
    `${command} && echo passed`,
  ]) assert.equal(isSafeCheckCommand(refused), false, refused);
});

test('BRO-9642 inbox and city hub checks accept only their narrow forms', () => {
  const { isSafeCheckCommand } = require('./check-paths.js');
  const inbox = 'node scripts/lib/inbox-review-resolution.js --key=problem-123';
  const city = 'node scripts/city-hub-weekly-audit.js --city=new-york --no-llm --dry-run --open';
  for (const cmd of [inbox, city]) assert.equal(isSafeCheckCommand(cmd), true, cmd);
  for (const cmd of [inbox + ' --write', inbox + '; echo ok', inbox.replace('problem-123', '../x'), inbox.replace('problem-123', 'Problem'), city + ' --write', city + '; echo ok', city.replace('new-york', '../x'), city.replace('new-york', 'New-york'), city.replace(' --open', '')]) assert.equal(isSafeCheckCommand(cmd), false, cmd);
});
