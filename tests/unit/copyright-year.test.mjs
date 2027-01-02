// BRO-10460 / RULE21: render the actual copyright owners across New Year.
// No live data: unrelated footer dependencies are presentation-only stubs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const root = fileURLToPath(new URL('../../', import.meta.url));
const owners = ['src/components/FooterBranding.tsx', 'src/app/terms/page.tsx'];

function renderOwner(file, year) {
  const source = readFileSync(join(root, file), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
    fileName: file,
  });
  const dependencies = {
    'react/jsx-runtime': require('react/jsx-runtime'),
    'next/link': ({ children, ...props }) => React.createElement('a', props, children),
    '@/components/FooterAccountBox': { FooterAccountLink: () => null },
    '@/components/SocialIcons': () => null,
    '@/components/AppStoreBadge': () => null,
    '@/hooks/useCurrentMarket': { useCurrentMarket: () => 'broadway' },
    '@/lib/seo': { BASE_URL: 'https://example.test' },
  };
  const exports = {};
  class BuildDate extends Date {
    constructor(...args) { super(...(args.length ? args : [Date.UTC(year, 0, 2)])); }
  }
  vm.runInNewContext(outputText, {
    exports,
    Date: BuildDate,
    require(name) {
      assert.ok(Object.hasOwn(dependencies, name), `Unexpected dependency: ${name}`);
      return dependencies[name];
    },
  }, { filename: file });
  return renderToStaticMarkup(React.createElement(exports.default, { totalReviews: 12345 }));
}

for (const file of owners) {
  test(`${file}: copyright follows the rendering year`, () => {
    for (const year of [2026, 2027, 2031]) {
      assert.match(renderOwner(file, year), new RegExp(`© ${year} Broadway Scorecard`));
    }
  });
}

test('site source never types a copyright year, including new pages and footers', () => {
  const offenders = [];
  function visit(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (/\.(?:[cm]?[jt]sx?|html)$/.test(entry.name)) {
        const source = readFileSync(file, 'utf8');
        if (/(?:©|&copy;|&#169;|&#x0*a9;|copyright)\s*(?:\{\s*['"]?)?\d{4}/i.test(source)) {
          offenders.push(file.slice(root.length));
        }
      }
    }
  }
  visit(join(root, 'src'));
  assert.deepEqual(offenders, [], 'Derive copyright years from the render/build date');
});
