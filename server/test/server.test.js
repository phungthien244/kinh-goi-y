import { test } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { createApp, isOwnReply } from '../server.js';
import { extractJson, createSuggest, createToGerman, chunkGerman, pickChunks } from '../prompt.js';
import { createGroqChat } from '../llm-groq.js';
import { createClaudeChat } from '../llm-claude.js';
import { pcmToWav, wavToPcm } from '../speech.js';

test('Groq and Claude providers send the right request and parse the reply', async () => {
  const realFetch = globalThis.fetch;
  const seen = [];
  const reply = '{"vi":"Mấy giờ xe buýt đến?","suggestions":[{"de":"Um acht Uhr.","vi":"Lúc 8 giờ."}]}';
  globalThis.fetch = async (url, opts) => {
    seen.push({ url, headers: opts.headers, body: JSON.parse(opts.body) });
    const payload = url.includes('groq')
      ? { choices: [{ message: { content: reply } }] }
      : { content: [{ type: 'text', text: reply }] };
    return { ok: true, json: async () => payload };
  };
  try {
    const input = { utterance: 'Wann kommt der Bus?', history: [{ who: 'them', text: 'Hallo' }] };
    const g = await createSuggest(createGroqChat({ apiKey: 'gk' }))(input);
    const c = await createSuggest(createClaudeChat({ apiKey: 'ak' }))(input);
    for (const r of [g, c]) {
      assert.equal(r.vi, 'Mấy giờ xe buýt đến?');
      assert.equal(r.suggestions[0].de, 'Um acht Uhr.');
    }
    assert.equal(seen[0].url, 'https://api.groq.com/openai/v1/chat/completions');
    assert.equal(seen[0].headers.authorization, 'Bearer gk');
    assert.equal(seen[0].body.model, 'openai/gpt-oss-120b');
    assert.match(seen[0].body.messages[1].content, /Họ: Hallo[\s\S]*Wann kommt der Bus\?/);
    assert.equal(seen[1].headers['x-api-key'], 'ak');
  } finally {
    globalThis.fetch = realFetch;
  }
});

// Fake STT: every binary chunk carries UTF-8 text; "|" marks end of utterance.
function fakeStt(handlers) {
  return {
    send(buf) {
      const text = buf.toString();
      if (text === '|') handlers.onUtteranceEnd();
      else if (text.startsWith('~')) { handlers.onInterim(text.slice(1), 0.3); handlers.onFinal(text.slice(1), 0.3); }
      else { handlers.onInterim(text); handlers.onFinal(text); }
    },
    close() {},
  };
}

function start(llm, extra = {}) {
  const app = createApp({
    token: 'secret',
    sttFactory: fakeStt,
    suggest: llm,
    toGerman: async ({ vi }) => ({ vi, de: 'Können wir den Termin auf Donnerstag verschieben?' }),
    transcribeVi: async () => 'Tôi muốn dời lịch hẹn sang thứ Năm',
    speakDe: async () => Buffer.alloc(4800),
    log: { error() {}, log() {} },
    ...extra,
  });
  return new Promise((resolve) => app.listen(0, () => resolve(app)));
}

