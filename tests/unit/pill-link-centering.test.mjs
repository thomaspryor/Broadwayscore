import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';

const files = [
  'src/app/guides/[slug]/page.tsx', 'src/app/methodology/page.tsx',
  'src/app/west-end/methodology/page.tsx', 'src/app/compare/page.tsx',
  'src/app/compare/[shows]/page.tsx', 'src/app/broadway-theaters-map/page.tsx',
  'src/app/west-end/theater/[slug]/page.tsx', 'src/app/off-broadway/theater/[slug]/page.tsx',
  'src/app/lists/page.tsx', 'src/components/FooterMarketContent.tsx',
  'src/components/DiscountTicketsNav.tsx', 'src/app/admin/locks/page.tsx',
  'src/app/error.tsx', 'src/app/not-found.tsx', 'src/app/show/[slug]/error.tsx',
  'src/app/fantasy/draft/page.tsx', 'src/app/fantasy/guide/page.tsx',
  'src/components/fantasy/FantasyLeaderboardTable.tsx',
  'src/app/unsubscribe/UnsubscribeClient.tsx', 'src/app/unfollow/UnfollowClient.tsx',
];

test('padded pill links center their content at mobile widths', () => {
  const failures = [];
  let checked = 0;
  for (const file of files) {
    const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    function visit(node) {
      if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && ['a', 'Link'].includes(node.tagName.getText(source))) {
        const cls = node.attributes.properties.find(p => p.name?.getText(source) === 'className')?.initializer?.getText(source) ?? '';
        if (/\b(?:px|py)-\d/.test(cls) && /\brounded-(?:full|lg)\b/.test(cls) && !/\bhidden\b/.test(cls)) {
          checked++;
          if (!/(?:^|[\s"`])(?:inline-flex|flex)\s/.test(cls) || !/\bitems-center\b/.test(cls)) {
            failures.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`);
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  assert.ok(checked >= 35, `Only ${checked} pill links checked`);
  assert.deepEqual(failures, []);
});

test('discount navigation labels are alternatives, preserving their spacing', () => {
  const source = fs.readFileSync('src/components/DiscountTicketsNav.tsx', 'utf8');
  assert.match(source, /<span className="hidden sm:inline">\{tab\.label\}<\/span>\s*<span className="sm:hidden">\{tab\.shortLabel\}<\/span>/);
});
