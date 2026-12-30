const { isEmailFormat } = require('./email-format.js');

/** Kind of run -> what the feedback router reads after the title ("X (UK Tour)"). */
const RUN_KINDS = [
  ['broadway', 'Broadway'],
  ['off-broadway', 'Off-Broadway'],
  ['west-end', 'West End'],
  ['off-west-end', 'Off-West End'],
  ['us-tour', 'US tour'],
  ['uk-tour', 'UK tour'],
  ['regional', 'Regional'],
  ['other', 'Somewhere else'],
];

// DOM order, so the first invalid field is the first one on screen.
const SHOW_SUBMISSION_FIELDS = [
  { name: 'show', message: 'Please enter the show name.', isValid: (v) => v.trim().length > 0 },
  { name: 'kind', message: 'Please pick where it plays.', isValid: (v) => RUN_KINDS.some(([k]) => k === v) },
  { name: 'venue', message: 'Please enter the theater or city.', isValid: (v) => v.trim().length > 0 },
  { name: 'link', message: 'Please enter a full link, or leave it blank.', isValid: (v) => !v.trim() || /^(https?:\/\/)?[^\s/]+\.[^\s]{2,}$/i.test(v.trim()) },
  { name: 'email', message: 'Please enter a valid email address, or leave it blank.', isValid: (v) => !v.trim() || isEmailFormat(v.trim()) },
];

// "Oklahoma! (Regional)": the reader wrote the kind of run into the title as well.
const MARKET_SUFFIX_RE = /\s*\((?:regional|broadway|off[- ]?broadway|(?:off[- ])?west[- ]end|(?:us|uk|national) tour)\)$/i;

const clean = (v, max) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, max);

/**
 * The form's answers as the feedback pipeline reads them. The title stays alone in `show`, with the kind of run
 * after it, because the router (scripts/lib/content-request-routing.js) splits that field into title and market.
 */
function toFeedbackFields(values) {
  const title = clean(values.show, 150).replace(MARKET_SUFFIX_RE, '');
  const kind = (RUN_KINDS.find(([k]) => k === values.kind) || [])[1] || '';
  const named = kind && values.kind !== 'other' ? `${title} (${kind})` : title;
  const venue = clean(values.venue, 200).replace(/[.\s]+$/, '');
  const when = clean(values.when, 120).replace(/[.\s]+$/, '');
  const link = clean(values.link, 500);
  const message = [
    `Please add ${title}.`,
    `${named} plays at ${venue}.`,
    when && `When: ${when}.`,
    link && `Link: ${link}`,
  ].filter(Boolean).join(' ');
  return { category: 'missing-show', show: named, message, email: clean(values.email, 254) };
}

module.exports = { RUN_KINDS, SHOW_SUBMISSION_FIELDS, toFeedbackFields };