function connect(port, token = 'secret') {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`);
  const messages = [];
  const waiters = [];
  ws.on('message', (d, isBinary) => {
    messages.push(isBinary ? { type: 'audio', bytes: d.length } : JSON.parse(d.toString()));
    waiters.splice(0).forEach((w) => w());
  });
  const until = (pred) => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout: ' + JSON.stringify(messages))), 2000);
    const check = () => {
      const m = messages.find(pred);
      if (m) { clearTimeout(t); resolve(m); } else waiters.push(check);
    };
    check();
  });
  return { ws, messages, until, open: new Promise((r, j) => { ws.on('open', r); ws.on('error', j); }) };
}

test('rejects wrong token', async () => {
  const app = await start(async () => ({ vi: '', suggestions: [] }));
  const c = connect(app.address().port, 'wrong');
  await assert.rejects(c.open);
  app.close();
});

test('utterance -> thinking -> turn with translation and suggestions, history passed on', async () => {
  const calls = [];
  const app = await start(async (input) => {
    calls.push(input);
    return { vi: 'Bạn có muốn uống cà phê không?', suggestions: [
      { de: 'Ja, gerne.', vi: 'Vâng, rất sẵn lòng.' },
      { de: 'Nein, danke.', vi: 'Không, cảm ơn.' },
    ] };
  });
  const c = connect(app.address().port);
  await c.open;
  c.ws.send(Buffer.from('Möchten Sie'), { binary: true });
  c.ws.send(Buffer.from('einen Kaffee?'), { binary: true });
  await c.until((m) => m.type === 'interim');
  c.ws.send(Buffer.from('|'), { binary: true });
  const thinking = await c.until((m) => m.type === 'thinking');
  assert.equal(thinking.de, 'Möchten Sie einen Kaffee?');
  const turn = await c.until((m) => m.type === 'turn');
  assert.equal(turn.vi, 'Bạn có muốn uống cà phê không?');
  assert.equal(turn.suggestions.length, 2);

  // Wearer reads a suggestion aloud -> "self", no LLM call.
  c.ws.send(Buffer.from('Ja gerne'), { binary: true });
  c.ws.send(Buffer.from('|'), { binary: true });
  await c.until((m) => m.type === 'self');
  assert.equal(calls.length, 1);

  // Next utterance from the other person carries both previous turns as history.
  c.ws.send(Buffer.from('Mit Milch?'), { binary: true });
  c.ws.send(Buffer.from('|'), { binary: true });
  await c.until((m) => m.type === 'turn' && m.de === 'Mit Milch?');
  assert.deepEqual(calls[1].history.map((h) => h.who), ['them', 'me']);
  c.ws.close();
  app.close();
});

test('keeps listening while suggestions are being generated (parallel)', async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const app = await start(async ({ utterance }) => {
    await sleep(1000); // slow LLM
    return { vi: `dịch: ${utterance}`, suggestions: [{ de: 'Okay.', vi: 'Được.' }] };
  });
  const c = connect(app.address().port);
  await c.open;
  const t0 = Date.now();
  const at = (m) => { m.t = Date.now() - t0; return true; };

  c.ws.send(Buffer.from('Wann kommt der Bus?'), { binary: true });
  c.ws.send(Buffer.from('|'), { binary: true });
  await c.until((m) => m.type === 'thinking' && at(m));

  // The other person keeps talking while the LLM works on sentence 1.
  c.ws.send(Buffer.from('Und wie viel kostet das Ticket?'), { binary: true });
  const interim2 = await c.until((m) => m.type === 'interim' && m.text.includes('Ticket') && at(m));
  c.ws.send(Buffer.from('|'), { binary: true });

  const turn1 = await c.until((m) => m.type === 'turn' && m.de === 'Wann kommt der Bus?' && at(m));
  const turn2 = await c.until((m) => m.type === 'turn' && m.de.includes('Ticket') && at(m));

  assert.ok(interim2.t < turn1.t, 'sentence 2 is heard before sentence 1 suggestions arrive');
  assert.ok(turn1.t < turn2.t, 'suggestions come back in speaking order');
  console.log(`  thinking#1 ${c.messages.find((m) => m.type === 'thinking').t}ms | nghe câu 2 ${interim2.t}ms | gợi ý câu 1 ${turn1.t}ms | gợi ý câu 2 ${turn2.t}ms`);
  c.ws.close();
  app.close();
});

