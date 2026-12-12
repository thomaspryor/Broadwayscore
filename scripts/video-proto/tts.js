// Automatic voiceover (BRO-7414): a plan's `prompt` -> <name>.mp3 + <name>.words.json, the two files render.js reads from VO_DIR.
// The manual prototype used an ElevenLabs connector, which has no API key in CI. Here: OpenAI gpt-realtime-2.1-mini (Realtime
// WebSocket, BRO-8052; audio/speech gpt-4o-mini-tts shuts down 2027-01-06) for the voice and whisper-1 word timestamps for the timings. About 25 s of audio per video: about 0.3 US cents of Whisper plus the Realtime tokens (metered from response.done usage; no price row for gpt-realtime-2.1-mini yet, so tokens are counted, cost is not).
// Bracketed voice directions in a script ("[excited]", "[dryly]") are not spoken: they become the delivery instruction.
require('../lib/llm-usage-install'); // LLM spend meter: before any client is built (BRO-5043)
const fs = require('fs'), path = require('path');

const TTS_MODEL = process.env.TTS_MODEL || 'gpt-realtime-2.1-mini';
const TTS_VOICE = process.env.TTS_VOICE || 'coral';
const PCM_RATE = 24000; // Realtime audio/pcm output: 16-bit mono little-endian @ 24 kHz
const STT_MODEL = 'whisper-1';
const BASE_STYLE = 'Warm, upbeat entertainment-news presenter. Natural pace, clear diction, speak numbers and scores plainly. No sound effects.';
const MOODS = { excited: 'Lead with real excitement.', curious: 'Sound curious and inviting.', dryly: 'Say this part dryly, with a hint of humor.' };

/** {text, style}: the spoken text with the [tags] removed, and the delivery instruction they asked for. */
function splitDirections(prompt) {
  const tags = [...String(prompt).matchAll(/\[([a-z ]+)\]/gi)].map(m => m[1].toLowerCase().trim());
  const text = String(prompt).replace(/\[[a-z ]+\]/gi, ' ').replace(/\s{2,}/g, ' ').trim();
  const moods = [...new Set(tags)].map(t => MOODS[t]).filter(Boolean);
  return { text, style: [BASE_STYLE, ...moods].join(' ') };
}

/**
 * whisper-1 verbose_json -> the words.json shape render.js reads: {text, words:[{word,start,end}]}.
 * whisper now and then returns a stray token (empty word, a NaN time, end before start). One bad token must not cost a whole
 * video: such tokens are dropped, a reversed end is clamped to its start, and it only throws when too little survives.
 */
function wordsFromWhisper(j) {
  if (!j || !Array.isArray(j.words) || !j.words.length) throw new Error('whisper returned no word timings');
  const words = [];
  for (const w of j.words) {
    const word = String((w && w.word) == null ? '' : w.word).trim(), start = +w.start, end = +w.end;
    if (!word || !Number.isFinite(start) || !Number.isFinite(end)) continue;
    words.push({ word, start, end: Math.max(end, start) });
  }
  if (words.length < Math.ceil(j.words.length / 2)) throw new Error(`whisper returned malformed word timings (${words.length} of ${j.words.length} usable)`);
  return { text: String(j.text || words.map(w => w.word).join(' ')).trim(), words };
}

