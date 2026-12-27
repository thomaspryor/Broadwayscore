'use strict';
/**
 * BRO-9804: big data files are read from disk at runtime instead of being
 * compiled into the server bundle.
 *
 * webpack turns `import x from 'data/reviews.json'` into a JavaScript string
 * literal inside a server chunk. For the 50 MB reviews file, a cold server spent
 * ~4-5 s of one CPU parsing that JavaScript before it could render anything;
 * reading and JSON.parsing it takes ~0.3 s. The Node server build swaps each file
 * below for the small module beside this one that does that read. Import sites do
 * not change; browser and edge code keep webpack's JSON.
 *
 * What ships is a build-time copy in data/runtime/ (gitignored), without
 * indentation and with every non-ASCII character escaped. It parses to the same
 * value, but V8 holds an all-ASCII file at one byte per character instead of two,
 * so reviews.json reads and parses in 0.17 s instead of 0.41.
 *
 * The swap is a resolver plugin, on purpose: Next's file tracing resolves imports
 * through the same resolver plugins, so it stops shipping the original next to the
 * copy. RuntimeJsonReaders below then makes sure every route that needs a copy
 * ships it; without one the route answers 500. Post-build check:
 * scripts/lib/check-trace-runtime-reads.js.
 */
const fs = require('fs');
const path = require('path');

/** Data files over ~4 MB that server code imports, one stand-in module each. */
const RUNTIME_JSON = [
  'data/reviews.json',
  'data/shows.json',
  'data/grosses-history.json',
  'data/cast-manifest.json',
];

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

/** The module that reads a data file. */
const standInFor = (file) => path.join(__dirname, `${path.basename(file, '.json')}.js`);

/**
 * The files to swap in this checkout. A symlinked one (the owner's Mac links
 * data/ to the private clone) stays compiled in: its target is outside the repo,
 * so it would not ship with a function deployed from there.
 */
function swappedFiles(root = REPO_ROOT) {
  const isLink = (p) => { try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; } };
  if (isLink(path.join(root, 'data'))) return [];
  return RUNTIME_JSON.filter((f) => !isLink(path.join(root, f)));
}

/** The copy a stand-in reads, for a data file. */
const runtimeCopyFor = (file) => `data/runtime/${path.basename(file, '.json')}.min.json`;

/** Same value as the source JSON text, no indentation, ASCII only. */
function compactAscii(text) {
  return JSON.stringify(JSON.parse(text))
    .replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/** Writes the runtime copies. A rename keeps a half-written file from being read. */
function writeRuntimeCopies(files, root = REPO_ROOT) {
  if (!files.length) return;
  fs.mkdirSync(path.join(root, 'data', 'runtime'), { recursive: true });
  for (const f of files) {
    const out = path.join(root, runtimeCopyFor(f));
    fs.writeFileSync(`${out}.${process.pid}.tmp`, compactAscii(fs.readFileSync(path.join(root, f), 'utf8')));
    fs.renameSync(`${out}.${process.pid}.tmp`, out);
  }
}

/** webpack resolver plugin: an import that lands on a data file gets its stand-in. */
class RuntimeJsonResolver {
  constructor(files, root = REPO_ROOT) {
    // webpack resolves symlinked parent folders (macOS /var), so match on the real path.
    this.standIns = new Map(files.map((f) => [path.join(fs.realpathSync(root), f), standInFor(f)]));
  }

  apply(resolver) {
    const next = resolver.ensureHook('resolved');
    resolver.ensureHook('existing-file').tapAsync('RuntimeJsonResolver', (request, context, callback) => {
      const standIn = this.standIns.get(request.path);
      if (!standIn) return callback();
      return resolver.doResolve(next, { ...request, path: standIn }, 'big data file read at runtime (BRO-9804)', context, callback);
    });
  }
}

/** In .next/server after a build: { route entry: [runtime copies its module graph reads] }. */
const READERS_FILE = 'runtime-json-readers.json';

/**
 * webpack plugin: walks each entry's module graph, adds the copies it reads to that
 * entry's trace, and records them for the post-build check. Next's own trace misses
 * them for 74 of the 192 readers: pages that need the data only through the root
 * layout, and opengraph-image routes. Compiled chunks can't tell who reads
 * what: a shared chunk carries stand-ins for routes that never run them.
 */
class RuntimeJsonReaders {
  constructor(root = REPO_ROOT) {
    this.root = root;
  }

  apply(compiler) {
    const readers = {};
    const copyOf = new Map(RUNTIME_JSON.map((f) => [standInFor(f), runtimeCopyFor(f)]));
    // The server compiler writes to server/chunks; entries and traces sit one level up.
    const up = () => (path.basename(compiler.outputPath) === 'chunks' ? '../' : '');
    compiler.hooks.thisCompilation.tap('RuntimeJsonReaders', (compilation) => {
      const { Compilation, sources } = compiler.webpack;
      // Next emits the traces at STAGE_SUMMARIZE; this runs after it.
      compilation.hooks.processAssets.tap({ name: 'RuntimeJsonReaders', stage: Compilation.PROCESS_ASSETS_STAGE_REPORT }, () => {
        for (const [name, copies] of Object.entries(readers)) {
          const trace = `${up()}${name}.js.nft.json`;
          const asset = copies.length && compilation.getAsset(trace);
          if (!asset) continue;
          const json = JSON.parse(asset.source.source().toString());
          const from = path.dirname(path.join(compiler.outputPath, trace));
          const files = copies.map((c) => path.relative(from, path.join(this.root, c)).split(path.sep).join('/'));
          json.files = [...new Set([...json.files, ...files])];
          compilation.updateAsset(trace, new sources.RawSource(JSON.stringify(json)));
        }
      });
      compilation.hooks.finishModules.tap('RuntimeJsonReaders', () => {
        const graph = compilation.moduleGraph;
        for (const [name, entry] of compilation.entries) {
          const queue = [...entry.dependencies, ...(entry.includeDependencies || [])].map((d) => graph.getModule(d)).filter(Boolean);
          const seen = new Set(queue);
          for (const mod of queue) {
            for (const c of graph.getOutgoingConnections(mod)) {
              if (c.module && !seen.has(c.module)) { seen.add(c.module); queue.push(c.module); }
            }
          }
          readers[name] = [...new Set([...seen].map((m) => copyOf.get(m.resource)).filter(Boolean))].sort();
        }
      });
    });
    compiler.hooks.afterEmit.tap('RuntimeJsonReaders', () => {
      fs.writeFileSync(path.join(compiler.outputPath, up(), READERS_FILE), JSON.stringify(readers));
    });
  }
}

/**
 * Writes the copies and adds the swap to a webpack config. Call for the Node server
 * production build only: browser and edge code has no disk, and `next dev` should
 * keep picking up data edits.
 */
function swapRuntimeJson(config, root = REPO_ROOT) {
  const files = swappedFiles(root);
  writeRuntimeCopies(files, root);
  config.resolve.plugins = [...(config.resolve.plugins || []), new RuntimeJsonResolver(files, root)];
  config.plugins = [...(config.plugins || []), new RuntimeJsonReaders(root)];
}

module.exports = { READERS_FILE, RUNTIME_JSON, RuntimeJsonReaders, RuntimeJsonResolver, compactAscii, runtimeCopyFor, standInFor, swappedFiles, swapRuntimeJson, writeRuntimeCopies };
