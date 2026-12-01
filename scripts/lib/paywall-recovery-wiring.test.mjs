import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const req = createRequire(import.meta.url);
const { check, KNOWN_UNSCHEDULED } = req('./paywall-recovery-wiring.js');
const { makeTmpDir } = req('./tmpdir-for-tests.js');

function fixture(over = {}) {
  const root = makeTmpDir(after, 'pwrw-');
  const w = (rel, s) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), s); };
  w('scripts/launchd/com.broadwayscore.gap-recovery-nightly.plist', 'node scripts/gap-recovery-nightly.js');
  w('scripts/gap-recovery-nightly.js', "spawn('gap-recovery-driver.js'); spawn('recover-pending-subscriber-browser.js')");
  w('scripts/gap-recovery-driver.js', 'adapterUsable');
  w('scripts/lib/browser-outlet-adapters.js', over.adapters ?? `const ADAPTERS = Object.freeze({\n  wsj: Object.freeze({\n    // BRO-1 2026-11-21: 25%. Off for the nightly.\n    nightly: false,\n  }),\n  nyt: Object.freeze({\n    nightly: true,\n  }),\n});`);
  w('scripts/recover-wsj-browser.js', '');
  w('scripts/recover-nyt-browser.js', '');
  w('scripts/recover-pending-subscriber-browser.js', '');
  for (const f of over.extra || []) w(`scripts/${f}`, '');
  return root;
}

test('wired fixture passes', () => assert.deepEqual(check({ root: fixture() }).problems, []));
test('script with no adapter and no caller fails', () => {
  const r = check({ root: fixture({ extra: ['recover-ghost-browser.js'] }) });
  assert.match(r.problems.join('\n'), /recover-ghost-browser\.js: no ADAPTERS entry/);
});
test('nightly:false without a recorded decision fails', () => {
  const r = check({ root: fixture({ adapters: 'const A = Object.freeze({\n  wsj: Object.freeze({\n    nightly: false,\n  }),\n  nyt: Object.freeze({\n    nightly: true,\n  }),\n});' }) });
  assert.match(r.problems.join('\n'), /wsj.*no recorded decision/);
});
test('broken launchd link fails', () => {
  const root = fixture();
  fs.writeFileSync(path.join(root, 'scripts/launchd/com.broadwayscore.gap-recovery-nightly.plist'), 'nothing');
  assert.match(check({ root }).problems.join('\n'), /does not run scripts\/gap-recovery-nightly/);
});
test('stale KNOWN_UNSCHEDULED entry fails once the script is gone or scheduled', () => {
  const gone = fixture();
  fs.unlinkSync(path.join(gone, 'scripts/recover-pending-subscriber-browser.js'));
  const stale = Object.freeze({ ...KNOWN_UNSCHEDULED, 'recover-pending-subscriber-browser.js': 'x' });
  assert.match(check({ root: gone, known: stale }).problems.join('\n'), /script is gone/);
  const sched = fixture();
  fs.writeFileSync(path.join(sched, 'scripts/gap-recovery-nightly.js'), "spawn('gap-recovery-driver.js'); spawn('recover-pending-subscriber-browser.js')");
  assert.match(check({ root: sched, known: stale }).problems.join('\n'), /now has a scheduled caller/);
});
test('BRO-8580: pending subscriber drain is scheduled by the real nightly and is not exempted', () => {
  assert.equal(KNOWN_UNSCHEDULED['recover-pending-subscriber-browser.js'], undefined);
  const nightly = fs.readFileSync(path.join(import.meta.dirname, '..', 'gap-recovery-nightly.js'), 'utf8');
  assert.match(nightly.split('\n').filter((l) => !/^\s*(\*|\/\/)/.test(l)).join('\n'), /recover-pending-subscriber-browser\.js/);
  const r = check();
  assert.ok(r.checked.some((c) => c.file === 'recover-pending-subscriber-browser.js' && c.via === 'scheduled-caller'), JSON.stringify(r.checked));
});
test('BRO-8580: pending drain skips its own lock only under the nightly parent pid', () => {
  const { parentHoldsRunLock } = req('../recover-pending-subscriber-browser.js');
  assert.equal(parentHoldsRunLock({ GAP_RECOVERY_RUN_LOCK_PARENT: '42' }, 42), true);
  assert.equal(parentHoldsRunLock({ GAP_RECOVERY_RUN_LOCK_PARENT: '42' }, 43), false);
  assert.equal(parentHoldsRunLock({}, 42), false);
});
test('real repo is wired', () => assert.deepEqual(check().problems, []));
test('script with no adapter but named in a launchd plist counts as scheduled', () => {
  const root = fixture({ extra: ['recover-ghost-browser.js'] });
  fs.writeFileSync(path.join(root, 'scripts/launchd/com.x.plist'), '<string>node scripts/recover-ghost-browser.js</string>');
  assert.deepEqual(check({ root }).problems, []);
});
test('a name only in a comment does not count as scheduled', () => {
  const root = fixture({ extra: ['recover-ghost-browser.js'] });
  fs.writeFileSync(path.join(root, 'scripts/launchd/com.x.plist'), '<!-- recover-ghost-browser.js -->');
  assert.match(check({ root }).problems.join('\n'), /recover-ghost-browser\.js: no ADAPTERS entry/);
});
test('card and "off" in different comment lines is not a decision', () => {
  const adapters = 'const A = Object.freeze({\n  wsj: Object.freeze({\n    // BRO-1 pilot numbers\n    // turn it off\n    nightly: false,\n  }),\n  nyt: Object.freeze({\n    nightly: true,\n  }),\n});';
  assert.match(check({ root: fixture({ adapters }) }).problems.join('\n'), /wsj.*no recorded decision/);
});

// Ship-check finding: a JSDoc ` * ` header line naming a script must not count as a scheduler caller.
test('JSDoc comment line naming the script is not a caller', () => {
  const root = fixture();
  fs.writeFileSync(path.join(root, 'scripts/gap-recovery-nightly.js'), "/**\n * 4b. recover-pending-subscriber-browser.js\n */\nspawn('gap-recovery-driver.js')");
  assert.match(check({ root }).problems.join('\n'), /recover-pending-subscriber-browser\.js/);
});