test('typing test page injects text into connected glasses', async () => {
  const app = await start(async ({ utterance }) => ({ vi: `dịch: ${utterance}`, suggestions: [{ de: 'Ja.', vi: 'Vâng.' }] }));
  const base = `http://127.0.0.1:${app.address().port}`;
  assert.equal((await fetch(`${base}/test?token=wrong`)).status, 401);
  const page = await fetch(`${base}/test?token=secret`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Giả lập bạn muốn nói/);

  const say = (text) => fetch(`${base}/test/say?token=secret`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }),
  }).then((r) => r.json());
  assert.equal((await say('Hallo')).sessions, 0);

  const c = connect(app.address().port);
  await c.open;
  assert.equal((await say('Haben Sie Zeit?')).sessions, 1);
  const turn = await c.until((m) => m.type === 'turn');
  assert.equal(turn.vi, 'dịch: Haben Sie Zeit?');
  const sayVi = await fetch(`${base}/test/say-vi?token=secret`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'mai tôi đến' }),
  }).then((r) => r.json());
  assert.equal(sayVi.sessions, 1);
  const sayMsg = await c.until((m) => m.type === 'say');
  assert.equal(sayMsg.vi, 'mai tôi đến');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(c.messages.some((m) => m.type === 'audio'), false, 'no automatic audio');
  const idle = await fetch(`${base}/test/last-audio?token=secret&after=999`);
  assert.equal(idle.status, 204);
  assert.equal(idle.headers.get('x-last-id'), '0');
  // Tap on the glasses = speak request.
  c.ws.send(JSON.stringify({ type: 'speak', text: sayMsg.de }));
  await c.until((m) => m.type === 'audio');
  const wav = await fetch(`${base}/test/last-audio?token=secret&after=0`);
  assert.equal(wav.headers.get('x-id'), '1');
  assert.equal(wav.status, 200);
  assert.equal(wav.headers.get('content-type'), 'audio/wav');
  assert.equal(decodeURIComponent(wav.headers.get('x-text')), 'Können wir den Termin auf Donnerstag verschieben?');
  assert.equal((await wav.arrayBuffer()).byteLength, 44 + 4800);
  assert.equal((await fetch(`${base}/test/last-audio?token=secret&after=1`)).status, 204);
  assert.equal((await fetch(`${base}/test/last-audio?token=nope`)).status, 401);
  c.ws.close();
  app.close();
});

test('LLM failure is reported, connection stays usable', async () => {
  let n = 0;
  const app = await start(async () => {
    if (n++ === 0) throw new Error('boom');
    return { vi: 'ok', suggestions: [] };
  });
  const c = connect(app.address().port);
  await c.open;
  c.ws.send(Buffer.from('Hallo zusammen'), { binary: true });
  c.ws.send(Buffer.from('|'), { binary: true });
  await c.until((m) => m.type === 'error');
  c.ws.send(Buffer.from('Wie geht es Ihnen?'), { binary: true });
  c.ws.send(Buffer.from('|'), { binary: true });
  await c.until((m) => m.type === 'turn');
  c.ws.close();
  app.close();
});

test('extractJson tolerates surrounding text and caps suggestions at 3', () => {
  const r = extractJson('Here:\n{"vi":"xin chào","suggestions":[{"de":"A","vi":"a"},{"de":"B"},{"de":"C"},{"de":"D"},{"vi":"no de"}]}\nthanks');
  assert.equal(r.vi, 'xin chào');
  assert.deepEqual(r.suggestions.map((s) => s.de), ['A', 'B', 'C']);
});

test('isOwnReply', () => {
  const sug = [{ de: 'Entschuldigung, können Sie das wiederholen?' }];
  assert.equal(isOwnReply('Entschuldigung können Sie das wiederholen', sug), true);
  assert.equal(isOwnReply('Wo ist der Bahnhof?', sug), false);
  assert.equal(isOwnReply('Ja', [{ de: 'Ja, gerne.' }]), false);
});

