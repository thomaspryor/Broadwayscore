// Exercise the real rebuild cascade without reading the changing private catalog.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, mock } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rebuild-quote-fixture-'));
const fixtures = new Map();
for (const [name, value] of Object.entries({
  'shows.json': { shows: [] },
  'critic-registry.json': { critics: {} },
  'outlet-registry.json': { outlets: {} },
  'auto-critic-aliases.json': { aliases: {} },
  'west-end-venues.json': [],
  'off-broadway-venues.json': [],
})) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify(value));
  fixtures.set(path.join(root, 'data', name), file);
}
const readFileSync = fs.readFileSync;
const reader = mock.method(fs, 'readFileSync', function (file, ...args) {
  const name = typeof file === 'string' ? path.resolve(file) : file;
  return readFileSync.call(this, fixtures.get(name) || file, ...args);
});
after(() => {
  reader.mock.restore();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const require = createRequire(import.meta.url);
export const rebuild = require('../../scripts/rebuild-all-reviews.js');
