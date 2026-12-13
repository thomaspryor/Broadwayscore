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

module.exports = { stripInlineMarkdown };
