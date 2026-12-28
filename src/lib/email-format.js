'use strict';
/**
 * The one check for "does this look like an email address", for route handlers and forms.
 * Length first: every pattern here is linear only because the input is bounded, and an unbounded
 * string from a stranger can hold a server instance for seconds. Guard: tests/unit/untrusted-input-guards.test.mjs.
 */
const MAX_EMAIL_LENGTH = 254;
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@.]+(?:\.[^\s@.]+)+$/;

function isEmailFormat(value) {
  return typeof value === 'string' && value.length <= MAX_EMAIL_LENGTH && EMAIL_RE.test(value);
}

module.exports = { isEmailFormat, MAX_EMAIL_LENGTH };
