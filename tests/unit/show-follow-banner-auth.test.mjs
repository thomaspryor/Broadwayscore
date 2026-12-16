// BRO-7696 item 1: render the real ShowFollowBanner with useAuth mocked, signed in vs signed out.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const root = path.resolve(new URL('../..', import.meta.url).pathname);
// Bundle lives under node_modules so `react` resolves; removed in after().
const outDir = fs.mkdtempSync(path.join(root, 'node_modules', '.sfb-'));
const out = path.join(outDir, 'bundle.cjs');
after(() => fs.rmSync(outDir, { recursive: true, force: true }));
await build({
  entryPoints: [path.join(root, 'src/components/ShowFollowBanner.tsx')],
  bundle: true, platform: 'node', format: 'cjs', outfile: out, jsx: 'automatic', logLevel: 'silent',
  alias: { '@': path.join(root, 'src') },
  nodePaths: [path.join(root, 'node_modules')],
  external: ['react', 'react-dom', 'react-dom/client', 'react/jsx-runtime'],
  plugins: [{ name: 'mock-auth', setup(b) {
    b.onResolve({ filter: /contexts\/AuthContext$/ }, () => ({ path: 'mock-auth', namespace: 'mock' }));
    b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: 'mock-nav', namespace: 'mock' }));
    b.onLoad({ filter: /.*/, namespace: 'mock' }, (args) => ({ contents: args.path === 'mock-nav' ? "exports.usePathname = () => '/show/x'; exports.useRouter = () => ({}); exports.useSearchParams = () => new URLSearchParams();" : 'exports.useAuth = () => ({ isAuthenticated: globalThis.__signedIn });', loader: 'js' }));
  } }],
});

async function renderBanner(signedIn) {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://broadwayscorecard.com/show/x', pretendToBeVisual: true });
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true });
  globalThis.__signedIn = signedIn;
  Object.defineProperty(dom.window.document.documentElement, 'scrollHeight', { value: 5000, configurable: true });
  dom.window.innerHeight = 800;
  const React = require('react');
  const { createRoot } = require('react-dom/client');
  const { act } = require('react');
  delete require.cache[out];
  const Banner = require(out).default;
  const el = dom.window.document.getElementById('root');
  const root_ = createRoot(el);
  await act(async () => { root_.render(React.createElement(Banner, { showId: 'x', showTitle: 'X Show' })); });
  await act(async () => { dom.window.scrollY = 4000; dom.window.dispatchEvent(new dom.window.Event('scroll')); });
  const html = el.innerHTML;
  await act(async () => { root_.unmount(); });
  return html;
}

test('signed-out visitor scrolling down still gets the follow banner', async () => {
  const html = await renderBanner(false);
  assert.match(html, /<input[^>]*type="email"/i);
});

test('signed-in member scrolling down gets no follow banner', async () => {
  const html = await renderBanner(true);
  assert.equal(html, '');
});
