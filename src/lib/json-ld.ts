/**
 * JSON for an inline <script type="application/ld+json">. JSON.stringify leaves `<` alone, so a value
 * holding a closing script tag (show copy, reader-made list names, scraped names) would end the block
 * and run as page markup. Every JSON-LD block uses this; tests/unit/untrusted-input-guards.test.mjs
 * fails on one that does not.
 */
export function jsonLdHtml(data: unknown): string {
  return JSON.stringify(data).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}
