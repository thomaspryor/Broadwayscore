# BRO-9484 state (2026-12-18, session hit its time budget)

## Done
- Landed on main (land.yml run 50324620572): mergeTheatreRecordIntoExisting now lifts an ensemble
  wrong_show/wrong_production rejection when the fresh TR text is the stored text with the run-on tail
  cut (scripts/lib/review-text-identity.js isRunOnTailCut; test review-text-identity.bro9484.test.mjs).
  Before this, a re-run could only recover a file whose opening changed or whose old text had a header line.
- Replay (stored text -> cutAtProductionHeader -> merge) over all 449 rejected TR files: 99 cut, 89 would lift.
- 5-show test: review-refresh.yml run 50328849447 (tr_show_filter=all-about-eve-west-end-2019,
  be-more-chill-west-end-2021,love-love-love-west-end-2012,king-lear-west-end-2018,queen-anne-west-end-2017). Green, but
  **0 files lifted**.

## Why 0 (the open question)
The live PDF re-extraction does not produce the cut text the replay predicted. Example:
all-about-eve-west-end-2019/daily-mail--patrick-marmion.json was MERGED, and its fullText is byte-identical
before and after (3646 chars), so parsePdfReviews on the real PDF still returns the run-on text even though
cutAtProductionHeader(storedText.split(/\n|\f/), 'All About Eve') cuts it. Either parsePdfReviews' line shape
(-raw / default mode, "heading not found in a 13-production issue") differs from the stored text's lines, or
the cut is not applied in the mode that produced the review. queen-anne-west-end-2017 got no "Found:" line at all.

## Next
1. Reproduce locally on the one file: download the TR PDF for All About Eve (theatreRecordUrl on the file),
   run parsePdfReviews/parseRawPdfReviews/parseDefaultPdfReviews and diff against the stored text; find
   which mode yields Marmion's review and why the cut misses it (needs TR_EMAIL/TR_PASSWORD from .env).
2. Fix the parser, re-run `node --test scripts/lib/tr-pdf-parse.test.mjs scripts/lib/tr-text-bleed.test.mjs`.
3. Re-dispatch the same 5 shows: `gh workflow run review-refresh.yml --ref main -f tr_show_filter=<5 ids>`.
   Per-show TR extraction runs about 30s; the job takes about 40 min of its 45 min limit (rebuild dominates), so batch about 15 shows per run.
4. Show list: /tmp/bro9484/rows.json (or re-run the probe: node /tmp/bro9484/probe.js <repo> <review-texts>).

## Replay probe (/tmp/bro9484/probe.js)
```js
const fs=require('fs'),path=require('path');
const W=process.argv[2], RT=process.argv[3];
const {cutAtProductionHeader}=require(W+'/scripts/lib/tr-pdf-parse');
const {mergeTheatreRecordIntoExisting}=require(W+'/scripts/lib/review-text-identity');
const shows=JSON.parse(fs.readFileSync(W+'/data/shows.json','utf8'));const title={};(shows.shows||shows).forEach(s=>title[s.id]=s.title);
const rows=[];const reasons={};
for(const d of fs.readdirSync(RT)){const dp=path.join(RT,d);if(!fs.statSync(dp).isDirectory()||d.startsWith('_')||d.startsWith('.'))continue;
 for(const f of fs.readdirSync(dp)){if(!f.endsWith('.json'))continue;let j;try{j=JSON.parse(fs.readFileSync(path.join(dp,f),'utf8'))}catch{continue}
  const isTR=j.source==='theatre-record'||(j.sources||[]).includes('theatre-record');
  if(!isTR)continue;
  const r=j.rejectionReason; if(r!=='wrong_show'&&r!=='wrong_production')continue;
  const k=r+'|'+j.rejectedBy+'|'+(j.trNoRecordForProduction?'norec':'');reasons[k]=(reasons[k]||0)+1;
  const lines=String(j.fullText||'').split(/\n|\f/);const cut=cutAtProductionHeader(lines,title[d]||j.showTitle).join('\n').trim();
  const cuts=cut.length<String(j.fullText||'').trim().length;
  let swap=false; if(cuts&&cut){const m=mergeTheatreRecordIntoExisting(j,{fullText:cut,contentTier:j.contentTier});swap=m.fullText!==j.fullText}
  rows.push({show:d,f,r,cuts,swap,src:j.source});
 }}
console.log('total',rows.length,reasons);
console.log('cut by new parser',rows.filter(x=>x.cuts).length,'| merge would swap',rows.filter(x=>x.swap).length);
const byR={};rows.filter(x=>x.cuts).forEach(x=>{const k=x.r+(x.swap?' swap':' NOswap');byR[k]=(byR[k]||0)+1});console.log(byR);
fs.writeFileSync('/tmp/bro9484/rows.json',JSON.stringify(rows,null,1));
```
