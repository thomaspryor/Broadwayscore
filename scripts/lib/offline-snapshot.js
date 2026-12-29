'use strict';

// BRO-10234. Two separate processes. The trusted host checks the sealed export,
// passes only the application subset to the networkless database and verifies
// the count receipt. The database never receives the R2 or Supabase settings.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { checkArchive } = require('./hosted-snapshot');

function check(ok) { if (!ok) throw new Error('incomplete rehearsal'); }
const digest = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const write = (file, data) => fs.writeFileSync(file, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
const stages = ['startup', 'roles', 'schema', 'grants', 'exported diary', 'synthetic access', 'identities',
  'rows', 'sequences', 'media', 'permissions', 'triggers', 'final access', 'shutdown'];

// The outer count receipt lives outside the read-only mount.
async function stage(env) {
  const work = path.join(env.RUNNER_TEMP, 'drill');
  const dir = path.join(work, 'supabase/data');
  const dest = path.join(work, 'replay');
  check(env.GITHUB_EVENT_NAME === 'workflow_dispatch' && env.GITHUB_REF === 'refs/heads/main' &&
    env.GITHUB_ACTIONS === 'true' && env.HOSTED_TARGET.startsWith('offline:'));
  const selector = env.HOSTED_TARGET.replace(/^offline:/, 'snapshot:');
  const { plan, photos, counts, settingsCount, pre, post } = await checkArchive({ dir, env, selector });
  fs.mkdirSync(dest, { mode: 0o700 });
  // Application rows can contain personal data. Keep them within this runner
  // and the read-only mount. Preserve cents and int8 values in original NDJSON.
  const tables = plan.tables.map(({ name, rows }) => {
    check(/^[a-z][a-z0-9_]+$/.test(name) && name !== 'money_welcome_kick_config');
    fs.copyFileSync(path.join(dir, 'tables', name + '.ndjson'), path.join(dest, name + '.ndjson'));
    return { name, count: rows.length };
  });
  check(tables.length + 1 === counts.tables);
  const ids = plan.users.map(user => user.id);
  const images = photos.map(({ file, rel, linked }, i) => {
    const [bucket, ...parts] = rel.split('/');
    const name = parts.map(decodeURIComponent).join('/');
    fs.copyFileSync(file, path.join(dest, i + '.jpg'));
    return { bucket, name, linked, hash: digest(file) };
  });
  write(path.join(dest, 'input.json'), { tables, counts, ids, images, pre, post });
  const expected = [ids.length, tables.length, tables.reduce((n, t) => n + t.count, 0), images.length,
    images.filter(photo => !photo.linked).length, counts.policies, counts.triggers, counts.functions];
  write(path.join(work, 'expected.json'), { expected, settingsCount });
}

// The public run log may contain count labels or a fixed failure stage only.
function report(work, status) {
  const { expected, settingsCount } = read(path.join(work, 'expected.json'));
  const file = path.join(work, 'result');
  check(fs.statSync(file).size <= 256);
  const result = read(file);
  if (stages.includes(result?.failed)) {
    console.error('Offline database check stopped at ' + result.failed);
    check(false);
  }
  check(status === '0' && Number.isSafeInteger(settingsCount) && expected.length === 8 &&
    expected.every(n => Number.isSafeInteger(n) && n >= 0) && isDeepStrictEqual(result, expected));
  const [accounts, tables, rows, media, unlinked, policies, triggers, functions] = expected;
  console.log('In-memory PostgreSQL compatibility only. ' + accounts + ' account IDs, ' + tables +
    ' application tables, ' + rows + ' rows compared. Private integration settings excluded.');
  console.log(media + ' image files compared byte for byte, ' + unlinked + ' unlinked. ' +
    policies + ' policies, ' + triggers + ' triggers and ' + functions + ' functions reconstructed.');
  console.log('Anonymous access checked on all diary paths before extra restrictions. Owner, unrelated and anonymous reads checked afterward. ' +
    settingsCount + ' sign-in settings inventoried. No hosted sign-in, uploads or external calls tested.');
}

module.exports = { stage, report };
if (require.main === module) {
  (async () => {
    if (process.argv[2] === 'stage') return stage(process.env);
    check(process.argv[2] === 'report');
    report(path.join(process.env.RUNNER_TEMP, 'drill'), process.argv[3]);
  })().catch(() => { console.error('Offline compatibility check failed.'); process.exitCode = 1; });
}
