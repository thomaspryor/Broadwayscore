import { test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { fetchImageDataUri, localImageToDataUri } from '../../src/lib/og-image';

test('best-of thumbnail conversion preserves transparency and rotates before the square crop', async t => {
  const { mkdtempSync, writeFileSync, rmSync, readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const root = mkdtempSync(join(tmpdir(), 'best-of-og-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const options = { width: 160, height: 160, fit: 'cover' as const };
  const alphaPath = join(root, 'alpha.webp');
  writeFileSync(alphaPath, await sharp({ create: { width: 80, height: 40, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 0.3 } } }).webp().toBuffer());
  const alphaUri = await localImageToDataUri(alphaPath, options, 80);
  assert.match(alphaUri!, /^data:image\/png;base64,/);
  assert.equal((await sharp(Buffer.from(alphaUri!.split(',')[1], 'base64')).metadata()).hasAlpha, true);

  const red = await sharp({ create: { width: 40, height: 40, channels: 3, background: 'red' } }).png().toBuffer();
  const orientedPath = join(root, 'oriented.jpg');
  writeFileSync(orientedPath, await sharp({ create: { width: 80, height: 40, channels: 3, background: 'blue' } }).composite([{ input: red, left: 0, top: 0 }]).jpeg().withMetadata({ orientation: 6 }).toBuffer());
  const uri = await localImageToDataUri(orientedPath, options, 80);
  assert.match(uri!, /^data:image\/jpeg;base64,/);
  const { data, info } = await sharp(Buffer.from(uri!.split(',')[1], 'base64')).raw().toBuffer({ resolveWithObject: true });
  const pixel = (x: number, y: number) => data.subarray((y * info.width + x) * info.channels, (y * info.width + x) * info.channels + 3);
  assert.ok(pixel(80, 20)[0] > pixel(80, 20)[2], 'red half is at the top after rotation');
  assert.ok(pixel(80, 140)[2] > pixel(80, 140)[0], 'blue half is at the bottom after rotation');

  const component = readFileSync('src/components/best-of/bestOfOgImage.tsx', 'utf8');
  assert.match(component, /localImageToDataUri\(file,\s*\{\s*width:\s*160,\s*height:\s*160,\s*fit:\s*'cover'\s*\}/);
});

test('optimizer WebP pass-through is converted to a Satori-compatible JPEG', async t => {
  const webp = await sharp({ create: { width: 40, height: 20, channels: 3, background: 'red' } }).webp().toBuffer();
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array(webp), { headers: { 'content-type': 'image/webp' } }));
  const uri = await fetchImageDataUri('/images/shows/operation-mincemeat-west-end-2024/hero.webp', 20, { localRoot: null });
  assert.match(uri!, /^data:image\/jpeg;base64,/);
  const meta = await sharp(Buffer.from(uri!.split(',')[1], 'base64')).metadata();
  assert.equal(meta.format, 'jpeg');
  assert.equal(meta.width, 20);
  assert.equal(meta.height, 10);
  assert.equal(fetchMock.mock.calls.length, 1, 'conversion makes no extra fetch');
  const options = fetchMock.mock.calls[0].arguments[1] as RequestInit;
  assert.deepEqual(options.headers, { Accept: 'image/jpeg,image/png' });
});

for (const format of ['jpeg', 'png'] as const) {
  test(`${format} responses keep their original bytes`, async t => {
    const bytes = await sharp({ create: { width: 10, height: 10, channels: 3, background: 'blue' } })[format]().toBuffer();
    t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array(bytes), { headers: { 'content-type': `image/${format}; charset=binary` } }));
    const uri = await fetchImageDataUri('/images/shows/hamilton-2015/hero.webp', 1200, { localRoot: null });
    assert.equal(uri, `data:image/${format};base64,${bytes.toString('base64')}`);
  });
}

test('HTTP failures, unsupported formats, and corrupt WebP return null', async t => {
  for (const response of [new Response('missing', { status: 400 }), new Response('svg', { headers: { 'content-type': 'image/svg+xml' } }), new Response('bad webp', { headers: { 'content-type': 'image/webp' } })]) {
    const mock = t.mock.method(globalThis, 'fetch', async () => response);
    assert.equal(await fetchImageDataUri('/images/shows/show/hero.webp', 1200, { localRoot: null }), null);
    mock.mock.restore();
  }
});

