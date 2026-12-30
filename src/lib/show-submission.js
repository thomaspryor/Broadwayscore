const { isEmailFormat } = require('./email-format.js');

const OPENING = 'Please add this show.';

/** Kinds of run: the value the router reads and the words the reader sees. */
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

/** The title alone; a title that is nothing but a kind of run stays as typed. */
const cleanTitle = (v) => clean(v, 150).replace(MARKET_SUFFIX_RE, '') || clean(v, 150);

/**
 * The form's answers as the feedback pipeline stores them: the message has one labelled line per answer, so
 * parseShowSubmission can read them back exactly wherever only `show` and `message` survive.
 */
function toFeedbackFields(values) {
  const title = cleanTitle(values.show);
  const kind = (RUN_KINDS.find(([k]) => k === values.kind) || [])[1] || '';
  const when = clean(values.when, 120);
  const link = clean(values.link, 500);
  const message = [
    OPENING,
    `Title: ${title}`,
    `Where it plays: ${kind}`,
    `Theater and city: ${clean(values.venue, 200)}`,
    when && `Dates: ${when}`,
    link && `Link: ${link}`,
  ].filter(Boolean).join('\n');
  return { category: 'missing-show', show: `${title} (${kind})`, message, email: clean(values.email, 254) };
}

const KIND_LABELS = RUN_KINDS.map(([, label]) => label).join('|');
const submissionRe = (any, gap) => new RegExp(
  `^\\s*${OPENING.replace('.', '\\.')}${gap}Title: (${any}+?)${gap}Where it plays: (${KIND_LABELS})${gap}Theater and city: (${any}+?)(?:${gap}Dates: (${any}+?))?(?:${gap}Link: (\\S+))?\\s*$`);
// One answer a line; the second reads the same message with its line breaks flattened to spaces.
const SUBMISSION_RES = [submissionRe('[^\\n]', '\\r?\\n'), submissionRe('.', '\\s+')];

/** {title, kind, venue, when, link} from a message this form wrote, else null. */
function parseShowSubmission(message) {
  const m = SUBMISSION_RES.reduce((found, re) => found || re.exec(String(message || '')), null);
  if (!m) return null;
  return { title: m[1], kind: RUN_KINDS.find(([, label]) => label === m[2])[0], venue: m[3].trim(), when: (m[4] || '').trim(), link: m[5] || '' };
}

module.exports = { RUN_KINDS, SHOW_SUBMISSION_FIELDS, toFeedbackFields, parseShowSubmission };
