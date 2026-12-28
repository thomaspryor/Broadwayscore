# shellcheck shell=bash
# Shared wrapper-prefix ERE fragment (BRO-2640). SOURCE this file; do not run it.
#
# One source for the "optional wrapper commands before the real command" group
# that PreToolUse hooks splice into their statement-boundary anchors, so that
# `timeout 30 gh run watch …` or `env X=1 git commit …` match the same as the
# bare command (BRO-2635 bypass class: an unrecognised prefix reads as harmless).
#
# Used by: gh-poll-block.sh, block-resend-broadcasts.sh, memory-index-cap-guard.sh,
# and lib/strip-git-commit-noise.js (which PARSES the single-quoted value on
# the WRAPPER_PREFIX_ERE= line below: keep it one line, single-quoted, POSIX
# [[:space:]] / [^[:space:]] classes only).
# Usage (keep \$\( \|\| \b pieces in SINGLE quotes, splice the var in double):
#   . "$(dirname "${BASH_SOURCE[0]}")/lib/wrapper-prefix-regex.sh" 2>/dev/null \
#     || echo "<hook>: lib/wrapper-prefix-regex.sh missing" >&2
#   grep -qE '(^|;|&&|\|\|)\s*'"${WRAPPER_PREFIX_ERE-}"'git commit'
#
# The group carries its own trailing `*`, so it matches zero or more wrappers
# and callers must NOT add another quantifier.
#
# JS counterpart: ~/Broadwayscore/scripts/lib/infra-review-scope.js
# WRAPPER_COMMANDS. tests/wrapper-prefix-regex/run.sh fails if a wrapper there
# is missing here (bash/sh/zsh excepted: `bash -c "…"` hides the real command
# inside a quoted string, out of scope for these hooks' well-meaning-Claude
# threat model).
#
# Known accepted gaps (same shape as infra-review-scope.js WRAPPER_VALUE_FLAGS):
# `timeout -s KILL 30 …` / `timeout -k 5 30 …` (value flags before the
# duration) and `env -u FOO …` are not recognised. Fix them HERE, once.
#
# POSIX classes, not \s/\S, so it is portable across BSD and GNU grep -E.
WRAPPER_PREFIX_ERE='(timeout[[:space:]]+[^[:space:]]+[[:space:]]+|env([[:space:]]+[A-Za-z_][A-Za-z0-9_]*=[^[:space:]]+)*[[:space:]]+|nohup[[:space:]]+|nice[[:space:]]+(-n[[:space:]]*[^[:space:]]+[[:space:]]+)?|time([[:space:]]+-p)?[[:space:]]+|stdbuf([[:space:]]+-[ioe][[:space:]]*[^[:space:]]+|[[:space:]]+--[a-z]+=[^[:space:]]+)*[[:space:]]+|command[[:space:]]+)*'

# Self-check: a malformed ERE makes every caller's grep exit 2, which the hooks
# read as "no match" (silently disabling even bare-command blocking). Fall back
# to '' (bare-command matching) and return non-zero so the caller warns.
printf 'timeout 5 git commit\n' | grep -qE "^${WRAPPER_PREFIX_ERE}git commit" 2>/dev/null || {
  WRAPPER_PREFIX_ERE=''
  return 1 2>/dev/null || exit 1
}