test('Tôi muốn nói: Vietnamese clip -> German line + audio, then repeating it counts as own speech', async () => {
  const llmCalls = [];
  const clips = [];
  const app = await start(async (input) => { llmCalls.push(input); return { vi: 'x', suggestions: [] }; }, {
    transcribeVi: async (pcm) => { clips.push(pcm.length); return 'Tôi muốn dời lịch hẹn sang thứ Năm'; },
  });
  const c = connect(app.address().port);
  await c.open;
  c.ws.send(JSON.stringify({ type: 'vi_start' }));
  c.ws.send(Buffer.alloc(16000), { binary: true });
  c.ws.send(Buffer.alloc(16000), { binary: true });
  c.ws.send(JSON.stringify({ type: 'vi_end' }));
  const say = await c.until((m) => m.type === 'say');
  assert.equal(say.de, 'Können wir den Termin auf Donnerstag verschieben?');
  assert.equal(say.vi, 'Tôi muốn dời lịch hẹn sang thứ Năm');
  assert.equal(say.chunks.join(' '), say.de);
  assert.deepEqual(clips, [32000]);

  // Audio during VI mode never reached the German STT.
  assert.equal(c.messages.filter((m) => m.type === 'interim').length, 0);

  // Wearer reads the German line aloud -> recognized as own speech, no suggestions call.
  c.ws.send(Buffer.from('Können wir den Termin auf Donnerstag verschieben'), { binary: true });
  c.ws.send(Buffer.from('|'), { binary: true });
  await c.until((m) => m.type === 'self');
  assert.equal(llmCalls.length, 0);
  c.ws.close();
  app.close();
});

test('Tôi muốn nói: too-short clip and failures are reported', async () => {
  const app = await start(async () => ({ vi: '', suggestions: [] }), {
    speakDe: async () => { throw new Error('tts down'); },
  });
  const c = connect(app.address().port);
  await c.open;
  c.ws.send(JSON.stringify({ type: 'vi_start' }));
  c.ws.send(Buffer.alloc(100), { binary: true });
  c.ws.send(JSON.stringify({ type: 'vi_end' }));
  await c.until((m) => m.type === 'say_error');

  c.ws.send(JSON.stringify({ type: 'vi_start' }));
  c.ws.send(Buffer.alloc(32000), { binary: true });
  c.ws.send(JSON.stringify({ type: 'vi_end' }));
  const said = await c.until((m) => m.type === 'say');
  c.ws.send(JSON.stringify({ type: 'speak', text: said.de }));
  await c.until((m) => m.type === 'say_audio_error');
  c.ws.close();
  app.close();
});

test('toGerman parses JSON and keeps original text when vi missing', async () => {
  const t = createToGerman(async () => 'ok {"de":"Ich komme morgen."}');
  assert.deepEqual(await t({ vi: 'mai tôi đến', history: [] }), {
    vi: 'mai tôi đến', de: 'Ich komme morgen.', chunks: ['Ich komme morgen.'], back: '',
  });
});

test('toGerman keeps LLM chunks only when they rebuild the German line', async () => {
  const good = createToGerman(async () => JSON.stringify({
    vi: 'tôi đau lưng', de: 'Ich habe Rückenschmerzen. Muss ich zu Hause bleiben?',
    chunks: ['Ich habe Rückenschmerzen.', 'Muss ich', 'zu Hause bleiben?'], back: 'Tôi đau lưng. Tôi có phải ở nhà không?',
  }));
  const r = await good({ vi: 'x', history: [] });
  assert.deepEqual(r.chunks, ['Ich habe Rückenschmerzen.', 'Muss ich', 'zu Hause bleiben?']);
  assert.equal(r.back, 'Tôi đau lưng. Tôi có phải ở nhà không?');
  // Chunks that change the words are replaced by the local splitter.
  assert.deepEqual(pickChunks('Ich komme morgen.', ['Ich gehe', 'morgen.']), ['Ich komme morgen.']);
});

