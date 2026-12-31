/** BRO-10189: the real checkout-core-data and push-core-data steps, run against a local bare repo while another writer pushes. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const yaml = createRequire(import.meta.url)('js-yaml');
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const steps = (name) => yaml.load(fs.readFileSync(path.join(ROOT, `.github/actions/${name}/action.yml`), 'utf8')).runs.steps;
const PUSH = steps('push-core-data').filter((s) => s.run).map((s) => s.run);
const SNAPSHOT = steps('checkout-core-data').map((s) => s.run || '').join('\n').match(/^rm -rf \/tmp\/core-data-snapshot[\s\S]*?^done$/m)[0];
const URL_RE = /https:\/\/x-access-token:\$\{CORE_DATA_TOKEN\}@github\.com\/thomaspryor\/broadway-scorecard-data\.git/g;

const row = (id, critic, score = 70) => ({ showId: id, outletId: 'variety', outlet: 'Variety', criticName: critic, url: `https://variety.com/${id}/${critic}`, assignedScore: score });
const doc = (rows) => ({ _meta: { lastUpdated: '2026-12-30T00:00:00Z' }, reviews: rows });
const text = (d) => `${JSON.stringify(d, null, 2)}\n`;

/** One job on its own fake /tmp, plus a second writer cloned from the same repo. */
function job(start) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcd-race-'));
  const tmp = path.join(dir, 'tmp');
  const ws = path.join(dir, 'ws');
  const bare = path.join(dir, 'data.git');
  const env = { ...process.env, GITHUB_WORKSPACE: ROOT, RUNNER_TEMP: tmp, CORE_DATA_TOKEN: 'x', COMMIT_MSG: 'data', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  const git = (cwd, ...a) => execFileSync('git', a, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const sh = (script, cwd) => {
    const r = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', `sleep() { :; }\n${script.replaceAll('/tmp/', `${tmp}/`).replace(URL_RE, bare)}`], { cwd, env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return r.stdout + r.stderr;
  };
  for (const d of [tmp, path.join(ws, 'data')]) fs.mkdirSync(d, { recursive: true });
  git(dir, 'init', '-q', '--bare', '-b', 'main', bare);
  git(dir, 'clone', '-q', bare, 'other');
  const other = (d, more = {}) => {
    git(path.join(dir, 'other'), 'pull', '-q', '--rebase', 'origin', 'main');
    fs.writeFileSync(path.join(dir, 'other/reviews.json'), text(d(JSON.parse(fs.readFileSync(path.join(dir, 'other/reviews.json'), 'utf8')).reviews)));
    for (const [f, body] of Object.entries(more)) fs.writeFileSync(path.join(dir, 'other', f), text(body));
    git(path.join(dir, 'other'), 'add', '-A');
    git(path.join(dir, 'other'), 'commit', '-qm', 'other', '--allow-empty');
    git(path.join(dir, 'other'), 'push', '-q', 'origin', 'HEAD:main');
  };
  fs.writeFileSync(path.join(dir, 'other/reviews.json'), text(start));
  fs.writeFileSync(path.join(dir, 'other/shows.json'), text({ shows: ['a', 'z', 'rent', 'one', 'two', 'other', 'late'].map((id) => ({ id })) }));
  git(path.join(dir, 'other'), 'add', '-A');
  git(path.join(dir, 'other'), 'commit', '-qm', 'start');
  git(path.join(dir, 'other'), 'push', '-q', 'origin', 'HEAD:main');
  return {
    tmp,
    other,
    checkout() {
      fs.rmSync(path.join(tmp, 'core-data-checkout'), { recursive: true, force: true });
      git(dir, 'clone', '-q', '--depth', '1', `file://${bare}`, path.join(tmp, 'core-data-checkout'));
      for (const f of fs.readdirSync(path.join(tmp, 'core-data-checkout')).filter((n) => n.endsWith('.json'))) fs.copyFileSync(path.join(tmp, 'core-data-checkout', f), path.join(ws, 'data', f));
      sh(SNAPSHOT, ws);
    },
    write: (rows) => fs.writeFileSync(path.join(ws, 'data/reviews.json'), text(doc(rows))),
    editFile: (f, d) => fs.writeFileSync(path.join(ws, 'data', f), text(d(JSON.parse(fs.readFileSync(path.join(ws, 'data', f), 'utf8'))))),
    edit: (d) => fs.writeFileSync(path.join(ws, 'data/reviews.json'), text(doc(d(JSON.parse(fs.readFileSync(path.join(ws, 'data/reviews.json'), 'utf8')).reviews)))),
    push: () => PUSH.slice(1).map((s, i) => sh(s, i === 0 ? ws : path.join(tmp, 'core-data-checkout'))).join('\n'),
    file: (f) => JSON.parse(git(dir, '--git-dir', bare, 'show', `main:${f}`)),
    live: () => JSON.parse(git(dir, '--git-dir', bare, 'show', 'main:reviews.json')).reviews.map((r) => `${r.showId}/${r.criticName}=${r.assignedScore}`).sort(),
    end: () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }),
  };
}

const A = row('a', 'x');
const Z = row('z', 'x');

