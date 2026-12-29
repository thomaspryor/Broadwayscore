#!/usr/bin/env node
/**
 * Score video review transcripts using Claude.
 * Usage: node scripts/video-reviews/score-video-reviews.js [--show=show-id]
 * Requires: ANTHROPIC_API_KEY in environment or .env
 */
require('../lib/refuse-bare-show-flag').refuseBareShowFlag(module);
require('../lib/llm-usage-install'); // LLM spend meter, before any client is built (BRO-5043)

try { require('dotenv').config(); } catch(e) {}
const fs = require('fs');
const path = require('path');
const { SCORING_OPUS } = require('../lib/models');
const { listShowDirs } = require('../lib/list-show-dirs');
const { mentionsRating, anchorScore } = require('../lib/video-review-rating');
const { creatorLookup, isPaidPromotion } = require('../lib/video-review-guards');

const TRANSCRIPTS_DIR = path.join(__dirname, '../../data/video-reviews-transcripts');
const CREATORS_PATH = path.join(__dirname, '../../data/video-creators.json');
const SHOWS_PATH = path.join(__dirname, '../../data/shows.json');
// 2 (BRO-6091): caption in the message, explicit ratings anchor the score.
// Files scored under an older version whose transcript mentions a rating are rescored.
const PROMPT_VERSION = 2;
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
if (!ANTHROPIC_API_KEY) { console.error('Missing ANTHROPIC_API_KEY'); process.exit(1); }

const PROMPT = `You are scoring a VIDEO REVIEW of a Broadway/West End STAGE production. The text is a transcript from a TikTok or YouTube video by a theater content creator.

## REJECTION GATE (check first — bias toward rejection if uncertain):

Reject if ANY of these are true:

1. **Not a first-hand review.** Casting news, show announcements, Broadway tea/gossip, closure/controversy reactions, or anticipation for a show the creator HASN'T SEEN YET. Accept past-tense attendance ("I saw", "after the show"), before-and-after vlog structure ("this is us before... this is us after"), or first-preview reactions. Reject pure commentary where the creator is reacting to news about a show without giving opinions on the production itself.

2. **Film/TV adaptation, not the stage show.** If the transcript reviews the MOVIE or FILM adaptation of a musical (mentions "the movie", "the film", "in theaters", Oscar/Academy Award discussion, screen-only cast like Ariana Grande in Wicked 2024), reject — we only score live stage productions.

3. **Reply or follow-up video.** If the transcript's primary purpose is responding to comments on a previous video or continuing a prior video's topic ("okay so a lot of you were mad that I said...", "replying to @username", "since my last video", "people in the comments said..."), reject — it's not a standalone review.

4. **Roundup / list video.** If the transcript covers 3+ shows with no single focus ("here are the shows I've seen this year", "top 10 Broadway shows", "shows coming to NYC", "my favorites from 2025"), reject — the brief mention of the target show is not a review.

5. **Casting announcement.** If the transcript opens with or centers on casting news ("what a casting announcement", "they just announced", "X is joining the cast"), reject — this is news/commentary, not a review of a performance the creator saw.

If rejecting: {"scoreable": false, "rejection": "<short category>", "reasoning": "<which signal above triggered and what you saw>"}

## SCORING (if scoreable):
- Ignore filler words, intros, subscriber plugs, sponsor segments
- Focus on the RECOMMENDATION SIGNAL
- For multi-show videos (2 shows max), score ONLY the target show section
- keyQuote is shown on its own next to the score: pick a line whose meaning matches the verdict without context (never an ironic hook like "Do not see this unless you want to rethink your life")
- The video caption is the creator's own summary line; use it as a signal alongside the transcript
- EXPLICIT RATING: if the creator gives the show an overall rating ("10 out of 10, would recommend", "4 stars", "7/10"), report it in explicitRating exactly as "N/10", "N/5" or "N stars", and the score MUST sit in its band: 5/5 or 10/10 -> 91-100; 4/5 or 8/10 -> 71-90; 3/5 or 6/10 -> 51-70; 2/5 or 4/10 -> 31-50; half steps fall between. A rating of one element (a song, a performer, the seats, the price), a hypothetical ("on paper this is a five star musical") or another show's rating is not an overall rating of this show. No overall rating -> explicitRating null

| Bucket | Score Range | Signal |
|--------|------------|--------|
| Rave | 83-100 | Strong enthusiasm, clear recommendation |
| Positive | 70-82 | Recommends with caveats |
| Mixed | 55-69 | Neither recommends nor discourages |
| Negative | 35-54 | Would not recommend |
| Pan | 0-34 | Strongly negative |

Output JSON:
{"scoreable": true, "score": <0-100>, "bucket": "<Rave|Positive|Mixed|Negative|Pan>", "confidence": "<high|medium|low>", "explicitRating": "<N/10|N/5|N stars>" or null, "reasoning": "<1-2 sentences>", "keyQuote": "<most representative quote>"}`;

const MODEL_ARG = process.argv.find(a => a.startsWith('--model='))?.split('=')[1];
// Opus is the default for scoring. Sonnet was false-rejecting legit reviews
// with nuanced framing (Eddie Redmayne Cabaret critique tagged "reply/follow-up").
// Eval: Opus 9/9 legit accepted + 5/5 bad rejected; Sonnet 8/9 + 5/5.
// See scripts/video-reviews/eval-prompts.js.
const MODEL = MODEL_ARG || process.env.ANTHROPIC_MODEL || SCORING_OPUS;