test('chunkGerman: short lines, at most 4 chunks, never a lone last word', () => {
  assert.deepEqual(chunkGerman('Ja.'), ['Ja.']);
  assert.deepEqual(chunkGerman('Können Sie bitte langsamer sprechen?'), ['Können Sie bitte langsamer sprechen?']);
  const long = 'Ich möchte nächste Woche meine Schicht mit einem Kollegen aus Schicht zwei tauschen, wenn das geht und der Chef einverstanden ist.';
  const chunks = chunkGerman(long);
  assert.ok(chunks.length <= 4);
  assert.equal(chunks.join(' '), long);
  chunks.forEach((c) => assert.ok(c.split(' ').length >= 2, c));
});

test('WAV wrap/unwrap round trip', () => {
  const pcm = Buffer.from([1, 2, 3, 4, 5, 6]);
  const wav = pcmToWav(pcm, 16000);
  assert.equal(wav.length, 50);
  assert.deepEqual(wavToPcm(wav), pcm);
  assert.deepEqual(wavToPcm(pcm), pcm);
});

test('Whisper guard: silence, low-confidence segments and known hallucinations are dropped', async () => {
  const { pcmRms, SILENCE_RMS, speechText, isHallucination, createGroqWhisper } = await import('../speech.js');
  const silent = Buffer.alloc(32000);
  assert.ok(pcmRms(silent) < SILENCE_RMS);
  const loud = Buffer.alloc(32000);
  for (let i = 0; i < 16000; i += 1) loud.writeInt16LE(Math.round(Math.sin(i / 5) * 3000), i * 2);
  assert.ok(pcmRms(loud) > SILENCE_RMS);

  assert.equal(isHallucination('Hãy subscribe cho kênh Ghiền Mì Gõ để không bỏ lỡ những video hấp dẫn'), true);
  assert.equal(isHallucination('Tôi muốn dời lịch hẹn sang thứ Năm'), false);
  assert.equal(speechText({ segments: [
    { text: 'Tôi muốn dời lịch hẹn', no_speech_prob: 0.05, avg_logprob: -0.3 },
    { text: 'Cảm ơn các bạn đã theo dõi', no_speech_prob: 0.1, avg_logprob: -0.4 },
    { text: 'ừm', no_speech_prob: 0.9, avg_logprob: -1.2 },
  ] }), 'Tôi muốn dời lịch hẹn');

  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return { ok: true, json: async () => ({ text: 'Hãy subscribe cho kênh Ghiền Mì Gõ', segments: [{ text: 'Hãy subscribe cho kênh Ghiền Mì Gõ', no_speech_prob: 0.2, avg_logprob: -0.5 }] }) };
  };
  try {
    const whisper = createGroqWhisper({ apiKey: 'k' });
    assert.equal(await whisper(silent), '');
    assert.equal(calls, 0, 'silent clip is not sent to Groq');
    assert.equal(await whisper(loud), '');
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});

function tone(ms, amp) {
  const n = Math.round((16000 * ms) / 1000);
  const b = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i += 1) b.writeInt16LE(Math.round(Math.sin(i / 4) * amp), i * 2);
  return b;
}

test('Tôi muốn nói: stops automatically after you stop talking', async () => {
  const clips = [];
  const app = await start(async () => ({ vi: '', suggestions: [] }), {
    transcribeVi: async (pcm) => { clips.push(pcm.length); return 'Cho tôi một vé đi Bremen'; },
  });
  const c = connect(app.address().port);
  await c.open;
  c.ws.send(JSON.stringify({ type: 'vi_start' }));
  for (let i = 0; i < 10; i += 1) c.ws.send(tone(100, 8000), { binary: true }); // 1 s talking
  for (let i = 0; i < 13; i += 1) c.ws.send(tone(100, 50), { binary: true }); // 1.3 s quiet
  await c.until((m) => m.type === 'vi_auto_end');
  const say = await c.until((m) => m.type === 'say');
  assert.equal(say.vi, 'Cho tôi một vé đi Bremen');
  assert.equal(clips.length, 1);
  // After auto-end, audio goes back to the German STT (fake STT echoes text).
  c.ws.send(Buffer.from('Gute Reise'), { binary: true });
  await c.until((m) => m.type === 'interim' && m.text.endsWith('Gute Reise'));
  c.ws.close();
  app.close();
});

