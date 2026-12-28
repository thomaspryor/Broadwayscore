'use strict';

// Find references to the legacy general-purpose Claude pins in executable scripts.
// Parse syntax rather than matching comments, and handle destructured, renamed,
// namespace and ES-module imports. Scoring pins have different names.
const fs = require('fs');
const path = require('path');
const ts = require('typescript');
const pins = new Set(['CLAUDE_HAIKU', 'CLAUDE_SONNET', 'CLAUDE_OPUS']);

function legacyPins(source, filename = 'script.js') {
  const file = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true);
  const found = new Set();
  function isModels(node) {
    return node && ts.isStringLiteral(node) && /(?:^|\/)models(?:\.js)?$/.test(node.text);
  }
  function visit(node) {
    if (ts.isImportDeclaration(node) && isModels(node.moduleSpecifier) && node.importClause) {
      const bindings = node.importClause.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const item of bindings.elements) {
          const name = (item.propertyName || item.name).text;
          if (pins.has(name)) found.add(name);
        }
      }
    }
    if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer &&
        ts.isCallExpression(node.initializer) && /^(?:_?require)$/.test(node.initializer.expression.getText(file)) &&
        isModels(node.initializer.arguments[0])) {
      for (const item of node.name.elements) {
        const name = (item.propertyName || item.name).getText(file).replace(/^['"]|['"]$/g, '');
        if (pins.has(name)) found.add(name);
      }
    }
    // Namespace member access, including MODELS['CLAUDE_HAIKU']. A legacy
    // member name is specific enough to report regardless of the receiver.
    if (ts.isPropertyAccessExpression(node) && pins.has(node.name.text)) found.add(node.name.text);
    if (ts.isElementAccessExpression(node) && node.argumentExpression && ts.isStringLiteral(node.argumentExpression) && pins.has(node.argumentExpression.text)) found.add(node.argumentExpression.text);
    ts.forEachChild(node, visit);
  }
  visit(file);
  return [...found].sort();
}

function inventory(root) {
  const dir = path.join(root, 'scripts');
  return fs.readdirSync(dir, { recursive: true }).map(x => x.replaceAll('\\', '/')).sort()
    .filter(x => /\.(?:js|mjs|cjs|ts)$/.test(x) && !/\.(?:test|spec)\./.test(x) && x !== 'lib/models.js')
    .flatMap(file => legacyPins(fs.readFileSync(path.join(dir, file), 'utf8'), file).map(pin => `scripts/${file}:${pin}`));
}
module.exports = { legacyPins, inventory };
