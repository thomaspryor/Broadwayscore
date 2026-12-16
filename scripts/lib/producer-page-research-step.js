// BRO-9378: the research-prompt step that sends deep research to producer and
// general-manager portfolio pages. A producer's own site can post "recouped" or
// a capitalization before any trade outlet does (Paranormal Activity, OFFSCRIPT
// Theatricals' portfolio page, BRO-9171); daily research never looked there.
function producerPageStep(title) {
  return `**Producer and general-manager portfolio pages** — find the lead producers, the producing company and the general manager (Playbill, the show's official site, its credits or legal pages), then open each one's own site: a "productions", "portfolio", "our shows" or "news" page. Search site:<producer domain> "${title}" recouped OR recoupment OR "paid back" OR capitalization. A producer page that says the show has recouped is a recoupment claim: report recouped true with that page's URL as recoupedSource (it is flagged for review, never auto-applied). Cite only the page itself.`;
}
module.exports = { producerPageStep };