test('Tôi muốn nói: gives up when nothing is said', async () => {
  const app = await start(async () => ({ vi: '', suggestions: [] }), {
    vad: { speechRms: 0.015, minSpeechMs: 300, endSilenceMs: 1200, noSpeechTimeoutMs: 1000 },
  });
  const c = connect(app.address().port);
  await c.open;
  c.ws.send(JSON.stringify({ type: 'vi_start' }));
  for (let i = 0; i < 11; i += 1) c.ws.send(tone(100, 30), { binary: true });
  await c.until((m) => m.type === 'vi_timeout');
  assert.equal(c.messages.some((m) => m.type === 'say'), false);
  c.ws.close();
  app.close();
});

test('speak: synthesizes on request, caches replays', async () => {
  let ttsCalls = 0;
  const app = await start(async () => ({ vi: '', suggestions: [] }), {
    speakDe: async () => { ttsCalls += 1; return Buffer.alloc(2400); },
  });
  const c = connect(app.address().port);
  await c.open;
  c.ws.send(JSON.stringify({ type: 'speak', text: 'Ja, gerne.' }));
  await c.until((m) => m.type === 'audio');
  c.ws.send(JSON.stringify({ type: 'speak', text: 'Ja, gerne.' }));
  await c.until((m) => c.messages.filter((x) => x.type === 'audio').length === 2);
  assert.equal(ttsCalls, 1);
  c.ws.send(JSON.stringify({ type: 'speak', text: '   ' }));
  c.ws.send(JSON.stringify({ type: 'speak', text: 'Nein, danke.' }));
  await c.until((m) => c.messages.filter((x) => x.type === 'audio').length === 3);
  assert.equal(ttsCalls, 2);
  c.ws.close();
  app.close();
});

test('low-confidence speech (often not German) is ignored without calling the AI', async () => {
  const calls = [];
  const app = await start(async (input) => { calls.push(input.utterance); return { vi: 'ok', suggestions: [] }; });
  const c = connect(app.address().port);
  await c.open;
  c.ws.send(Buffer.from('~Anh ơi cho em hỏi'), { binary: true });
  c.ws.send(Buffer.from('|'), { binary: true });
  const ignored = await c.until((m) => m.type === 'ignored');
  assert.equal(ignored.text, 'Anh ơi cho em hỏi');
  assert.equal(c.messages.some((m) => m.type === 'interim'), false, 'unsure interim text is not shown');
  c.ws.send(Buffer.from('Guten Morgen'), { binary: true });
  c.ws.send(Buffer.from('|'), { binary: true });
  await c.until((m) => m.type === 'turn');
  assert.deepEqual(calls, ['Guten Morgen']);
  c.ws.close();
  app.close();
});

test('one-sentence mode never opens the paid German speech stream', async () => {
  let opened = 0;
  const app = await start(async () => ({ vi: '', suggestions: [] }), {
    sttFactory: (h) => { opened += 1; return fakeStt(h); },
  });
  const c = connect(app.address().port);
  await c.open;
  for (let i = 0; i < 2; i += 1) {
    c.ws.send(JSON.stringify({ type: 'vi_start' }));
    c.ws.send(Buffer.alloc(32000), { binary: true });
    c.ws.send(JSON.stringify({ type: 'vi_end' }));
    await c.until((m) => m.type === 'say' && c.messages.filter((x) => x.type === 'say').length === i + 1);
  }
  assert.equal(opened, 0);
  c.ws.close();
  app.close();
});

