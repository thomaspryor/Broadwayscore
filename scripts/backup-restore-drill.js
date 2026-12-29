#!/usr/bin/env node
// BRO-5963: helpers for backup-restore-drill.yml. Prints names and counts only.
//   pick <weekly|daily> <listing-file>   print the newest complete set's R2 prefix
//   supabase <unpacked-dir> [outer-manifest]   recount the export against its manifest
//   hosted <unpacked-dir> snapshot:<daily-prefix>:<sha256>   explicit whole-snapshot rehearsal
//   hosted <unpacked-dir> <branch-ref>   import into a temporary branch, then prove a repeat is refused
'use strict';

// Only inspect the drill's own unpacked archive. Keep paths, records and
// parser errors out of logs, even if this command is run without redirection.
const argv = process.argv.slice(2);
if (argv[0] === 'plan') {
  let accepted = false;
  try {
    const path = require('node:path');
    const realpath = require('node:fs').realpathSync;
    const temp = process.env.RUNNER_TEMP;
    if (argv.length === 1 && temp && path.isAbsolute(temp)) {
      const dir = path.join(realpath(temp), 'drill', 'supabase', 'data');
      if (realpath(dir) === dir) {
        const { prepareRestore } = require('./lib/supabase-restore-plan');
        const plan = prepareRestore({ dir, includeAuth: true, skipConfig: false });
        accepted = plan.external.size === 0;
      }
    }
  } catch {
    // Unreadable data and unsupported exports both need follow-up.
  }
  if (!accepted) console.error('Offline import plan unconfirmed.');
  process.exit(accepted ? 0 : 1);
}

const fs = require('fs');
const { hasHelpFlag } = require('./lib/cli-help.js');
const drill = require('./lib/backup-drill');

if (hasHelpFlag(argv) || !argv.length) {
  console.log('Usage: node scripts/backup-restore-drill.js pick <weekly|daily> <listing-file>\n       node scripts/backup-restore-drill.js supabase <dir> [outer-manifest]\n       node scripts/backup-restore-drill.js plan   (offline advisory for RUNNER_TEMP/drill/supabase/data)\n       node scripts/backup-restore-drill.js hosted <dir> <branch-ref|snapshot:daily/YYYY-MM-DD/run-ID-ATTEMPT:sha256>');
  process.exit(hasHelpFlag(argv) ? 0 : 2);
}

// BRO-9944. The importer itself prints table names and counts only.
// secret-optional: SUPABASE_PROJECT_REF only the hosted command reads it, and it stops without it
// secret-optional: SUPABASE_ACCESS_TOKEN only the hosted command reads it, and the API refuses without it
async function hosted(dir, target) {
  if (target?.startsWith('snapshot:')) {
    const { runSnapshot } = require('./lib/hosted-snapshot');
    return runSnapshot({ dir, selector: target });
  }
  const { spawnSync } = require('node:child_process');
  const prod = process.env.SUPABASE_PROJECT_REF?.trim();
  if (!prod) throw new Error('SUPABASE_PROJECT_REF is not set');
  const get = async (p) => {
    const res = await fetch('https://api.supabase.com/v1/projects/' + p, {
      headers: { Authorization: 'Bearer ' + process.env.SUPABASE_ACCESS_TOKEN }, signal: AbortSignal.timeout(60000),
    });
    if (!res.ok) throw new Error(`Supabase API HTTP ${res.status}`);
    return res.json();
  };
  const branches = await get(`${prod}/branches`);
  const problem = drill.hostedTargetProblem(target, prod, branches);
  if (problem) throw new Error(`refusing hosted import: ${problem}`);
  if (branches.some(b => b.project_ref === target && b.name.startsWith('restore-drill-snapshot-'))) {
    throw new Error('reserved for the pinned snapshot command');
  }
  const key = (await get(`${target}/api-keys?reveal=true`)).find((k) => k.name === 'service_role')?.api_key;
  if (!key) throw new Error('no service key for the target branch');
  if (process.env.GITHUB_ACTIONS) console.log(`::add-mask::${key}`);
  const run = () => spawnSync(process.execPath, [require('node:path').join(__dirname, 'supabase-backup-restore.js'), dir,
    '--target-url', `https://${target}.supabase.co`, '--include-auth', '--skip-kick-config', '--apply'],
  { encoding: 'utf8', timeout: 20 * 60000, env: { PATH: process.env.PATH, SUPABASE_PROJECT_REF: prod, RESTORE_SERVICE_ROLE_KEY: key } });
  const started = Date.now();
  const first = run();
  console.log(first.stdout + first.stderr);
  if (first.status !== 0) throw new Error('hosted import failed; discard the branch');
  console.log(`hosted import finished in ${Math.round((Date.now() - started) / 1000)}s`);
  const again = run();
  if (again.status !== 1 || !/must be empty on a fresh target/.test(again.stderr) || /Partial writes/.test(again.stderr)) {
    throw new Error(`a repeat import was not refused before writing (exit ${again.status}): ${again.stderr}`);
  }
  console.log('repeat import refused with no writes');
}

if (argv[0] === 'hosted') {
  hosted(argv[1], argv[2]).catch((e) => { console.error('restore drill failed:', e.message); process.exitCode = 1; });
} else try {
  const [cmd, a, b] = argv;
  if (cmd === 'pick') {
    const set = drill.pickLatestSet(a, fs.readFileSync(b, 'utf8'));
    console.log(set.prefix);
  } else if (cmd === 'supabase') {
    const { counts, problems } = drill.recountExport(a, b);
    for (const [k, v] of Object.entries(counts)) console.log(`${k}: ${v} rows`);
    if (problems.length) { console.error('RESTORE DRILL MISMATCH:\n' + problems.join('\n')); process.exit(1); }
    console.log(`OK: ${Object.keys(counts).length} datasets match the manifest`);
  } else { console.error(`unknown command: ${cmd}`); process.exit(2); }
} catch (e) { console.error('restore drill failed:', e.message); process.exit(1); }
