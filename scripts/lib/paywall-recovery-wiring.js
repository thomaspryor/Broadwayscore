'use strict';
/**
 * paywall-recovery-wiring.js (BRO-7143): class guard for "a paywalled-outlet recovery
 * script exists but nothing ever runs it". Pure over the checkout on disk.
 *
 * Every scripts/recover-<name>-browser.js must have a scheduled caller:
 *   - <name> is a key of browser-outlet-adapters ADAPTERS, so the gap-recovery driver
 *     (run by the gap-recovery-nightly launchd job) drives it, AND
 *   - the adapter is nightly-on, OR carries a recorded decision (a comment naming a
 *     BRO card or a date, saying it is off) so "off" is a measured choice, not a gap.
 * The chain launchd plist -> gap-recovery-nightly.js -> gap-recovery-driver.js ->
 * adapterUsable() is checked too, so removing a link fails here.
 * Scripts with no adapter and no scheduled caller must be listed in KNOWN_UNSCHEDULED
 * with a card id; the entry goes stale (and fails) once something does schedule it.
 */
const fs = require('fs');
const path = require('path');

const KNOWN_UNSCHEDULED = Object.freeze({
  'recover-pending-subscriber-browser.js': 'BRO-7143: _pending stub drain (BRO-8195) has no scheduled caller yet',
});

function read(root, rel) { try { return fs.readFileSync(path.join(root, rel), 'utf8'); } catch { return null; } }

function listFiles(root, rel, re) {
  try { return fs.readdirSync(path.join(root, rel)).filter((f) => re.test(f)); } catch { return []; }
}

/** Source of one ADAPTERS entry: from `<key>: Object.freeze({` to the next sibling key. */
function adapterBlock(src, key) {
  const m = new RegExp(`^  ${key}: Object\\.freeze\\(\\{`, 'm').exec(src);
  if (!m) return null;
  const rest = src.slice(m.index + m[0].length);
  const next = /^  [A-Za-z0-9_]+: Object\.freeze\(\{/m.exec(rest);
  return next ? rest.slice(0, next.index) : rest;
}

function check({ root = path.join(__dirname, '..', '..') } = {}) {
  const problems = [];
  const adapters = read(root, 'scripts/lib/browser-outlet-adapters.js') || '';
  const nightly = read(root, 'scripts/gap-recovery-nightly.js') || '';
  const driver = read(root, 'scripts/gap-recovery-driver.js') || '';
  const plist = read(root, 'scripts/launchd/com.broadwayscore.gap-recovery-nightly.plist') || '';

  if (!/gap-recovery-nightly\.js/.test(plist)) problems.push('launchd gap-recovery-nightly.plist does not run scripts/gap-recovery-nightly.js');
  if (!/gap-recovery-driver\.js/.test(nightly)) problems.push('gap-recovery-nightly.js does not spawn gap-recovery-driver.js');
  if (!/adapterUsable|adapterFor/.test(driver)) problems.push('gap-recovery-driver.js no longer consults browser-outlet-adapters');

  // Comment lines (yaml/shell #, xml <!-- -->) never count as a caller.
  const code = (t) => String(t || '').split('\n').filter((l) => !/^\s*(#|<!--|\/\/)/.test(l)).map((l) => l.replace(/\s#.*$/, '')).join('\n');
  const schedulers = code([
    ...listFiles(root, 'scripts/launchd', /\.plist$/).map((f) => read(root, `scripts/launchd/${f}`)),
    ...listFiles(root, '.github/workflows', /\.ya?ml$/).map((f) => read(root, `.github/workflows/${f}`)),
    nightly,
  ].join('\n'));

  const scripts = listFiles(root, 'scripts', /^recover-.+-browser\.js$/);
  const checked = [];
  for (const file of scripts) {
    const name = file.replace(/^recover-/, '').replace(/-browser\.js$/, '');
    const block = adapterBlock(adapters, name);
    const scheduled = schedulers.includes(file);
    if (block) {
      const lines = block.split('\n');
      const off = lines.some((l) => !/^\s*\/\//.test(l) && /nightly:\s*false/.test(l));
      // One comment line must carry both the reference (card or date) and the word "off".
      const decided = lines.some((l) => /^\s*\/\//.test(l) && /(BRO-\d+|\d{4}-\d{2}-\d{2})/.test(l) && /\b(off|stays off)\b/i.test(l));
      if (off && !decided) problems.push(`${file}: adapter "${name}" is nightly:false with no recorded decision (comment with a BRO card or date saying why it is off)`);
      checked.push({ file, via: off ? 'adapter(nightly-off, decided)' : 'adapter(nightly)' });
    } else if (scheduled) {
      checked.push({ file, via: 'scheduled-caller' });
    } else if (KNOWN_UNSCHEDULED[file]) {
      checked.push({ file, via: `known-unscheduled (${KNOWN_UNSCHEDULED[file]})` });
    } else {
      problems.push(`${file}: no ADAPTERS entry "${name}", no launchd/workflow caller, not in KNOWN_UNSCHEDULED (stuck paywalled stubs pile up)`);
    }
  }
  for (const file of Object.keys(KNOWN_UNSCHEDULED)) {
    if (!scripts.includes(file)) problems.push(`KNOWN_UNSCHEDULED lists ${file} but the script is gone: remove the entry`);
    else if (schedulers.includes(file) || adapterBlock(adapters, file.replace(/^recover-/, '').replace(/-browser\.js$/, ''))) {
      problems.push(`KNOWN_UNSCHEDULED lists ${file} but it now has a scheduled caller: remove the entry`);
    }
  }
  return { ok: problems.length === 0, problems, checked };
}

module.exports = { check, adapterBlock, KNOWN_UNSCHEDULED };