test('remote and traversal paths never reach the optimizer', async t => {
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => { throw new Error('must not fetch'); });
  for (const image of ['https://example.com/image.webp', '//example.com/image.webp', '/images/../private.webp']) {
    assert.equal(await fetchImageDataUri(image, 1200, { localRoot: null }), null);
  }
  assert.equal(fetchMock.mock.calls.length, 0);
});

test('transient failures (thrown fetch, 429, 503) are retried; a dead pointer (404) is not', async t => {
  const bytes = await sharp({ create: { width: 10, height: 10, channels: 3, background: 'green' } }).jpeg().toBuffer();
  const ok = () => new Response(new Uint8Array(bytes), { headers: { 'content-type': 'image/jpeg' } });
  const steps: Array<() => Response> = [
    () => { throw new TypeError('fetch failed'); },
    () => new Response('slow down', { status: 429 }),
    ok,
  ];
  let i = 0;
  const flaky = t.mock.method(globalThis, 'fetch', async () => steps[i++]());
  const uri = await fetchImageDataUri('/images/shows/a/hero.webp', 1200, { retryDelayMs: 1, localRoot: null });
  assert.equal(uri, `data:image/jpeg;base64,${bytes.toString('base64')}`);
  assert.equal(flaky.mock.calls.length, 3);
  flaky.mock.restore();

  const unavailable = t.mock.method(globalThis, 'fetch', async () => new Response('down', { status: 503 }));
  assert.equal(await fetchImageDataUri('/images/shows/a/hero.webp', 1200, { retryDelayMs: 1, localRoot: null }), null);
  assert.equal(unavailable.mock.calls.length, 3, 'gives up after 3 attempts');
  unavailable.mock.restore();

  const missing = t.mock.method(globalThis, 'fetch', async () => new Response('nope', { status: 404 }));
  assert.equal(await fetchImageDataUri('/images/shows/a/hero.webp', 1200, { retryDelayMs: 1, localRoot: null }), null);
  assert.equal(missing.mock.calls.length, 1, '404 is not retried');
});

test('a fetch that always throws returns null after 3 attempts, 500 is retried, no sleep after the last attempt', async t => {
  const thrower = t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('fetch failed'); });
  const started = Date.now();
  assert.equal(await fetchImageDataUri('/images/shows/a/hero.webp', 1200, { retryDelayMs: 50, localRoot: null }), null);
  assert.equal(thrower.mock.calls.length, 3);
  assert.ok(Date.now() - started < 50 + 100 + 90, 'sleeps only between attempts (50 + 100 ms), not after the third');
  thrower.mock.restore();

  const server = t.mock.method(globalThis, 'fetch', async () => new Response('boom', { status: 500 }));
  assert.equal(await fetchImageDataUri('/images/shows/a/hero.webp', 1200, { retryDelayMs: 1, localRoot: null }), null);
  assert.equal(server.mock.calls.length, 3);
  const options = server.mock.calls[0].arguments[1] as RequestInit;
  assert.ok(options.signal, 'each attempt has a timeout signal');
});

test('versioned show art (?v=<hash>) reaches the optimizer as a bare path', async t => {
  const bytes = await sharp({ create: { width: 10, height: 10, channels: 3, background: 'red' } }).jpeg().toBuffer();
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array(bytes), { headers: { 'content-type': 'image/jpeg' } }));
  const uri = await fetchImageDataUri('/images/shows/i-became-we-off-broadway-2026/poster.jpg?v=abcd1234#frag', 1200, { localRoot: null });
  assert.equal(uri, `data:image/jpeg;base64,${bytes.toString('base64')}`);
  const requested = new URL(String(fetchMock.mock.calls[0].arguments[0]));
  assert.equal(requested.pathname, '/_next/image');
  assert.equal(requested.searchParams.get('url'), '/images/shows/i-became-we-off-broadway-2026/poster.jpg');
});

test('WebP bytes labelled image/jpeg (a .jpg that is really WebP) are converted, not passed to Satori as JPEG', async t => {
  const webp = await sharp({ create: { width: 30, height: 30, channels: 3, background: 'green' } }).webp().toBuffer();
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array(webp), { headers: { 'content-type': 'image/jpeg' } }));
  const uri = await fetchImageDataUri('/images/shows/king-hedley-ii-regional-2026/poster.jpg', 1200, { localRoot: null });
  assert.match(uri!, /^data:image\/jpeg;base64,/);
  const meta = await sharp(Buffer.from(uri!.split(',')[1], 'base64')).metadata();
  assert.equal(meta.format, 'jpeg');
});