test('the real save step keeps both writers\' rows when another job pushes first', () => {
  const j = job(doc([A, Z]));
  try {
    j.checkout();
    j.write([A, row('rent', 'p'), row('rent', 'q'), Z]);
    j.other((rows) => doc([rows[0], row('other', 'p'), rows[1]]));
    assert.match(j.push(), /attempt 2/, 'the race must really happen');
    assert.deepEqual(j.live(), ['a/x=70', 'other/p=70', 'rent/p=70', 'rent/q=70', 'z/x=70']);
  } finally { j.end(); }
});

test('two saves in one job, each losing a race: nothing from any writer is lost or undone', () => {
  const j = job(doc([A, Z]));
  try {
    j.checkout();
    j.write([A, row('one', 'p'), Z]);
    j.other((rows) => doc([rows[0], row('other', 'p'), rows[1]]));
    j.push();
    j.edit((rows) => rows.concat(row('two', 'p')));
    j.other((rows) => doc(rows.map((r) => (r.showId === 'one' ? { ...r, assignedScore: 90 } : r)).concat(row('late', 'p'))));
    j.push();
    assert.deepEqual(j.live(), ['a/x=70', 'late/p=70', 'one/p=90', 'other/p=70', 'two/p=70', 'z/x=70']);
  } finally { j.end(); }
});

test('two saves in one job, nothing changed for the second: the other writer\'s row stays', () => {
  const j = job(doc([A, Z]));
  try {
    j.checkout();
    j.write([A, row('one', 'p'), Z]);
    j.other((rows) => doc([rows[0], row('other', 'p'), rows[1]]));
    j.push();
    assert.match(j.push(), /skipped \(unchanged\): reviews\.json/);
    assert.deepEqual(j.live(), ['a/x=70', 'one/p=70', 'other/p=70', 'z/x=70']);
  } finally { j.end(); }
});

test('two saves in one job, the file edited again and no second race: the other writer\'s row and edit stay', () => {
  const j = job(doc([A, Z]));
  try {
    j.checkout();
    j.write([A, row('one', 'p'), Z]);
    j.other((rows) => doc([{ ...rows[0], assignedScore: 95 }, row('other', 'p'), rows[1]]));
    j.push();
    j.edit((rows) => rows.concat(row('two', 'p')));
    j.push();
    assert.deepEqual(j.live(), ['a/x=95', 'one/p=70', 'other/p=70', 'two/p=70', 'z/x=70']);
  } finally { j.end(); }
});

test('a file first edited after a merged save keeps what the other writer put in it', () => {
  const j = job(doc([A, Z]));
  try {
    j.checkout();
    j.write([A, row('one', 'p'), Z]);
    j.other((rows) => doc(rows), { 'shows.json': { shows: [...j.file('shows.json').shows, { id: 'theirs-new' }] } });
    j.push();
    j.editFile('shows.json', (d) => ({ shows: [...d.shows, { id: 'ours-new' }] }));
    j.push();
    assert.deepEqual(j.file('shows.json').shows.map((s) => s.id).filter((id) => id.endsWith('-new')), ['theirs-new', 'ours-new']);
  } finally { j.end(); }
});

test('a file the job edited but did not send is not overwritten by the refresh', () => {
  const j = job(doc([A, Z]));
  try {
    j.other((rows) => doc(rows), { 'commercial-pending-review.json': { v: 1 } });
    j.checkout();
    j.write([A, row('one', 'p'), Z]);
    j.editFile('commercial-pending-review.json', () => ({ v: 2 }));
    j.other((rows) => doc(rows), { 'commercial-pending-review.json': { v: 3 } });
    j.push();
    j.editFile('commercial-pending-review.json', (d) => { assert.equal(d.v, 2); return d; });
  } finally { j.end(); }
});

test('audience scores this job never changed are never put back to an older value', () => {
  const j = job(doc([A, Z]));
  const buzz = (n) => ({ shows: { a: { title: `t${n}`, sources: {} } } });
  try {
    j.other((rows) => doc(rows), { 'audience-buzz.json': buzz(1) });
    j.checkout();
    j.write([A, row('one', 'p'), Z]);
    j.other((rows) => doc([rows[0], row('other', 'p'), rows[1]]), { 'audience-buzz.json': buzz(2) });
    j.push();
    j.edit((rows) => rows.concat(row('two', 'p')));
    j.other((rows) => doc(rows.concat(row('late', 'p'))), { 'audience-buzz.json': buzz(3) });
    j.push();
    assert.equal(j.file('audience-buzz.json').shows.a.title, 't3');
    assert.deepEqual(j.live(), ['a/x=70', 'late/p=70', 'one/p=70', 'other/p=70', 'two/p=70', 'z/x=70']);
  } finally { j.end(); }
});

test('a new checkout forgets what an earlier job on the same machine pushed', () => {
  const j = job(doc([A, Z]));
  try {
    j.checkout();
    j.write([A, row('one', 'p'), Z]);
    j.push();
    assert.ok(fs.existsSync(path.join(j.tmp, 'core-data-pushed/reviews.json')));
    j.checkout();
    assert.ok(!fs.existsSync(path.join(j.tmp, 'core-data-pushed')));
  } finally { j.end(); }
});
