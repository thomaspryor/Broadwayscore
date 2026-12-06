// BRO-8052 (run via `node --test scripts/video-proto/tts.test.mjs`, which re-imports this file): tts.js speaks through the Realtime API (gpt-realtime-2.1-mini), not the shut-down audio/speech gpt-4o-mini-tts.
import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const tts = require('../../scripts/video-proto/tts.js');
const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests');
const { ACCEPTED_SHUTDOWNS, MODEL_SHUTDOWNS } = require('../../scripts/lib/research-cost');

process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || 'test-key';

let protocols;
function fakeSocket(script) {
  const sent = [];
  const ws = { sent, close() {}, send(s) { sent.push(JSON.parse(s)); if (JSON.parse(s).type === 'response.create') setImmediate(() => script(ws)); } };
  setImmediate(() => ws.onopen && ws.onopen());
  const emit = m => ws.onmessage({ data: JSON.stringify(m) });
  ws.emit = emit;
  return ws;
}
const pcm = Buffer.alloc(24000 * 2); // 1 s of silence

describe('tts model', () => {
  it('defaults to gpt-realtime-2.1-mini and the source no longer names gpt-4o-mini-tts or audio/speech', () => {
    assert.equal(tts.TTS_MODEL, 'gpt-realtime-2.1-mini');
    const src = fs.readFileSync(new URL('../../scripts/video-proto/tts.js', import.meta.url), 'utf8');
    assert.ok(!/gpt-4o-mini-tts/.test(src.replace(/^\/\/.*$/gm, '')) && !src.includes("'audio/speech'"));
  });
  it('the shutdown is no longer an accepted one', () => {
    assert.equal(ACCEPTED_SHUTDOWNS['gpt-4o-mini-tts'], undefined);
    assert.equal(MODEL_SHUTDOWNS['gpt-4o-mini-tts'], '2027-01-06');
  });
});

describe('realtimeSpeech', () => {
  it('connects with the model, sends the text and style, and joins audio deltas', async () => {
    let url, ws;
    const out = await tts.realtimeSpeech('Hello world', 'Be calm.', { connect: (u, p) => { url = u; protocols = p; return (ws = fakeSocket(w => {
      w.emit({ type: 'response.output_audio.delta', delta: pcm.subarray(0, 100).toString('base64') });
      w.emit({ type: 'response.output_audio.delta', delta: pcm.subarray(100).toString('base64') });
      w.emit({ type: 'response.done', response: { status: 'completed' } });
    })); } });
    assert.match(url, /model=gpt-realtime-2\.1-mini$/);
    assert.equal(out.length, pcm.length);
    assert.deepEqual(protocols, ['realtime', 'openai-insecure-api-key.' + process.env.OPENAI_API_KEY]);
    const su = ws.sent.find(m => m.type === 'session.update');
    assert.match(su.session.instructions, /Be calm\./);
    assert.deepEqual(su.session.output_modalities, ['audio']);
    assert.deepEqual(su.session.audio.output, { voice: 'coral', format: { type: 'audio/pcm', rate: 24000 } });
    assert.equal(ws.sent.find(m => m.type === 'conversation.item.create').item.content[0].text, 'Hello world');
  });
  it('rejects on a Realtime error event', async () => {
    await assert.rejects(tts.realtimeSpeech('x', 's', { connect: () => fakeSocket(w => w.emit({ type: 'error', error: { message: 'bad' } })) }), /Realtime error.*bad/);
  });
  it('rejects when the response finishes with no audio', async () => {
    await assert.rejects(tts.realtimeSpeech('x', 's', { connect: () => fakeSocket(w => w.emit({ type: 'response.done', response: { status: 'completed' } })) }), /no audio/);
  });
  it('rejects a failed/cancelled response', async () => {
    await assert.rejects(tts.realtimeSpeech('x', 's', { connect: () => fakeSocket(w => w.emit({ type: 'response.done', response: { status: 'failed' } })) }), /failed/);
  });
  it('rejects on a socket error and on timeout', async () => {
    await assert.rejects(tts.realtimeSpeech('x', 's', { connect: () => fakeSocket(w => w.onerror({ message: 'boom' })) }), /socket error boom/);
    await assert.rejects(tts.realtimeSpeech('x', 's', { timeoutMs: 20, connect: () => fakeSocket(() => {}) }), /timed out/);
  });
  it('accepts the legacy response.audio.delta event name', async () => {
    const out = await tts.realtimeSpeech('x', 's', { connect: () => fakeSocket(w => { w.emit({ type: 'response.audio.delta', delta: pcm.toString('base64') }); w.emit({ type: 'response.done', response: { status: 'completed' } }); }) });
    assert.equal(out.length, pcm.length);
  });
  it('rejects when the socket closes early', async () => {
    await assert.rejects(tts.realtimeSpeech('x', 's', { connect: () => fakeSocket(w => w.onclose()) }), /closed/);
  });
});

const ff = require('child_process').spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' });
const hasMp3Encoder = ff.status === 0 && /libmp3lame/.test(ff.stdout);
describe('pcmToMp3', { skip: hasMp3Encoder ? false : 'ffmpeg with libmp3lame not installed here' }, () => {
  it('encodes PCM to a non-empty mp3 with ffmpeg', (t) => {
    const f = path.join(makeTmpDir(t, 'tts-'), 'a.mp3');
    tts.pcmToMp3(pcm, f);
    assert.ok(fs.statSync(f).size > 100);
  });
});
