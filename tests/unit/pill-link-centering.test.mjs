import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';

// Every page and component, so a new page cannot bring the bug back.
const files = fs.readdirSync('src', { recursive: true }).map(f => `src/${f}`).filter(f => f.endsWith('.tsx'));

// Nearest enclosing JSX element: does it stack its children full width (flex-col without items-*)?
function stackedAncestor(node, source) {
  let p = node.parent;
  if (ts.isJsxElement(p) && p.openingElement === node) p = p.parent;
  while (p && !ts.isJsxElement(p)) p = p.parent;
  if (!p) return false;
  const cls = p.openingElement.attributes.properties.find(a => a.name?.getText(source) === 'className')?.initializer?.getText(source) ?? '';
  return /\bflex-col\b/.test(cls) && !/\bitems-(?:center|start|end)\b/.test(cls);
}

// Not this bug: hidden links, multi-line `block` cards, buttons already taller than 44px (py-4 up), a display passed in as ${display}.
const SKIP = /(?<![-:\w])(?:hidden|sr-only)\b|(?<![-\w])block\b|\bpy-(?:[4-9]|1\d)\b|\$\{display\}/;

test('padded pill links center their content at mobile widths', () => {
  const failures = [];
  let checked = 0;
  for (const file of files) {
    const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    function visit(node) {
      if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && ['a', 'Link', 'TicketLink', 'MailtoLink', 'EmailTomLink'].includes(node.tagName.getText(source))) {
        const cls = node.attributes.properties.find(p => p.name?.getText(source) === 'className')?.initializer?.getText(source) ?? '';
        if (/\b(?:px|py)-\d/.test(cls) && /\brounded-(?:full|lg|pill|xl|md)\b/.test(cls) && !SKIP.test(cls)) {
          checked++;
          if (!/(?:^|[\s"`])(?:inline-flex|flex)\s/.test(cls) || !/\bitems-center\b/.test(cls)) {
            failures.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`);
          }
          // A stacked (flex-col) row stretches the link to full width, so its text also needs horizontal centering.
          if (stackedAncestor(node, source) && !/\bjustify-center\b/.test(cls)) {
            failures.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1} (stretched, text not centered)`);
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