test('bytes that are no known image under an image/jpeg label return null', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response('<html>not an image</html>', { headers: { 'content-type': 'image/jpeg' } }));
  assert.equal(await fetchImageDataUri('/images/shows/x/poster.jpg', 1200, { localRoot: null }), null);
});

test('BRO-9300: a file shipped in public/ wins over the live optimizer (new art reaches the share card in the same deploy)', async t => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { rmSync } = await import('node:fs');
  const root = mkdtempSync(join(tmpdir(), 'og-local-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'images/shows/new-show'), { recursive: true });
  const fresh = await sharp({ create: { width: 400, height: 600, channels: 3, background: 'red' } }).webp().toBuffer();
  writeFileSync(join(root, 'images/shows/new-show/poster.jpg'), fresh); // WebP bytes saved as .jpg
  const stale = await sharp({ create: { width: 10, height: 10, channels: 3, background: 'blue' } }).jpeg().toBuffer();
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array(stale), { headers: { 'content-type': 'image/jpeg' } }));
  const uri = await fetchImageDataUri('/images/shows/new-show/poster.jpg?v=abc', 200, { localRoot: root });
  assert.match(uri!, /^data:image\/jpeg;base64,/);
  const meta = await sharp(Buffer.from(uri!.split(',')[1], 'base64')).metadata();
  assert.equal(meta.format, 'jpeg');
  assert.equal(meta.width, 200);
  assert.equal(fetchMock.mock.calls.length, 0, 'local file means no optimizer fetch');

  // Absent locally (an ISR function, where public/images is not traced): falls back to the optimizer.
  const fallback = await fetchImageDataUri('/images/shows/missing-show/poster.jpg', 200, { localRoot: root });
  assert.equal(fallback, `data:image/jpeg;base64,${stale.toString('base64')}`);
  assert.equal(fetchMock.mock.calls.length, 1);
});

test('BRO-9300: local PNG stays PNG with alpha, a small source is not enlarged, EXIF orientation is applied, a corrupt file falls back to the optimizer', async t => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const root = mkdtempSync(join(tmpdir(), 'og-local-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'images/shows/s'), { recursive: true });
  const png = await sharp({ create: { width: 50, height: 50, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 0.5 } } }).png().toBuffer();
  writeFileSync(join(root, 'images/shows/s/a.png'), png);
  // 40 wide x 20 tall pixels tagged orientation 6 (rotate 90): displays 20 wide x 40 tall.
  const oriented = await sharp({ create: { width: 40, height: 20, channels: 3, background: 'green' } }).jpeg().withMetadata({ orientation: 6 }).toBuffer();
  writeFileSync(join(root, 'images/shows/s/o.jpg'), oriented);
  writeFileSync(join(root, 'images/shows/s/bad.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x01]));
  const stale = await sharp({ create: { width: 10, height: 10, channels: 3, background: 'blue' } }).jpeg().toBuffer();
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array(stale), { headers: { 'content-type': 'image/jpeg' } }));
  t.mock.method(console, 'warn', () => {});

  const p = await fetchImageDataUri('/images/shows/s/a.png', 200, { localRoot: root });
  assert.match(p!, /^data:image\/png;base64,/);
  const pm = await sharp(Buffer.from(p!.split(',')[1], 'base64')).metadata();
  assert.equal(pm.format, 'png');
  assert.equal(pm.hasAlpha, true);
  assert.equal(pm.width, 50, 'withoutEnlargement keeps a small source at its own width');

  const o = await fetchImageDataUri('/images/shows/s/o.jpg', 200, { localRoot: root });
  const om = await sharp(Buffer.from(o!.split(',')[1], 'base64')).metadata();
  assert.deepEqual([om.width, om.height], [20, 40], 'EXIF orientation applied');

  assert.equal(fetchMock.mock.calls.length, 0);
  const bad = await fetchImageDataUri('/images/shows/s/bad.jpg', 200, { localRoot: root });
  assert.equal(bad, `data:image/jpeg;base64,${stale.toString('base64')}`);
  assert.equal(fetchMock.mock.calls.length, 1);
});

