// BRO-9023: no text-less --unknown stub beside a renamed critic file.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
process.on('exit', require('./shows-json-fixture.js').useShowsFixture([{ id: 'aladdin-2014', title: 'Aladdin' }]));
const { findRenamedSuccessor, urlVariantMatch } = require('./stub-rename-recreate.js');
const { safeWriteReview } = require('./review-write-guard.js');
const { makeTmpDir } = require('./tmpdir-for-tests.js');

const renamed = (from, url) => ({ file: 'thestage--jane-doe.json', data: { url, fullText: 'x'.repeat(500), _renamedFrom: { file: `aladdin-2014/${from}`, at: '2026-12-01' } } });

test('stub whose filename is the _renamedFrom source is refused (www variant url)', () => {
  const hit = findRenamedSuccessor('thestage--unknown.json', { url: 'https://thestage.co.uk/reviews/aladdin' }, [renamed('thestage--unknown.json', 'https://www.thestage.co.uk/reviews/aladdin')]);
  assert.equal(hit.file, 'thestage--jane-doe.json');
  assert.equal(hit.reason, 'renamedFrom');
});

test('url-less stub beside a renamed same-outlet file is refused (theatreandtonic case)', () => {
  const sib = { file: 'theatreandtonic--a-critic.json', data: { url: 'https://theatreandtonic.com/oliver', fullText: 'y'.repeat(400), _renamedFrom: { file: 'oliver-west-end-2024/theatreandtonic--other.json', at: 'z' } } };
  assert.ok(findRenamedSuccessor('theatreandtonic--unknown.json', {}, [sib]));
});

test('path-variant url on same outlet is refused (british-theatre /reviews/ segment)', () => {
  const sib = { file: 'british-theatre--sam.json', data: { url: 'https://britishtheatre.com/reviews/feeling-afraid', fullText: 'q'.repeat(300), _renamedFrom: { file: 'x/british-theatre--other.json', at: 'z' } } };
  assert.ok(findRenamedSuccessor('british-theatre--unknown.json', { url: 'https://britishtheatre.com/feeling-afraid' }, [sib]));
});

test('different article on same outlet is allowed', () => {
  const sib = { file: 'operawire--a.json', data: { url: 'https://operawire.com/much-ado', fullText: 'q'.repeat(300), _renamedFrom: { file: 'x/operawire--unknown.json', at: 'z' } } };
  assert.equal(findRenamedSuccessor('operawire--unknown.json', { url: 'https://operawire.com/another-review' }, [sib]), null);
});

test('a stub that carries text, a non-unknown file, and an un-renamed sibling are all allowed', () => {
  const sib = renamed('thestage--unknown.json', 'https://thestage.co.uk/reviews/aladdin');
  assert.equal(findRenamedSuccessor('thestage--unknown.json', { fullText: 'real text' }, [sib]), null);
  assert.equal(findRenamedSuccessor('thestage--someone.json', {}, [sib]), null);
  const plain = { file: 'thestage--jane-doe.json', data: { url: 'https://thestage.co.uk/reviews/aladdin', fullText: 'z'.repeat(300) } };
  assert.equal(findRenamedSuccessor('thestage--unknown.json', { url: 'https://thestage.co.uk/reviews/aladdin' }, [plain]), null);
});

test('urlVariantMatch: www/protocol/dropped prefix match; other articles do not', () => {
  assert.ok(urlVariantMatch('http://www.a.com/x/slug/', 'https://a.com/slug'));
  assert.ok(!urlVariantMatch('https://x.com/hamilton/review', 'https://x.com/aladdin/review'));
  assert.ok(!urlVariantMatch('https://outlet.com/?p=999', 'https://outlet.com/?p=1'));
  assert.ok(urlVariantMatch('https://outlet.com/?p=1', 'https://www.outlet.com/?p=1'));
});

test('same filename but a different article url is a legitimate new stub', () => {
  const sib = renamed('thestage--unknown.json', 'https://thestage.co.uk/reviews/aladdin');
  assert.equal(findRenamedSuccessor('thestage--unknown.json', { url: 'https://thestage.co.uk/reviews/other' }, [sib]), null);
});

