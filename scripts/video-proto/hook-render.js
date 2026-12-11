#!/usr/bin/env node
// shared-art-guard-ok: only reads the site poster; never writes show art (BRO-7390 coverage test)
// Hook-first score video (BRO-9117; the owner approved this look on 2026-12-11: "They're pretty good ... good to go").
// The Critic Score counts up from 0 and lands as the voice says it, the tier label slams in in its tier color, a fact
// chip slides in, then the critics' split fills a bar and three pull quotes pop in one at a time, critics and
// audiences face off, and the closing question lands. The poster fills the background. Karaoke captions follow the
// voice. Sound: the groove bed plus a soft tick, pop or chime on each animation (owner: "a little softer").
// Every channel gets its own render: the scene sits inside that app's safe area (safe-zones.js, owner 2026-11-01).
// usage: node hook-render.js <outDir> <name> --channel=<tiktok|youtube|instagram|facebook>  -> <outDir>/hook-<channel>.mp4
const fs = require('fs'), path = require('path'), { spawn, execFileSync } = require('child_process');
const { getScoreTierId } = require('../lib/score-tiers.js');
const { reviewHash } = require('./copyreview.js');
const { slim, audienceGradeOf, art } = require('./showdata.js');
const { synth } = require('./audio.js');
const SZ = require('./safe-zones.js');
const { W } = require('./voscript.js');
const { foldDiacritics } = require('../lib/title-match.js');

const ROOT = path.resolve(__dirname, '..', '..');
const TEMPO = 1.06, TAIL = 1.8, FPS = 30;
const SFX_GAIN = 0.6; // about 4.4 dB under the approved samples (owner 2026-12-11: make the dings "a little softer")
const BED_GAIN = 0.55; // the approved samples' bed level, unchanged
const REF_W = 328, REF_H = 430; // the scene's own size, scaled into each app's safe area
const stageJs = fs.readFileSync(path.join(__dirname, 'stage.js'), 'utf8');
const constOf = n => { const m = stageJs.match(new RegExp('const ' + n + ' = (\\{[^}]+\\})')); if (!m) throw new Error(`stage.js has no ${n}`); return Function(`return (${m[1]})`)(); };
const TIER_COLOR = constOf('TIER_COLOR'), TIER_CLASS = constOf('TIER_CLASS'), BAR_COL = constOf('BAR_COL');
const CROWN = (stageJs.match(/const CROWN = '([^']*)'/) || [, ''])[1];
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
const fold = s => String(s).replace(/[’‘]/g, "'").replace(/[“”]/g, '"');