test('BRO-9300: the default local root (no localRoot option) reads <cwd>/public/images, the path production uses', async t => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const root = mkdtempSync(join(tmpdir(), 'og-cwd-'));
  const cwd = process.cwd();
  t.after(() => { process.chdir(cwd); rmSync(root, { recursive: true, force: true }); });
  mkdirSync(join(root, 'public/images/shows/d'), { recursive: true });
  writeFileSync(join(root, 'public/images/shows/d/poster.jpg'), await sharp({ create: { width: 300, height: 450, channels: 3, background: 'red' } }).jpeg().toBuffer());
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => { throw new Error('must not fetch'); });
  process.chdir(root);
  const uri = await fetchImageDataUri('/images/shows/d/poster.jpg?v=1', 150);
  assert.match(uri!, /^data:image\/jpeg;base64,/);
  assert.equal((await sharp(Buffer.from(uri!.split(',')[1], 'base64')).metadata()).width, 150);
  assert.equal(fetchMock.mock.calls.length, 0, 'default root found the shipped file');
});

test('BRO-9300: traversal paths are refused before the local read, even when the target file exists on disk', async t => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const root = mkdtempSync(join(tmpdir(), 'og-trav-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'images'), { recursive: true });
  writeFileSync(join(root, 'private.jpg'), await sharp({ create: { width: 10, height: 10, channels: 3, background: 'red' } }).jpeg().toBuffer());
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => { throw new Error('must not fetch'); });
  assert.equal(await fetchImageDataUri('/images/../private.jpg', 100, { localRoot: root }), null);
  assert.equal(await fetchImageDataUri('/private.jpg', 100, { localRoot: root }), null);
  assert.equal(fetchMock.mock.calls.length, 0);
});

test('BRO-9300: a local WebP with transparency stays PNG with alpha; the optimizer WebP branch applies EXIF orientation', async t => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const root = mkdtempSync(join(tmpdir(), 'og-alpha-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'images/shows/w'), { recursive: true });
  writeFileSync(join(root, 'images/shows/w/a.webp'), await sharp({ create: { width: 40, height: 40, channels: 4, background: { r: 0, g: 0, b: 255, alpha: 0.3 } } }).webp().toBuffer());
  const uri = await fetchImageDataUri('/images/shows/w/a.webp', 100, { localRoot: root });
  assert.match(uri!, /^data:image\/png;base64,/);
  assert.equal((await sharp(Buffer.from(uri!.split(',')[1], 'base64')).metadata()).hasAlpha, true);

  const oriented = await sharp({ create: { width: 40, height: 20, channels: 3, background: 'green' } }).webp().withMetadata({ orientation: 6 }).toBuffer();
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array(oriented), { headers: { 'content-type': 'image/webp' } }));
  const o = await fetchImageDataUri('/images/shows/w/remote.webp', 200, { localRoot: null });
  const om = await sharp(Buffer.from(o!.split(',')[1], 'base64')).metadata();
  assert.deepEqual([om.width, om.height], [20, 40], 'optimizer WebP is rotated by its EXIF orientation');
});

test('BRO-9300: an optimizer WebP with transparency becomes PNG with alpha (same as the local path)', async t => {
  const webp = await sharp({ create: { width: 40, height: 40, channels: 4, background: { r: 0, g: 0, b: 255, alpha: 0.3 } } }).webp().toBuffer();
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array(webp), { headers: { 'content-type': 'image/webp' } }));
  const uri = await fetchImageDataUri('/images/shows/w/t.webp', 100, { localRoot: null });
  assert.match(uri!, /^data:image\/png;base64,/);
  assert.equal((await sharp(Buffer.from(uri!.split(',')[1], 'base64')).metadata()).hasAlpha, true);
});

test('BRO-9300: a local read error other than ENOENT warns before falling back', async t => {
  const { mkdtempSync, mkdirSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const root = mkdtempSync(join(tmpdir(), 'og-err-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'images/shows/e/poster.jpg'), { recursive: true }); // a directory where the file should be: EISDIR
  const warn = t.mock.method(console, 'warn', () => {});
  t.mock.method(globalThis, 'fetch', async () => new Response('nope', { status: 404 }));
  assert.equal(await fetchImageDataUri('/images/shows/e/poster.jpg', 100, { localRoot: root, retryDelayMs: 1 }), null);
  assert.equal(warn.mock.calls.length, 1);
  assert.match(String(warn.mock.calls[0].arguments[0]), /EISDIR/);
  warn.mock.resetCalls();
  assert.equal(await fetchImageDataUri('/images/shows/e/absent.jpg', 100, { localRoot: root, retryDelayMs: 1 }), null);
  assert.equal(warn.mock.calls.length, 0, 'ENOENT is silent');
});