async function scoreTranscript(transcript, showTitle, creatorName, platform, caption) {
  const resp = await fetch('https://api.anthropic.com/v1/messages', {
    signal: AbortSignal.timeout(300000),
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: MODEL, max_tokens: 1024, system: PROMPT,
      messages: [{ role: 'user', content: `Score this video review of "${showTitle}" by ${creatorName} (${platform}).\nVideo caption: "${caption || ''}"\n\n---\n${transcript}\n---` }]
    })
  });
  if (!resp.ok) throw new Error(`API error ${resp.status}: ${(await resp.text()).substring(0, 200)}`);
  const data = await resp.json();
  const jsonMatch = data.content[0].text.match(/\{[\s\S]*\}/);
  if (!jsonMatch) throw new Error('No JSON in response');
  return JSON.parse(jsonMatch[0]);
}

async function main() {
  const showFilter = process.argv.find(a => a.startsWith('--show='))?.split('=')[1];
  const creators = JSON.parse(fs.readFileSync(CREATORS_PATH, 'utf8')).creators;
  const findCreator = creatorLookup(creators);
  const showTitles = fs.existsSync(SHOWS_PATH)
    ? new Map(JSON.parse(fs.readFileSync(SHOWS_PATH, 'utf8')).shows.filter(s => s && s.id).map(s => [s.id, s.title]))
    : new Map();

  // Skip pipeline buckets (raw/, classified/) — they contain unsorted transcripts
  // that aren't associated with a real show yet. (listShowDirs already skips
  // dotfiles like .DS_Store, so only the pipeline buckets need excluding here.)
  const EXCLUDE = new Set(['raw', 'classified']);
  const showDirs = listShowDirs(TRANSCRIPTS_DIR).filter(d => !EXCLUDE.has(d));

  for (const showId of showDirs) {
    if (showFilter && showId !== showFilter) continue;
    const showDir = path.join(TRANSCRIPTS_DIR, showId);
    const files = fs.readdirSync(showDir).filter(f => f.endsWith('.json'));
    const showTitle = showTitles.get(showId) || showId.replace(/-\d{4}$/, '').replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase());

    console.log(`\n=== ${showId} (${files.length} transcripts) ===`);
    for (const file of files) {
      const filePath = path.join(showDir, file);
      const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const ratingRescore = data.score !== undefined && data.wrongProduction !== true && !isPaidPromotion(data)
        && (data.promptVersion || 1) < PROMPT_VERSION && mentionsRating(data.transcript);
      if ((data.score !== undefined && !ratingRescore) || data.scoreable === false) {
        console.log(`  ${data.creatorId}: already processed, skipping`);
        continue;
      }
      if (ratingRescore) console.log(`  ${data.creatorId}: rescoring (mentions a rating, scored before ratings anchored the score; was ${data.score})`);
      const creator = findCreator(data.creatorId);
      console.log(`  Scoring ${data.creatorId} (${data.wordCount} words)...`);
      try {
        let transcript = data.transcript;
        if (data.wordCount > 2000) {
          const lower = transcript.toLowerCase();
          const term = showTitle.toLowerCase().split(' ').slice(0, 2).join(' ');
          const mentions = [];
          let idx = 0;
          while ((idx = lower.indexOf(term, idx)) !== -1) { mentions.push(idx); idx += term.length; }
          if (mentions.length > 0) {
            const start = Math.max(0, mentions[0] - 500);
            const end = Math.min(transcript.length, mentions[mentions.length - 1] + 3000);
            transcript = transcript.substring(start, end);
          }
        }
        const result = await scoreTranscript(transcript, showTitle, creator?.name || data.creatorId, data.platform, data.title);
        if (result.scoreable) {
          const a = anchorScore(result.score, result.bucket, result.explicitRating);
          Object.assign(data, { score: a.score, bucket: a.bucket, confidence: result.confidence, reasoning: result.reasoning, keyQuote: result.keyQuote, explicitRating: result.explicitRating || null, scoredAt: new Date().toISOString(), scoringModel: MODEL, promptVersion: PROMPT_VERSION });
          if (a.anchored) data.ratingAnchor = { modelScore: result.score, rating: result.explicitRating };
          else delete data.ratingAnchor;
          console.log(`    ✓ ${a.score} (${a.bucket})${a.anchored ? ` [anchored from ${result.score} by ${result.explicitRating}]` : ''} — "${(result.keyQuote || '').substring(0, 80)}"`);
        } else if (ratingRescore) {
          // Only the rating rule changed: a published review is not un-published by a re-read.
          data.promptVersion = PROMPT_VERSION;
          console.log(`    ~ rescore said not scoreable (${result.rejection}); keeping ${data.score}`);
        } else {
          Object.assign(data, { scoreable: false, rejection: result.rejection, reasoning: result.reasoning, scoredAt: new Date().toISOString(), promptVersion: PROMPT_VERSION });
          console.log(`    ✗ Not scoreable: ${result.rejection}`);
        }
        fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
        await new Promise(r => setTimeout(r, 1500));
      } catch (err) {
        console.error(`    Error: ${err.message?.substring(0, 200)}`);
      }
    }
  }
  console.log('\nDone.');
}
main().catch(e => { console.error(e); process.exit(1); });
