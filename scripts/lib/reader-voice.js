'use strict';

/**
 * Tom's voice for anything written TO a reader (BRO-9302). Every reader-facing
 * builder (feedback reply drafts, the "it's fixed" reply, review-submission
 * emails) reads these rules from here, and voiceProblems() is the check their
 * tests and the model-output guard run, so the rules live in one place.
 *
 * Owner, 2026-12-14 (on the Falls for Jodie draft): "It should be Hi Terrence
 * (not his last name!) And it shouldn't have a TM after Broadway Scorecard.
 * And it always uses 'we' as if it's more than just me." Earlier rules
 * (2026-12-11, BRO-9186): sign off plain "Tom", casual and warm, thank them,
 * say what happened plainly, ask for other ideas or issues.
 */

const SIGNATURE = 'Tom';

/** Rules in words, for model prompts that write reader text. */
const VOICE_RULES = [
  'Tom runs Broadway Scorecard alone, as a labor of love. Write as him: first person singular ("I", "me", "my"), never "we", "us", "our", "the team" or "our team".',
  'Casual, warm and plain, the way a friendly person writes to someone who helped him. Not formal, not corporate, not like an AI assistant.',
  'No phrases like "we apologize for any inconvenience", "rest assured", "we value your feedback", "thank you for reaching out", "I hope this email finds you well" or "please don\'t hesitate".',
  'Write "Broadway Scorecard" with no trademark sign.',
  'No em dashes.',
].join('\n');

const HONORIFICS = new Set(['mr', 'mrs', 'ms', 'miss', 'mx', 'dr', 'prof', 'sir', 'dame']);

/**
 * The first name to greet a reader by, or null when there is none worth using.
 * "Terrence Mosley" -> "Terrence"; "Dr. Jane Roe" -> "Jane"; "anonymous" -> null;
 * an email address or a lone initial -> null.
 */
const NAME_SUFFIXES = new Set(['jr', 'sr', 'ii', 'iii', 'iv', 'phd', 'md', 'esq', 'dds', 'rn', 'mba']);

function firstName(name) {
  const raw = String(name == null ? '' : name).trim();
  if (!raw || /@/.test(raw) || /^anonymous$/i.test(raw)) return null;
  // "Mosley, Ann" is surname first: greet the part after the comma (BRO-9347, "Hi Mosley").
  // Only "Surname, First": one word before the comma, and the tail is not a suffix ("Ann Lee, PhD", "Smith, Jr.").
  const comma = /^([^,\s]+),\s*([^,]+)$/.exec(raw);
  const tailFirst = comma ? comma[2].trim().split(/\s+/)[0].toLowerCase().replace(/\./g, '') : '';
  const surnameFirst = comma && !NAME_SUFFIXES.has(tailFirst);
  const words = (surnameFirst ? comma[2] : raw.replace(/,.*$/, '')).split(/[\s,]+/).filter(Boolean);
  while (words.length > 1 && HONORIFICS.has(words[0].toLowerCase().replace(/\.$/, ''))) words.shift();
  const original = words[0] || '';
  const w = original.replace(/[^\p{L}\p{M}'-]/gu, '');
  if (w.replace(/[^\p{L}]/gu, '').length < 2) return null;
  // Initials stay as written: "J.K." or "DJ" -> "JK" / "DJ", never "Jk" (BRO-9347).
  // Two or three capitals with dots, or with no vowel, are initials; "AL" or "ED" is a name.
  if (/^\p{Lu}{2,3}$/u.test(w) && (/\./.test(original) || !/[AEIOU]/.test(w))) return w;
  // "TERRENCE" or "terrence" -> "Terrence"; leave mixed case (McKenzie) alone.
  return w === w.toUpperCase() || w === w.toLowerCase() ? w.charAt(0).toUpperCase() + w.slice(1).toLowerCase() : w;
}

function greeting(name) {
  const first = firstName(name);
  return first ? `Hi ${first},` : 'Hi there,';
}

/**
 * What breaks Tom's voice in a piece of reader-facing text. [] when it is fine.
 * @param {string} text
 * @param {{fullName?: string}} [opts] the reader's full name, to catch a greeting that uses it
 */
function voiceProblems(text, { fullName = null } = {}) {
  const s = String(text || '');
  const out = [];
  if (/[™™]|\(TM\)/.test(s)) out.push('trademark sign');
  if (/\b(?:we|we're|we've|we'll|we'd|us|our|ours|ourselves)\b/i.test(s.replace(/\bU\.?S\.?\b/g, ''))) out.push('"we/us/our" (Tom writes as "I")');
  if (/\b(?:the|our) team\b/i.test(s)) out.push('"the team"');
  if (/—/.test(s)) out.push('em dash');
  if (/apologi[sz]e for any inconvenience|rest assured|value your feedback|thank you for reaching out|hope this (?:email|message) finds you|don't hesitate/i.test(s)) out.push('corporate phrase');
  const hi = s.match(/^(?:Hi|Hello|Dear)\s+([^,\n]+),/);
  if (hi && hi[1].trim().split(/\s+/).length > 1) out.push(`greets by full name ("${hi[1].trim()}")`);
  if (fullName && hi && firstName(fullName) && hi[1].trim() !== firstName(fullName)) out.push('greeting is not the first name');
  if (/^Dear\b/.test(s)) out.push('formal "Dear" greeting');
  if (/\bThomas\b/.test(s)) out.push('signed "Thomas"');
  return out;
}

module.exports = { SIGNATURE, VOICE_RULES, firstName, greeting, voiceProblems };