test('root/query url on the stub is not treated as url-less', () => {
  const sib = { file: 'outlet--a.json', data: { url: 'https://outlet.com/some-review', fullText: 'q'.repeat(300), _renamedFrom: { file: 'x/outlet--unknown.json', at: 'z' } } };
  assert.equal(findRenamedSuccessor('outlet--unknown.json', { url: 'https://outlet.com/?p=999' }, [sib]), null);
});

test('safeWriteReview refuses to re-create the stub on disk, still writes an unrelated new file', (t) => {
  const root = makeTmpDir(t, 'bro9023-');
  const dir = path.join(root, 'aladdin-2014');
  fs.mkdirSync(dir, { recursive: true });
  const s = renamed('thestage--unknown.json', 'https://www.thestage.co.uk/reviews/aladdin');
  fs.writeFileSync(path.join(dir, s.file), JSON.stringify(s.data));
  const stubPath = path.join(dir, 'thestage--unknown.json');
  const r = safeWriteReview(stubPath, { showId: 'aladdin-2014', outletId: 'thestage', url: 'https://thestage.co.uk/reviews/aladdin' });
  assert.equal(r.wrote, false);
  assert.equal(r.skipped, 'renamed-successor-exists');
  assert.equal(fs.existsSync(stubPath), false);
  // an existing stub is updated, and a different article's new stub is written
  const other = safeWriteReview(path.join(dir, 'thestage--unknown.json'), { showId: 'aladdin-2014', outletId: 'thestage', url: 'https://thestage.co.uk/reviews/something-else' });
  assert.equal(other.wrote, true);
});

test('cleanup scan finds stale stubs only', (t) => {
  const { scanShowDir } = require('../cleanup-renamed-unknown-stubs.js');
  const dir = makeTmpDir(t, 'bro9023c-');
  const w = (f, d) => fs.writeFileSync(path.join(dir, f), JSON.stringify(d));
  const s = renamed('thestage--unknown.json', 'https://thestage.co.uk/reviews/aladdin');
  w(s.file, s.data);
  w('thestage--unknown.json', { url: 'https://www.thestage.co.uk/reviews/aladdin' });
  w('vulture--unknown.json', { url: 'https://vulture.com/a' }); // no renamed sibling: keep
  const found = scanShowDir(dir).map((x) => x.stub.file);
  assert.deepEqual(found, ['thestage--unknown.json']);
});

test('a stub carrying a score or aggregator excerpt is evidence, never disposable', () => {
  const sib = renamed('thestage--unknown.json', 'https://thestage.co.uk/reviews/aladdin');
  assert.equal(findRenamedSuccessor('thestage--unknown.json', { url: 'https://thestage.co.uk/reviews/aladdin', assignedScore: 80 }, [sib]), null);
  assert.equal(findRenamedSuccessor('thestage--unknown.json', { url: 'https://thestage.co.uk/reviews/aladdin', bwwExcerpt: 'great' }, [sib]), null);
  assert.ok(findRenamedSuccessor('THESTAGE--UNKNOWN.json', { url: 'https://thestage.co.uk/reviews/aladdin' }, [sib]));
});

test('cleanup CLI: dry run keeps the stub, --apply deletes only it', async (t) => {
  const { execFileSync } = await import('node:child_process');
  const root = makeTmpDir(t, 'bro9023cli-');
  const dir = path.join(root, 'aladdin-2014'); fs.mkdirSync(dir);
  const s = renamed('thestage--unknown.json', 'https://thestage.co.uk/reviews/aladdin');
  fs.writeFileSync(path.join(dir, s.file), JSON.stringify(s.data));
  fs.writeFileSync(path.join(dir, 'thestage--unknown.json'), JSON.stringify({ url: 'https://www.thestage.co.uk/reviews/aladdin' }));
  const cli = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'cleanup-renamed-unknown-stubs.js');
  execFileSync('node', [cli, `--root=${root}`]);
  assert.ok(fs.existsSync(path.join(dir, 'thestage--unknown.json')));
  execFileSync('node', [cli, '--apply', `--root=${root}`]);
  assert.deepEqual(fs.readdirSync(dir), ['thestage--jane-doe.json']);
});