/** Lowercase letters and digits only; a number becomes its spoken words ("87" -> "eightyseven"). */
const key = t => { const s = foldDiacritics(String(t)).toLowerCase().replace(/[’']/g, ''); const d = s.replace(/[^a-z0-9]/g, ''); return /^\d{1,3}$/.test(d) && +d <= 100 ? W(+d).replace(/[^a-z]/g, '') : d; };

/**
 * Times for each word of the script, from the transcription of the voice. The script keeps its own spelling and
 * punctuation (whisper drops accents, capitals and hyphens); where the two disagree, words in between share the time.
 * Returns [{w, a, b, end}] in seconds of the sped-up voice.
 */
function alignWords(script, heard, tempo = TEMPO) {
  const toks = String(script).replace(/\[[a-z ]+\]/gi, ' ').trim().split(/\s+/).filter(Boolean);
  const S = toks.map(key), H = heard.map(w => key(w.word)), out = new Array(toks.length).fill(null);
  let i = 0, j = 0;
  const join = (arr, from, n) => arr.slice(from, from + n).join('');
  while (i < S.length && j < H.length) {
    if (!S[i]) { i++; continue; }
    if (!H[j]) { j++; continue; }
    if (S[i] === H[j]) { out[i] = [heard[j].start, heard[j].end]; i++; j++; continue; }
    let k = 2, hit = false;
    for (; k <= 4 && !hit; k++) {
      if (join(H, j, k) === S[i]) { out[i] = [heard[j].start, heard[j + k - 1].end]; i++; j += k; hit = true; }
      else if (join(S, i, k) === H[j]) { const a = heard[j].start, b = heard[j].end; for (let m = 0; m < k; m++) out[i + m] = [a + (b - a) * m / k, a + (b - a) * (m + 1) / k]; i += k; j++; hit = true; }
    }
    if (hit) continue;
    let best = null; // resync: the nearest pair of equal words ahead
    for (let di = 0; di <= 4 && !best; di++) for (let dj = 0; dj <= 4; dj++) if ((di || dj) && S[i + di] && S[i + di] === H[j + dj]) { best = [di, dj]; break; }
    if (best) { i += best[0]; j += best[1]; } else { i++; j++; } // no match nearby: leave this word to the gap filler, keep aligning the rest
  }
  // words left without a time share the gap between their timed neighbours
  const lastEnd = heard.length ? heard[heard.length - 1].end : 0;
  for (let x = 0; x < out.length; x++) if (!out[x]) {
    let y = x; while (y < out.length && !out[y]) y++;
    const a = x ? out[x - 1][1] : 0, b = y < out.length ? out[y][0] : lastEnd, n = y - x;
    for (let m = 0; m < n; m++) out[x + m] = [a + (b - a) * m / n, a + (b - a) * (m + 1) / n];
    x = y - 1;
  }
  return toks.map((w, x) => ({ w, a: out[x][0] / tempo, b: out[x][1] / tempo, end: /[.!?]["'”’)]*$/.test(w) }));
}

/** Caption chunks: up to four words, broken at a sentence end or after a comma. */
function chunksOf(words) {
  const chunks = []; let cur = [];
  words.forEach(w => { cur.push(w); if (w.end || cur.length >= 4 || (/,$/.test(w.w) && cur.length >= 2)) { chunks.push(cur); cur = []; } });
  if (cur.length) chunks.push(cur);
  return chunks;
}

/**
 * Scene times from the voice: the score lands when the voice says it (the count itself stays quick, 0.7 to 1.1 s),
 * the header holds a beat, the quotes share the middle, the audience card comes about two thirds through, and the
 * question card lands with the question. Pure.
 */
function timeline({ words, score, question, nQuotes, hasAud, gold }) {
  // the spoken score can span tokens ("one hundred"): match one to three words joined
  const sk = key(W(score));
  let k = -1, kn = 1;
  for (let i = 0; i < words.length && k < 0; i++) for (let n = 1; n <= 3; n++) if (words.slice(i, i + n).map(w => key(w.w)).join('') === sk) { k = i; kn = n; break; }
  if (k < 0) throw new Error(`the voice never says the score (${W(score)})`);
  const qn = String(question).trim().split(/\s+/).length, kq = words.length - qn;
  if (kq < k + kn) throw new Error('cannot find the closing question in the voice');
  const land = words[k].a, qT = words[kq].a, dur = words[words.length - 1].b + TAIL;
  const cnt = Math.min(3, Math.max(0.7, land - 0.05)), s2 = cnt + 1.6; // lands as the score is said, after a long title too
  const audT = hasAud ? +(s2 + (qT - s2) * 0.66).toFixed(2) : qT;
  const n = Math.max(1, nQuotes), gap = Math.max(0.4, (audT - s2 - 1.0) / n), qs = Array.from({ length: nQuotes }, (_, i) => +(s2 + 0.5 + i * gap).toFixed(2));
  const ev = [];
  for (let i = 0; i < 14; i++) ev.push({ t: i * cnt / 14, k: 'tick', p: i / 14 });
  ev.push({ t: cnt, k: gold ? 'chime' : 'pop' });
  qs.forEach(t => ev.push({ t, k: 'pop' }));
  if (hasAud) ev.push({ t: audT + 0.2, k: 'pop' }, { t: audT + 1.0, k: 'pop' });
  ev.push({ t: qT, k: 'pop' });
  return { T: { land: cnt, s2, qs, audT, qT, dur, hasAud }, ev };
}

/** The quote as shown: the excerpt, with an ellipsis where the critic's line goes on. Throws if it is not verbatim. */
function quoteShown(full, ex) {
  const f = fold(full), e = fold(ex), i = f.indexOf(e);
  if (i < 0) throw new Error(`pull quote is not the critic's own words: ${ex.slice(0, 60)}`);
  const rest = f.slice(i + e.length).replace(/^[\s.]+$/, '');
  return (i > 0 ? '…' : '') + ex + (rest ? '…' : '');
}

function page(D, place, capBox) {
  return `<!doctype html><meta charset=utf-8><style>${fs.readFileSync(path.join(__dirname, 'stage.css'), 'utf8')}
#stage{font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;overflow:hidden}
.bg{position:absolute;inset:-4%;background:url('${D.poster}') center top/cover;filter:brightness(.42)}
.fade{position:absolute;inset:0;background:linear-gradient(180deg,rgba(15,15,20,.2) 0%,rgba(15,15,20,.45) 35%,rgba(15,15,20,.92) 72%,#0f0f14 95%)}
.abs{position:absolute}
#content{position:absolute;left:${place.x}px;top:${place.y}px;width:${REF_W}px;height:${REF_H}px;transform:scale(${place.s});transform-origin:0 0}
.top{top:0;left:0;right:0;text-align:center}
.hero{top:34px;left:0;right:0;display:flex;flex-direction:column;align-items:center;gap:8px;transform-origin:50% 0}
.t{font-weight:800;text-align:center;padding:0 6px;text-shadow:0 2px 14px rgba(0,0,0,.7)}
.lab{font-weight:900;font-size:22px;letter-spacing:.05em;text-transform:uppercase;text-shadow:0 2px 12px rgba(0,0,0,.8)}
.chip{padding:6px 14px;border-radius:999px;background:rgba(15,15,20,.78);border:1px solid rgba(255,255,255,.18);font-weight:700;font-size:14px;white-space:nowrap}
.zone{top:176px;left:0;right:0}
.bar{display:flex;height:12px;border-radius:999px;overflow:hidden;background:rgba(255,255,255,.08)}.bar div{height:100%}
.legend{display:flex;justify-content:center;gap:10px;margin-top:6px;font-size:11.5px;font-weight:700;color:#e5e7eb}
.legend i{display:inline-block;width:8px;height:8px;border-radius:2px;margin-right:4px}
.qc{margin-top:7px;display:flex;gap:10px;align-items:center;padding:9px 11px;border-radius:14px;background:rgba(24,24,32,.94);border:1px solid rgba(255,255,255,.12);box-shadow:0 8px 24px rgba(0,0,0,.45);opacity:0}
.qc .score-badge{width:40px;height:40px;font-size:17px;border-radius:10px;flex:none;display:flex;align-items:center;justify-content:center}
.qt{font-size:14px;font-weight:600;line-height:1.28;color:#f4f4f5}.qo{font-size:11.5px;font-weight:800;color:#a1a1aa;margin-top:3px;letter-spacing:.03em;text-transform:uppercase}
.vs{top:196px;left:0;right:0;display:flex;justify-content:center;gap:16px;opacity:0}
.side{width:142px;padding:16px 8px 14px;border-radius:18px;background:rgba(24,24,32,.94);border:1px solid rgba(255,255,255,.12);display:flex;flex-direction:column;align-items:center;gap:10px}
.side .h{font-size:12px;font-weight:800;letter-spacing:.08em;color:#d4d4d8}
.grade{width:76px;height:76px;border-radius:16px;display:flex;align-items:center;justify-content:center;font-size:34px;font-weight:900}
.q{top:226px;left:6px;right:6px;padding:18px 16px;border-radius:18px;background:rgba(20,20,28,.95);border:2px solid ${D.color};text-align:center;font-weight:800;font-size:22px;line-height:1.25;box-shadow:0 10px 40px rgba(0,0,0,.6);opacity:0}
.cta{top:396px;left:0;right:0;text-align:center;font-weight:700;font-size:15px;color:#d4a574;opacity:0}
#cap{position:absolute;left:${capBox.left}px;width:${capBox.right - capBox.left}px;top:${capBox.top}px;height:${capBox.bottom - capBox.top}px;display:flex;align-items:flex-end;justify-content:center;text-align:center;font-weight:900;font-size:23px;line-height:1.25;text-shadow:0 3px 14px rgba(0,0,0,.9)}
#cap span{display:inline-block}
.prog{bottom:0;left:0;height:4px;background:${D.color}}
</style>
<div id=stage><div class=bg id=bg></div><div class=fade></div>
<div id=content>
<div class="abs top"><span class="lockup" style="font-size:15px"><span style="color:#fafafa">${esc(D.brand)}</span> <span class="text-gradient">Scorecard</span></span></div>
<div class="abs hero" id=hero><div class=t id=title style="font-size:${D.title.length > 22 ? 18 : D.title.length > 16 ? 21 : 26}px">${esc(D.title)}</div>
<div style="position:relative"><div class="crown" id=crown style="top:-6px;opacity:0">${CROWN}</div><div class="score-badge bw-lg score-none" id=badge>0</div></div>
<div class=lab id=lab style="color:${D.color};opacity:0">${esc(D.label)}</div><div class=chip id=chip style="opacity:0">${esc(D.chip)}</div></div>
<div class="abs zone" id=zone style="opacity:0"><div style="text-align:center;font-size:11.5px;font-weight:800;color:#d4d4d8;margin-bottom:5px;letter-spacing:.06em">HOW THE CRITICS SPLIT</div>
<div class=bar id=bar></div><div class=legend id=legend></div>
${D.quotes.map((q, i) => `<div class=qc id=qc${i}><div class="score-badge ${q.cls}">${q.s}</div><div><div class=qt>${esc(q.shown)}</div><div class=qo>${esc(q.o)}</div></div></div>`).join('')}</div>
${D.aud ? `<div class="abs vs" id=vs><div class=side id=sa><div class=h>CRITICS</div><div class="score-badge bw-lg ${D.cls}" style="width:76px;height:76px;font-size:32px">${D.score}</div><div style="font-size:12px;font-weight:800;color:${D.color}">${esc(D.label)}</div></div>
<div class=side id=sb><div class=h>AUDIENCES</div><div class=grade style="background:${D.aud.color};color:${D.aud.textColor}">${esc(D.aud.grade)}</div><div style="font-size:12px;font-weight:800;color:#d4d4d8">Audience grade</div></div></div>` : ''}
<div class="abs q" id=q>${esc(D.question)}</div>
<div class="abs cta" id=cta>${esc(D.domain)}</div></div>
<div id=cap></div><div class="abs prog" id=prog></div></div>
<script>
const D=${JSON.stringify({ T: D.T, chunks: D.chunks, score: D.score, cls: D.cls, c: D.c, color: D.color, gold: D.gold, nq: D.quotes.length, TC: D.TC })},BC=${JSON.stringify(BAR_COL)};
const cl=(x,a=0,b=1)=>Math.min(b,Math.max(a,x)),seg=(t,a,b)=>cl((t-a)/(b-a)),eo=x=>1-Math.pow(1-x,3),eio=x=>x<.5?4*x*x*x:1-Math.pow(-2*x+2,3)/2;
const back=x=>{const c1=1.9,c3=c1+1;return 1+c3*Math.pow(x-1,3)+c1*Math.pow(x-1,2)};
const $=id=>document.getElementById(id),K=['rave','positive','mixed','negative'],LBL={rave:'Rave',positive:'Positive',mixed:'Mixed',negative:'Negative'};
const fy=(el,o,y=0,s=1)=>{if(!el)return;el.style.opacity=o;el.style.transform='translateY('+y+'px) scale('+s+')'};
const N=K.reduce((a,k)=>a+(D.c[k]||0),0);
window.update=t=>{const T=D.T;
 $('bg').style.transform='scale('+(1.0+0.12*t/T.dur)+') translateY('+(-10*t/T.dur)+'px)';
 const cp=seg(t,0,T.land),v=Math.round(D.score*eo(cp)),b=$('badge');
 b.textContent=v;b.className='score-badge bw-lg '+(cp>=1?D.cls:(v<1?'score-none':D.TC[v]));
 const pop=t>=T.land?1+0.25*Math.sin(Math.PI*seg(t,T.land,T.land+0.4)):1;b.style.transform='scale('+(1.15*pop)+')';
 $('crown').style.opacity=D.gold&&t>=T.land?1:0;
 const lp=seg(t,T.land,T.land+0.35);fy($('lab'),lp,0,1.6-0.6*back(lp));
 fy($('title'),1,-12*(1-eo(seg(t,0,0.3))));
 const ch=seg(t,T.land+0.5,T.land+0.9);$('chip').style.opacity=ch;$('chip').style.transform='translateX('+(70*(1-eo(ch)))+'px)';
 const sh=eio(seg(t,T.s2-0.4,T.s2));$('hero').style.transform='translateY('+(-8*sh)+'px) scale('+(1-0.2*sh)+')';$('chip').style.display=sh>0.5?'none':'';
 const zin=seg(t,T.s2-0.2,T.s2+0.2),zout=1-seg(t,T.audT-0.3,T.audT);$('zone').style.opacity=Math.min(zin,zout);
 const fill=eo(seg(t,T.s2,T.s2+1.1));let acc=0;
 $('bar').innerHTML=N?K.filter(k=>D.c[k]).map(k=>{const w=D.c[k]/N*100,s=cl(fill*100-acc,0,w);acc+=w;return '<div style="width:'+s+'%;background:'+BC[k]+'"></div>'}).join(''):'';
 $('legend').innerHTML=K.filter(k=>D.c[k]).map((k,i)=>'<span style="opacity:'+seg(fill,i*.2,i*.2+.3)+'"><i style="background:'+(k==='rave'?'#FFD700':BC[k])+'"></i>'+D.c[k]+' '+LBL[k]+'</span>').join('');
 T.qs.forEach((qt,i)=>{const x=seg(t,qt,qt+0.35);fy($('qc'+i),x,26*(1-eo(x)),0.85+0.15*back(x))});
 if(T.hasAud){const vin=seg(t,T.audT,T.audT+0.35),vout=1-seg(t,T.qT-0.25,T.qT);$('vs').style.opacity=Math.min(vin,vout);
  const a=seg(t,T.audT+0.1,T.audT+0.45),bb=seg(t,T.audT+0.9,T.audT+1.25);fy($('sa'),a,30*(1-eo(a)),0.8+0.2*back(a));fy($('sb'),bb,30*(1-eo(bb)),0.8+0.2*back(bb));}
 const chunk=t<T.qT?D.chunks.find(c=>t>=c[0].a-0.05&&t<(c[c.length-1].b+0.25)):null,act=chunk?(chunk.filter(w=>w.a<=t).pop()||null):null;
 $('cap').innerHTML=chunk?'<div>'+chunk.map(w=>{const on=w===act,s=on?1+0.12*Math.sin(Math.PI*seg(t,w.a,Math.min(w.b,w.a+0.25))):1;
   return '<span style="color:'+(on?D.color:'#fff')+';transform:scale('+s+')">'+w.w.replace(/&/g,'&amp;').replace(/</g,'&lt;')+'</span>'}).join(' ')+'</div>':'';
 const qi=seg(t,T.qT,T.qT+0.45);$('q').style.opacity=qi;$('q').style.transform='scale('+(0.6+0.4*back(qi))+')';
 $('cta').style.opacity=seg(t,T.qT+0.3,T.qT+0.8);$('prog').style.width=(100*t/T.dur)+'%';};
</script>`;
}

/** Everything the page needs, checked against the site's data at render time. */
function sceneData(plan, words) {
  const p = slim(plan.key);
  if (Math.round(p.cs) !== plan.score) throw new Error(`${plan.key}: the Critic Score changed since the script was written (${plan.score} -> ${Math.round(p.cs)})`);
  const tier = plan.tierId, gold = tier === 'must-see', market = /west-end/.test(plan.market || '') ? 'west-end' : 'broadway';
  art(plan.key); // owner rule 2026-10-26: no video without key art that passed the poster check (fetch-art.js)
  const poster = path.join(ROOT, 'public', 'images', 'shows', plan.key, 'poster.webp');
  if (!fs.existsSync(poster)) throw new Error(`${plan.key}: no poster at ${poster}`);
  const quotes = (plan.quotes || []).map(q => {
    const r = (p.rv || []).find(r => r.o === q.o && r.q && fold(r.q).includes(fold(q.ex)));
    if (!r) throw new Error(`${plan.key}: ${q.o}'s quote is no longer in the data`);
    const s = Math.round(r.s);
    return { o: q.o.replace(/^The /, ''), s, cls: TIER_CLASS[getScoreTierId(s, market)] || 'score-none', shown: quoteShown(r.q, q.ex) };
  });
  const aud = plan.grade ? audienceGradeOf(p) : null;
  if (plan.grade && (!aud || aud.grade !== plan.grade)) throw new Error(`${plan.key}: the audience grade changed since the script was written`);
  const plain = plan.title.replace(/[.!?]/g, ''), spoken = String(plan.prompt).replace(/\[[a-z ]+\]/gi, ' ').trim().split(plan.title).join(plain);
  const question = (spoken.match(/[^.!?]+\?["'”’)]*$/) || [''])[0].trim().split(plain).join(plan.title); // a title's own ! or ? is not the question's end
  const { T, ev } = timeline({ words, score: plan.score, question, nQuotes: quotes.length, hasAud: !!aud, gold });
  return { title: plan.title, brand: plan.brand || 'Broadway', domain: plan.brand === 'West End' ? 'westendscorecard.com' : 'broadwayscorecard.com', score: plan.score, label: plan.label, chip: plan.chip,
    color: TIER_COLOR[tier], cls: TIER_CLASS[tier], gold, c: plan.counts, quotes, aud, question, T, ev, chunks: chunksOf(words), poster: 'file://' + poster,
    TC: Array.from({ length: 101 }, (_, v) => TIER_CLASS[getScoreTierId(v, market)]) };
}

/** Where the scene goes in an app's safe area, and the caption box. */
function placement(channel) {
  const box = SZ.layout(channel), capBox = SZ.fit({ left: 0, top: 0, right: 360, bottom: 640 }, channel).cap;
  const s = +Math.min(1, box.w / REF_W, box.h / REF_H).toFixed(4);
  return { place: { s, x: +(box.x + (box.w - REF_W * s) / 2).toFixed(2), y: +box.y.toFixed(2) }, capBox };
}

async function render(outDir, name, channel) {
  outDir = path.resolve(outDir);
  const planFile = path.join(outDir, name + '.plan.json'), plan = JSON.parse(fs.readFileSync(planFile, 'utf8'));
  if (plan.style !== 'hook') throw new Error(`${planFile} is not a hook plan`);
  if (!plan.review || !plan.review.pass || plan.review.of !== reviewHash(plan)) throw new Error(`${name}: copy has not passed the two-model review`);
  const heard = JSON.parse(fs.readFileSync(path.join(outDir, name + '.words.json'), 'utf8'));
  const words = alignWords(plan.prompt, heard.words);
  const D = sceneData(plan, words), T = D.T;
  if (T.dur > 26) throw new Error(`${plan.key}: the video would run ${T.dur.toFixed(1)} s (at most 26)`);
  const { place, capBox } = placement(channel);
  const work = path.join(outDir, `hook-${channel}`); fs.mkdirSync(work, { recursive: true });
  const html = path.join(work, 'page.html'); fs.writeFileSync(html, page(D, place, capBox));
  // soundtrack: the groove bed at the approved level, softer effects, voice on top, -14 LUFS
  const bed = path.join(work, 'bed.wav'), mix = path.join(work, 'mix.m4a');
  synth(D.ev, T.dur, bed, 'groove', { sfxGain: SFX_GAIN });
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', bed, '-i', path.join(outDir, name + '.mp3'), '-filter_complex',
    `[1:a]atempo=${TEMPO},apad=pad_dur=${TAIL},volume=1.0[v];[0:a]volume=${BED_GAIN}[b];[b][v]amix=inputs=2:duration=first:normalize=0,loudnorm=I=-14:TP=-1.5[a]`,
    '-map', '[a]', '-t', T.dur.toFixed(2), '-c:a', 'aac', '-b:a', '160k', mix]);
  const { chromium } = require('playwright');
  const exe = process.env.RENDER_CHROMIUM || undefined; // same switch as render.js
  let ff = null;
  const br = await chromium.launch(exe ? { executablePath: exe } : {});
  try {
    const pg = await br.newPage({ viewport: { width: SZ.STAGE_W, height: SZ.STAGE_H }, deviceScaleFactor: SZ.OUT_W / SZ.STAGE_W });
    await pg.goto('file://' + html); await pg.waitForTimeout(400);
    const mp4 = path.join(outDir, `hook-${channel}.mp4`), nF = Math.ceil(T.dur * FPS);
    ff = spawn('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'image2pipe', '-framerate', String(FPS), '-c:v', 'mjpeg', '-i', '-', '-i', mix,
      '-map', '0:v', '-map', '1:a', '-vf', 'format=yuv420p', '-c:v', 'libx264', '-crf', '22', '-preset', 'veryfast', '-c:a', 'copy', '-t', T.dur.toFixed(2), '-movflags', '+faststart', mp4], { stdio: ['pipe', 'inherit', 'inherit'] });
    let ffDead = null;
    const done = new Promise((res, rej) => { ff.on('close', c => { ffDead = c ? new Error('ffmpeg exited ' + c) : null; return c ? rej(ffDead) : res(); }); ff.on('error', e => { ffDead = e; rej(e); }); });
    done.catch(() => {}); // awaited below; an early exit is reported from the frame loop
    ff.stdin.on('error', e => { ffDead = ffDead || e; });
    const stills = { [Math.round((T.land + 0.9) * FPS)]: 'hook', [Math.round(((T.qs[T.qs.length - 1] || T.s2) + 0.6) * FPS)]: 'quotes', [Math.round((T.audT + 1.6) * FPS)]: 'audience', [nF - 8]: 'end' };
    for (let i = 0; i < nF; i++) {
      await pg.evaluate(t => window.update(t), i / FPS);
      const buf = await pg.screenshot({ type: 'jpeg', quality: 90 });
      if (ffDead) throw new Error(`ffmpeg stopped at frame ${i}: ${ffDead.message}`);
      if (!ff.stdin.write(buf)) await new Promise(r => { ff.stdin.once('drain', r); ff.once('close', r); });
      if (stills[i]) fs.writeFileSync(path.join(work, `${stills[i]}.jpg`), buf);
    }
    ff.stdin.end(); await done;
    if (ffDead) throw ffDead;
    // the frame a thumbnail should use: the score has landed and the chip is in
    fs.writeFileSync(path.join(outDir, `hook-${channel}.json`), JSON.stringify({ thumbnailOffsetMs: Math.round((T.land + 0.9) * 1000), seconds: +T.dur.toFixed(2), timeline: T }, null, 1));
    return { mp4, seconds: T.dur };
  } finally { if (ff && ff.exitCode === null && ff.signalCode === null) ff.kill('SIGKILL'); await br.close(); }
}

module.exports = { alignWords, chunksOf, timeline, quoteShown, placement, sceneData, render, SFX_GAIN, BED_GAIN };

if (require.main === module) {
  const [outDir, name] = process.argv.slice(2).filter(a => !a.startsWith('--'));
  const channel = (process.argv.find(a => a.startsWith('--channel=')) || '--channel=tiktok').slice(10);
  if (!outDir || !name) { console.error('usage: node hook-render.js <outDir> <name> --channel=<tiktok|youtube|instagram|facebook>'); process.exit(2); }
  render(outDir, name, channel).then(r => console.log(`${r.mp4} ${r.seconds.toFixed(1)}s`), e => { console.error(e.message); process.exit(1); });
}
