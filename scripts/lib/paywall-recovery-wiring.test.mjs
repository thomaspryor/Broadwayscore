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
  w('scripts/gap-recovery-nightly.js', "spawn('gap-recovery-driver.js')");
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
test('stale KNOWN_UNSCHEDULED entry fails once the script is gone', () => {
  assert.ok(Object.keys(KNOWN_UNSCHEDULED).length > 0);
  const root = fixture();
  fs.unlinkSync(path.join(root, 'scripts/recover-pending-subscriber-browser.js'));
  assert.match(check({ root }).problems.join('\n'), /script is gone/);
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
