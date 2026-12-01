#!/usr/bin/env node
'use strict';
// BRO-8606: declare tourLegs for same-production tour stops + manually clear their ensemble tour-rejections.
// Usage: node scripts/apply-tour-legs-bro8606.js [--write]
const fs = require('fs');
const path = require('path');
const { applyContaminationAllow } = require('./lib/contamination-allow-signal');
const SHOWS = path.join(__dirname, '..', 'data', 'shows.json');
const RT = process.env.REVIEW_TEXTS_DIR || path.join(__dirname, '..', 'data', 'review-texts');
const write = process.argv.includes('--write');
const WHY = (what, url) => `BRO-8606: ${what}; tourLegs declared on the show with corroboration ${url}. Ensemble wrong_production verdict was a tour-vs-sit-down false positive.`;
const PLAN = {
  'fences-off-west-end-2026': {
    leg: { startDate: '2026-09-11', endDate: '2026-10-03', venue: 'UK Tour pre-London (Leeds Playhouse 11-26 Sep, Oxford Playhouse 30 Sep-3 Oct)', source: 'Headlong/Leeds Playhouse/Lyric Hammersmith/HOME co-production, director Daniel Bailey, cast Ray Fearon + Madeline Appiah; leedsplayhouse.org.uk + oxfordplayhouse.com', corroborationUrl: 'https://lyric.co.uk/principal-cast-announced-for-fences/' },
    files: ['myviewfromthestalls--unknown', 'oxfordshire-guardian--samantha-mcgregor', 'times-uk--holly-williams'],
  },
  'the-importance-of-being-oscar-off-west-end-2026': {
    leg: { startDate: '2026-06-01', endDate: '2026-07-21', venue: 'UK Tour pre-London (Eastbourne Devonshire Park, Malvern 1-3 Jul, Darlington Hippodrome 14-16 Jul)', source: 'Fairy Powered/Original Theatre/Reading Rep tour of the same Michael Fentiman production starring Alastair Whatley that ends at Park Theatre 22 Jul-22 Aug 2026; BroadwayWorld 2026-02-02', corroborationUrl: 'https://fairypoweredproductions.com/micheal-mac-liammoirs-the-importance-of-being-oscar-directed-by-michael-fentiman-and-starring-alastair-whatley/' },
    files: ['fairypoweredproductions--fairypoweredproductions', 'stagesideuk--unknown', 'unknownkentandsussex--maria-bligh'],
  },
  'derren-brown-only-human-off-west-end-2026': {
    leg: { startDate: '2026-03-24', endDate: '2026-08-01', venue: 'UK & Ireland Tour pre-West End (incl. Belfast Grand Opera House 19-23 May, Birmingham Hippodrome 2-13 Jun)', source: 'ATG tickets tour listing 24 Mar-1 Aug 2026; same Only Human production transfers to Apollo Theatre 10 Oct 2026; BroadwayWorld 2026-04-22', corroborationUrl: 'https://www.atgtickets.com/shows/derren-brown-only-human' },
    files: ['curtain-call-reviews--unknown', 'pastiebap--laura-caldwell'],
  },
  'gang-of-three-off-west-end-2026': {
    leg: { startDate: '2026-10-13', endDate: '2026-11-21', venue: 'UK Tour post-King\'s Head (Richmond Theatre 13-17 Oct, Oxford, Cambridge, Chichester, Guildford)', source: 'Same cast (Alan Cox, Hywel Morgan, Colin Tierney) reprise King\'s Head roles; BroadwayWorld 2026-06-23', corroborationUrl: 'https://www.broadwayworld.com/article/THE-GANG-OF-THREE-to-Embark-on-UK-Tour-20260623' },
    files: ['chiswickcalendar--tom-apperley', 'londontheatre1--john-groves'],
  },
};
const raw = JSON.parse(fs.readFileSync(SHOWS, 'utf8'));
const arr = Array.isArray(raw) ? raw : raw.shows;
const today = new Date().toISOString().slice(0, 10);
for (const [id, p] of Object.entries(PLAN)) {
  const show = arr.find((s) => s.id === id);
  if (!show) throw new Error('no show ' + id);
  if (!Array.isArray(show.tourLegs) || !show.tourLegs.length) show.tourLegs = [p.leg];
  for (const f of p.files) {
    const fp = path.join(RT, id, f + '.json');
    const d = JSON.parse(fs.readFileSync(fp, 'utf8'));
    if (d.wrongProductionManualClear) { console.log('already cleared', id, f); continue; }
    const reason = WHY(`tour stop of the SAME production as ${show.title} at ${show.venue}`, p.leg.corroborationUrl);
    d.wrongProduction = false; d.wrongShow = false; d.wrongProductionManualClear = true;
    d.manualContentTier = 'complete'; d.contentTier = 'complete'; d.contentTierReason = 'Full review text';
    d.contentVerification = { isValid: true, wrongProduction: false, wrongArticle: false, confidence: 'manual', verifiedBy: `manual-${today}`, reasoning: reason };
    d.manualClearReason = reason; d.manualClearAt = new Date().toISOString();
    for (const k of ['rejectedAt', 'rejectedBy', 'rejectionReason', 'rejectionReasoning', 'rejectionAgreeCount', 'incompleteReason', 'incompleteDetail', 'wrongProductionReason', 'wrongProductionProvenance', 'wrongProductionNote']) delete d[k];
    applyContaminationAllow(d, 'tour', `BRO-8606 manual ${today}: declared tourLegs covers this stop`);
    d.allowEarlyDate = true;
    console.log(write ? 'CLEAR' : 'would clear', id, f);
    if (write) fs.writeFileSync(fp, JSON.stringify(d, null, 2) + '\n');
  }
}
if (write) fs.writeFileSync(SHOWS, JSON.stringify(raw, null, 2) + (Array.isArray(raw) ? '\n' : '\n'));
