'use strict';

// Strip inline markdown (links, **bold**, *italic*, `code`) from LLM-written
// prose. The critic-consensus generator's model sometimes italicises titles
// ("Critics hail *Saigon* as..."). The site strips at read time
// (src/lib/formatting.ts stripInlineMarkdown, same regexes), but the email
// generators read critic-consensus.json directly and shipped literal asterisks
// into the weekly newsletter draft (2026-12-13 Sunday review). This is the one
// JS copy: the writer (generate-critic-consensus.js) strips before saving, and
// every script reader strips again so already-stored rows render clean.
function stripInlineMarkdown(text) {
  if (!text) return text;
  return String(text)
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1');
}

// The owner's rule (Dec 2026): no em dashes in reader-facing text. LLM prose
// (critic consensus, guide editorials) and press-copy synopses use them a lot
// (536 of 4,136 consensus rows, BRO-9347), so every reader of that prose
// replaces them: a number range gets a hyphen, a dash before punctuation or at
// the end goes, and any other dash (single or paired) becomes a comma.
// Same rules as src/lib/formatting.ts replaceEmDashes.
function replaceEmDashes(text) {
  if (!text) return text;
  return String(text)
    .replace(/(\d)\u2014(\d)/g, '$1-$2')
    .replace(/[ \t]*\u2014[ \t]*(?=[.!?,;:)\]"'\u201D\u2019]|$)/gm, '')
    .replace(/^[ \t]*\u2014[ \t]*/gm, '')
    .replace(/([.!?;:])[ \t]*\u2014[ \t]*/g, '$1 ')
    .replace(/,?[ \t]*\u2014[ \t]*/g, ', ');
}

/** Reader-ready plain prose: no inline markdown, no em dashes. */
function toPlainProse(text) {
  return replaceEmDashes(stripInlineMarkdown(text));
}

module.exports = { stripInlineMarkdown, replaceEmDashes, toPlainProse };