test('offline: online engine used while online, phone engine when offline or failing', async () => {
  const { withFallback, createNetMonitor, isNetworkError } = await import('../offline.js');
  const calls = [];
  const quiet = { log() {}, error() {} };
  let online = true;
  const net = { isOnline: () => online, markOffline: () => { online = false; } };
  const fn = withFallback({
    name: 't', net, log: quiet,
    online: async (x) => { calls.push('online'); if (x === 'down') throw new TypeError('fetch failed'); return { de: 'A' }; },
    local: async () => { calls.push('local'); return { de: 'B' }; },
  });
  assert.deepEqual(await fn('ok'), { de: 'A', engine: 'online' });
  assert.deepEqual(await fn('down'), { de: 'B', engine: 'local' }); // network error -> phone
  assert.equal(online, false, 'network error marks offline');
  assert.deepEqual(await fn('ok'), { de: 'B', engine: 'local' }); // offline: skip the internet entirely
  assert.deepEqual(calls, ['online', 'online', 'local', 'local']);

  // Slow internet: give up after the timeout and answer from the phone.
  online = true;
  const slow = withFallback({
    name: 's', net, log: quiet, onlineTimeoutMs: 50,
    online: () => new Promise((r) => setTimeout(() => r('late'), 500)),
    local: async () => 'phone',
  });
  assert.equal(await slow(), 'phone');

  // No phone engine configured: errors pass through.
  const onlyOnline = withFallback({ name: 'o', online: async () => { throw new Error('boom'); }, local: null, log: quiet });
  await assert.rejects(onlyOnline(), /boom/);

  assert.equal(isNetworkError(new TypeError('fetch failed')), true);
  assert.equal(isNetworkError(Object.assign(new Error('x'), { name: 'TimeoutError' })), true);
  assert.equal(isNetworkError(new Error('Groq API 400: bad request')), false);

  const states = [];
  const mon = createNetMonitor({ log: { log: (m) => states.push(m) }, fetchImpl: async () => { throw new Error('no'); } });
  await mon.probe();
  assert.equal(mon.isOnline(), false);
});

test('offline: whisper-server and llama-server clients talk the right protocol', async () => {
  const http = await import('node:http');
  const { createWhisperServerStt } = await import('../offline.js');
  const { createOpenAiChat } = await import('../llm-openai.js');
  const seen = [];
  const fake = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    seen.push({ url: req.url, body });
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url === '/inference') res.end(JSON.stringify({ text: ' xin chào ', segments: [{ text: ' xin chào ' }] }));
    else res.end(JSON.stringify({ choices: [{ message: { content: '{"de":"Hallo.","back":"Xin chào."}' } }] }));
  });
  await new Promise((r) => fake.listen(0, r));
  const base = `http://127.0.0.1:${fake.address().port}`;
  const stt = createWhisperServerStt({ url: base });
  const loud = Buffer.alloc(32000);
  for (let i = 0; i < loud.length; i += 2) loud.writeInt16LE(i % 4 ? 8000 : -8000, i);
  assert.equal(await stt(loud), 'xin chào');
  assert.equal(await stt(Buffer.alloc(32000)), '', 'silence never reaches the model');
  assert.match(seen[0].body, /name="language"\r\n\r\nvi/);
  const toGerman = createToGerman(createOpenAiChat({ baseUrl: base }), { system: 'x', withHistory: false });
  const r = await toGerman({ vi: 'xin chào', history: [{ who: 'me', text: 'a' }] });
  assert.deepEqual(r, { vi: 'xin chào', de: 'Hallo.', chunks: ['Hallo.'], back: 'Xin chào.' });
  const sent = JSON.parse(seen[1].body);
  assert.equal(seen[1].url, '/v1/chat/completions');
  assert.equal(sent.messages[1].content, 'xin chào', 'no history for the small phone model');
  assert.deepEqual(sent.response_format, { type: 'json_object' });
  fake.close();
});
