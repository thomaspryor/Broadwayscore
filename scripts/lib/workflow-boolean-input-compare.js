'use strict';
/**
 * BRO-9377 class guard: in a GitHub Actions expression a `type: boolean` input is a real boolean, so
 * `inputs.dry_run == 'true'` (or != 'false') compares a boolean with a string and is ALWAYS false (true).
 * The step then silently never runs (or always runs). The correct forms are `inputs.x == true` / `!= true`.
 * `github.event.inputs.x` is the string form and is excluded on purpose; so is shell interpolation
 * (`"${{ inputs.x }}" = "true"`), which renders the boolean as the text "true".
 *
 * Pure: findBooleanStringCompares(yamlText) returns [{ line, input, text }] for every such comparison.
 */
const yaml = require('js-yaml');

function booleanInputNames(doc) {
  const names = new Set();
  const on = doc && (doc.on || doc[true]); // js-yaml reads a bare `on:` key as the boolean true
  if (!on || typeof on !== 'object') return names;
  for (const trig of ['workflow_dispatch', 'workflow_call']) {
    const inputs = on[trig] && on[trig].inputs;
    if (!inputs || typeof inputs !== 'object') continue;
    for (const [name, spec] of Object.entries(inputs)) {
      if (spec && spec.type === 'boolean') names.add(name);
    }
  }
  return names;
}

function findBooleanStringCompares(yamlText) {
  let doc;
  try { doc = yaml.load(yamlText); } catch { return []; }
  const names = booleanInputNames(doc);
  if (!names.size) return [];
  const hits = [];
  const lines = yamlText.split('\n');
  // inputs.NAME (not github.event.inputs.NAME) then == or != then a quoted 'true'/'false', either order
  const re = /(?<![\w.])inputs\.([A-Za-z0-9_-]+)\s*(?:==|!=)\s*(['"])(true|false)\2|(['"])(true|false)\4\s*(?:==|!=)\s*(?<![\w.])inputs\.([A-Za-z0-9_-]+)/g;
  lines.forEach((text, i) => {
    if (/^\s*#/.test(text)) return;
    for (const m of text.matchAll(re)) {
      const input = m[1] || m[6];
      if (names.has(input)) hits.push({ line: i + 1, input, text: text.trim() });
    }
  });
  return hits;
}

module.exports = { findBooleanStringCompares, booleanInputNames };