async function openai(pathname, init, what) {
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw new Error(`${what}: OPENAI_API_KEY is not set`);
  const res = await fetch('https://api.openai.com/v1/' + pathname, { ...init, headers: { Authorization: 'Bearer ' + key, ...(init.headers || {}) }, signal: AbortSignal.timeout(120000) });
  if (!res.ok) throw new Error(`${what}: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
  return res;
}

/**
 * One Realtime turn: the model reads `text` aloud in the `style`; returns the raw PCM16 24 kHz mono Buffer.
 * `connect(url, protocols)` returns a WebSocket-like object (default: Node's global WebSocket) so tests can inject a fake.
 */
function realtimeSpeech(text, style, { model = TTS_MODEL, voice = TTS_VOICE, connect, timeoutMs = 120000 } = {}) {
  const key = process.env.OPENAI_API_KEY;
  if (!key) return Promise.reject(new Error('text-to-speech: OPENAI_API_KEY is not set'));
  const open = connect || ((u, p) => new WebSocket(u, p));
  return new Promise((resolve, reject) => {
    const chunks = [];
    let done = false;
    const ws = open('wss://api.openai.com/v1/realtime?model=' + encodeURIComponent(model), ['realtime', 'openai-insecure-api-key.' + key]);
    const finish = (err, val) => { if (done) return; done = true; clearTimeout(timer); try { ws.close(); } catch (_) {} err ? reject(err) : resolve(val); };
    const timer = setTimeout(() => finish(new Error('text-to-speech: Realtime timed out')), timeoutMs);
    const send = o => ws.send(JSON.stringify(o));
    ws.onerror = e => finish(new Error('text-to-speech: Realtime socket error ' + ((e && e.message) || '')));
    ws.onclose = () => finish(new Error('text-to-speech: Realtime socket closed before the response finished'));
    ws.onopen = () => {
      send({ type: 'session.update', session: { type: 'realtime', model, output_modalities: ['audio'],
        instructions: `You are a voiceover reader. Read the user's text aloud exactly as written, word for word, adding and skipping nothing. ${style}`,
        audio: { output: { voice, format: { type: 'audio/pcm', rate: PCM_RATE } } } } });
      send({ type: 'conversation.item.create', item: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
      send({ type: 'response.create' });
    };
    ws.onmessage = ev => {
      let m; try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8')); } catch (_) { return; }
      if (m.type === 'error') return finish(new Error('text-to-speech: Realtime error ' + JSON.stringify(m.error || m).slice(0, 300)));
      if ((m.type === 'response.output_audio.delta' || m.type === 'response.audio.delta') && m.delta) chunks.push(Buffer.from(m.delta, 'base64'));
      else if (m.type === 'response.done') {
        const st = m.response && m.response.status;
        if (st && st !== 'completed') return finish(new Error('text-to-speech: Realtime response ' + st));
        try { const L = require('../lib/gemini-usage-ledger'); L.recordUsage({ provider: 'openai', model, usage: L.extractOpenAIUsage(m.response) }); } catch (_) { /* meter only: the WebSocket bypasses the fetch patch (BRO-8052) */ }
        const pcm = Buffer.concat(chunks);
        finish(pcm.length ? null : new Error('text-to-speech: Realtime returned no audio'), pcm);
      }
    };
  });
}

/** Raw PCM16 24 kHz mono -> mp3 file via ffmpeg. */
function pcmToMp3(pcm, mp3) {
  const r = require('child_process').spawnSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 's16le', '-ar', String(PCM_RATE), '-ac', '1', '-i', 'pipe:0', '-codec:a', 'libmp3lame', '-q:a', '3', mp3], { input: pcm });
  if (r.status !== 0) throw new Error('text-to-speech: ffmpeg mp3 encode failed ' + String(r.stderr || '').slice(0, 200));
}

/** Writes <outDir>/<name>.mp3 and <name>.words.json for plan.prompt. Returns {mp3, words, seconds}. */
async function voice(plan, outDir, name, opts = {}) {
  const { text, style } = splitDirections(typeof plan?.prompt === 'string' ? plan.prompt : '');
  // An empty or missing prompt used to be spoken anyway as a short junk clip (BRO-9117).
  if (!String(text || '').trim()) throw new Error('text-to-speech: plan.prompt has no words to speak');
  fs.mkdirSync(outDir, { recursive: true });
  const mp3 = path.join(outDir, name + '.mp3');
  pcmToMp3(await realtimeSpeech(text, style, opts), mp3);
  const form = new FormData();
  form.append('file', new Blob([fs.readFileSync(mp3)], { type: 'audio/mpeg' }), name + '.mp3');
  form.append('model', STT_MODEL); form.append('response_format', 'verbose_json'); form.append('timestamp_granularities[]', 'word'); form.append('language', 'en');
  const tr = wordsFromWhisper(await (await openai('audio/transcriptions', { method: 'POST', body: form }, 'whisper')).json());
  const words = path.join(outDir, name + '.words.json');
  fs.writeFileSync(words, JSON.stringify(tr, null, 1));
  return { mp3, words, seconds: tr.words[tr.words.length - 1].end };
}

module.exports = { voice, realtimeSpeech, pcmToMp3, splitDirections, wordsFromWhisper, TTS_MODEL, TTS_VOICE };

if (require.main === module) {
  const [planFile, outDir, name] = process.argv.slice(2);
  if (!planFile || !outDir) { console.error('usage: node tts.js <plan.json> <outDir> [name]'); process.exit(2); }
  const plan = JSON.parse(fs.readFileSync(planFile, 'utf8'));
  voice(plan, outDir, name || path.basename(planFile).replace(/\.plan\.json$/, '')).then(r => console.log(JSON.stringify(r)), e => { console.error(e.message); process.exit(1); });
}
