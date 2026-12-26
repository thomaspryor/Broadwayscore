'use strict';

const { isPlaceholderSynopsis, MIN_SYNOPSIS_LENGTH } = require('../opening-night-completeness.js');

const name = 'placeholder-synopsis';
const description = 'Synopsis is empty, matches a known LLM-template placeholder phrase, or is too thin to be useful';

const SKIP_STATUSES = new Set(['closed']);

/**
 * @param {Object} show
 * @param {import('./types').CheckContext} context
 * @returns {import('./types').CheckResult}
 */
function run(show, context) {
  if (SKIP_STATUSES.has(show.status)) {
    return { ok: true, severity: 'ok', message: `Status is ${show.status} — synopsis completeness not checked` };
  }

  if (!isPlaceholderSynopsis(show.synopsis)) {
    return { ok: true, severity: 'ok', message: `Synopsis present (${show.synopsis.trim().length} chars)` };
  }

  const text = (show.synopsis || '').trim();
  const reason = !text
    ? 'empty'
    : text.length < MIN_SYNOPSIS_LENGTH
      ? `too thin (${text.length} chars, min ${MIN_SYNOPSIS_LENGTH})`
      : 'matches a known placeholder phrase';

  const message = `synopsis for ${show.id} is ${reason} — write a specific 2-3 sentence synopsis from the show's press materials`;

  return {
    ok: false,
    severity: 'warning',
    message,
    details: {
      showId: show.id,
      synopsis: show.synopsis || null,
      reason,
      // BRO-9542: run the synopsis fixer first, alert only if it could not fix
      // the row. This used to alert at once, so a show added days before (or
      // after) its opening filed a card before the daily fixer ever saw it
      // (Cirque Alice: added 15:53, alerted 16:53, fixed by the next daily run
      // on its first try). batchInput: shows flagged together share one run, as
      // the target workflow's concurrency group keeps only one run waiting.
      remediation: {
        kind: 'workflow',
        key: `placeholder-synopsis:${show.id}`,
        workflow: 'backfill-historical-metadata.yml',
        inputs: { shows: show.id },
        batchInput: 'shows',
        reason: `synopsis is ${reason}`,
        // Attempts spent: the same row name and condition key as before, so
        // the digest, the recurrence detector and
        // check-alert-condition-absent.js still recognise it.
        exhaustedAlert: {
          conditionKey: `opening-night-placeholder-synopsis-${show.id}`,
          title: `Placeholder synopsis on ${show.title || show.id}`,
          description: message,
        },
      },
    },
  };
}

module.exports = { name, description, run };
