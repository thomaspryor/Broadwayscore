#!/usr/bin/env node
'use strict';

/**
 * Key-wise 3-way merge of two JSON documents against their common base
 * (BRO-4688). Used by push-with-retry.sh's autostash restore when `git
 * merge-file` reports a text conflict on a .json file: a pretty-printed JSON
 * object conflicts as text whenever both sides touch nearby lines (two runs
 * each auto-registering an outlet in data/outlet-registry.json, a later
 * `lastUpdated`), even though no single value changed on both sides.
 *
 * Rules, applied recursively to plain objects (arrays and scalars are atomic):
 *   - both sides equal                -> that value
 *   - only one side changed from base -> the changed side (adds and deletes)
 *   - both changed, both objects      -> recurse key by key
 *   - both changed, both ISO-8601 timestamps -> the later one (freshness
 *     stamps like `lastUpdated`; the earlier stamp is the one dropped value)
 *   - (opt-in: --append-arrays / opts.appendArrays) both changed, all three arrays, and each side only appended to base
 *     (base is a prefix of both) -> theirs, then the entries only ours added
 *     (append-only run logs such as data/llm-scoring-runs.json). A side may also have dropped
 *     a leading run of base (writer cap) as long as some base rows remain.
 *   - anything else                   -> conflict; the whole merge fails
 * Apart from that stamp, no side's change is dropped: a true clash fails and
 * the caller keeps reporting the conflict. Unlike the core-data-merge-registry mergers (built
 * for the post-rebase reconcile, where "ours" is already blended and wins
 * shared keys), the base decides who changed what, so a stale snapshot never
 * reverts an upstream edit.
 *
 * Key order follows `theirs`, with keys only `ours` has appended in its order.
 *
 * CLI: node json-three-way-merge.js <base> <ours> <theirs> <out> [--append-arrays]
 *   Writes the merge to <out> in theirs' layout (indent, trailing newline) and
 *   exits 0; exits 1 on a conflict or any read/parse error (writes nothing).
 *   Also exits 1 when ours or theirs would not re-serialize byte-identically
 *   (other formatting, CRLF, integers past 2^53): rewriting would churn or
 *   corrupt the file, so the caller reports a conflict instead.
 *   A missing/empty <base> counts as "no base" ({} for objects).
 */

const fs = require('fs');

const { mergeJson, isPlainObject } = require('./json-three-way-merge-core');

function layoutOf(text) {
  const m = text.match(/^[{[]\r?\n([ \t]+)/);
  return { indent: m ? m[1] : 0, newline: text.endsWith('\n') };
}

function serialize(value, text) {
  const { indent, newline } = layoutOf(text);
  return JSON.stringify(value, null, indent) + (newline ? '\n' : '');
}

function roundTrips(text, value) {
  return serialize(value, text) === text;
}

function main(argv) {
  const [baseP, oursP, theirsP, outP] = argv;
  const opts = { appendArrays: argv.includes('--append-arrays') };
  if (!outP) return 1;
  try {
    const baseText = fs.existsSync(baseP) ? fs.readFileSync(baseP, 'utf8') : '';
    const oursText = fs.readFileSync(oursP, 'utf8');
    const ours = JSON.parse(oursText);
    const theirsText = fs.readFileSync(theirsP, 'utf8');
    const theirs = JSON.parse(theirsText);
    if (!roundTrips(oursText, ours) || !roundTrips(theirsText, theirs)) return 1;
    const base = baseText.trim() ? JSON.parse(baseText) : (isPlainObject(theirs) ? {} : null);
    const res = mergeJson(base, ours, theirs, opts);
    if (!res.ok) return 1;
    fs.writeFileSync(outP, serialize(res.merged, theirsText));
    return 0;
  } catch {
    return 1;
  }
}

module.exports = { mergeJson, layoutOf };

if (require.main === module) require('./exit-flushed.js').exitFlushed(main(process.argv.slice(2)));
