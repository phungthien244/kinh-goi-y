import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { createDeepgramStt } from './stt-deepgram.js';
import { createClaudeChat } from './llm-claude.js';
import { createGroqChat } from './llm-groq.js';
import { chunkGerman, createSuggest, createToGerman, TO_GERMAN_LOCAL_PROMPT } from './prompt.js';
import { createOpenAiChat } from './llm-openai.js';
import { createNetMonitor, createWhisperServerStt, withFallback } from './offline.js';
import { createGroqWhisper, createDeepgramTts, pcmRms, pcmToWav, TTS_SAMPLE_RATE } from './speech.js';

const HISTORY_TURNS = 6;
const VI_MAX_BYTES = 16000 * 2 * 30; // 30 s of 16 kHz PCM16
const VI_MIN_BYTES = 16000 * 2 * 0.3; // shorter than 0.3 s = nothing said
const TTS_CACHE_SIZE = 30;
const SPEAK_MAX_CHARS = 300;
// German utterances Deepgram is less sure about than this are ignored (often not German at all).
export const DEFAULT_MIN_CONFIDENCE = 0.6;

function words(text) {
  return text.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean);
}

// True when the utterance looks like the wearer reading one of the shown suggestions aloud.
export function isOwnReply(utterance, suggestions) {
  const said = words(utterance);
  if (said.length < 2) return false;
  return suggestions.some((s) => {
    const target = new Set(words(s.de));
    const hits = said.filter((w) => target.has(w)).length;
    return hits / said.length >= 0.6;
  });
}

const TEST_PAGE = `<!doctype html><html lang="vi"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Test gõ chữ</title>
<style>body{font-family:system-ui,sans-serif;max-width:560px;margin:32px auto;padding:0 16px;background:#111;color:#eee}
input{width:100%;box-sizing:border-box;font-size:18px;padding:10px;border-radius:6px;border:1px solid #555;background:#222;color:#eee}
button{margin-top:10px;font-size:16px;padding:10px 18px;border:0;border-radius:6px;background:#2a8;color:#fff}
#log{margin-top:16px;color:#aaa;white-space:pre-line}</style></head><body>
<h2>Giả lập bạn muốn nói (tiếng Việt)</h2>
<p>Như khi bạn chạm gọng rồi nói 1 câu tiếng Việt. Mở agent trên Simulator trước.</p>
<form id="fv"><input id="tv" autofocus placeholder="Tôi muốn dời lịch hẹn sang thứ Năm"><button>Gửi</button></form>
<p><label><input type="checkbox" id="play" checked style="width:auto"> Phát ở đây tiếng Đức mỗi khi bạn vuốt tới trên kính (trình giả lập kính không phát được)</label></p>
<audio id="au" controls style="width:100%"></audio>
<div id="log"></div>
<script>
const token = new URLSearchParams(location.search).get('token') || '';
const log = (s) => { document.getElementById('log').textContent = s + '\\n' + document.getElementById('log').textContent; };
const submit = (formId, inputId, path) => document.getElementById(formId).onsubmit = async (e) => {
  e.preventDefault();
  const t = document.getElementById(inputId);
  const text = t.value.trim();
  if (!text) return;
  const r = await fetch(path + '?token=' + encodeURIComponent(token), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) log('Lỗi: ' + (d.error || r.status));
  else if (!d.sessions) log('Chưa có kính nào kết nối. Mở agent trên Simulator trước.');
  else {
    log('Đã gửi: ' + text); t.value = '';
  }
};
// Plays every German line the glasses ask to hear (tap), like the glasses speaker would.
let seen = null;
async function pollAudio() {
  try {
    if (document.getElementById('play').checked) {
      const after = seen === null ? Number.MAX_SAFE_INTEGER : seen;
      const r = await fetch('/test/last-audio?token=' + encodeURIComponent(token) + '&after=' + after);
      if (r.status === 204) {
        if (seen === null) seen = Number(r.headers.get('x-last-id')) || 0;
      } else if (r.status === 200) {
        seen = Number(r.headers.get('x-id')) || seen;
        const de = decodeURIComponent(r.headers.get('x-text') || '');
        const au = document.getElementById('au');
        au.src = URL.createObjectURL(await r.blob());
        au.play().catch(() => log('Bấm nút play để nghe'));
        log('Kính đọc: ' + de);
      }
    }
  } catch (_) {}
  setTimeout(pollAudio, 700);
}
pollAudio();
submit('fv', 'tv', '/test/say-vi');
</script></body></html>`;

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 10000) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(body || '{}')); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

export const DEFAULT_VAD = {
  speechRms: 0.015, // a chunk at least this loud counts as talking
  minSpeechMs: 300, // must talk at least this long before auto-ending
  endSilenceMs: 1000, // quiet this long after talking = finished
  noSpeechTimeoutMs: 6000, // nothing said for this long = give up
};

export function createApp({
  token, sttFactory, suggest, toGerman, transcribeVi, speakDe,
  vad = DEFAULT_VAD, minConfidence = DEFAULT_MIN_CONFIDENCE, log = console,
}) {
  // Live glasses sessions; the typing test page injects text into all of them.
  const sessions = new Set();
  // Synthesized German lines, so replays do not call the TTS service again.
  const ttsCache = new Map();
  // Most recent German speech, so the /test page can play it in the browser.
  let lastAudio = null;
  let audioSeq = 0;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    if (url.pathname === '/test/last-audio') {
      if (url.searchParams.get('token') !== token) { res.writeHead(401); res.end(); return; }
      const after = Number(url.searchParams.get('after')) || 0;
      if (!lastAudio || lastAudio.id <= after) {
        res.writeHead(204, { 'x-last-id': String(lastAudio ? lastAudio.id : 0) });
        res.end();
        return;
      }
      res.writeHead(200, {
        'content-type': 'audio/wav',
        'cache-control': 'no-store',
        'x-id': String(lastAudio.id),
        'x-text': encodeURIComponent(lastAudio.de),
      });
      res.end(pcmToWav(lastAudio.pcm, TTS_SAMPLE_RATE));
      return;
    }
    if (url.pathname === '/test' || url.pathname === '/test/say' || url.pathname === '/test/say-vi') {
      if (url.searchParams.get('token') !== token) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end('{"error":"Sai token. Mở /test?token=<APP_TOKEN>"}');
        return;
      }
      if (url.pathname === '/test') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(TEST_PAGE);
        return;
      }
      if (req.method === 'POST') {
        try {
          const { text } = await readJson(req);
          const clean = typeof text === 'string' ? text.trim().slice(0, 500) : '';
          if (!clean) throw new Error('empty');
          const vi = url.pathname === '/test/say-vi';
          sessions.forEach((s) => (vi ? s.injectVi(clean) : s.inject(clean)));
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ sessions: sessions.size }));
        } catch {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end('{"error":"Thiếu nội dung"}');
        }
        return;
      }
    }
    res.writeHead(404);
    res.end();
  });

  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname !== '/ws' || url.searchParams.get('token') !== token) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws));
  });

  wss.on('connection', (client) => {
    const history = [];
    let lastSuggestions = [];
    let lastSaid = null; // German line produced by "Tôi muốn nói", awaiting the wearer to read it
    let buffer = '';
    let queue = Promise.resolve();
    let viMode = false;
    let viChunks = [];
    let viBytes = 0;

    const send = (msg) => {
      if (client.readyState === client.OPEN) client.send(JSON.stringify(msg));
    };
    const sendBinary = (buf) => {
      if (client.readyState === client.OPEN) client.send(buf, { binary: true });
    };

    const handleUtterance = async (utterance) => {
      const ownLines = lastSaid ? [...lastSuggestions, lastSaid] : lastSuggestions;
      if (isOwnReply(utterance, ownLines)) {
        history.push({ who: 'me', text: utterance });
        send({ type: 'self', de: utterance });
        return;
      }
      send({ type: 'thinking', de: utterance });
      try {
        const result = await suggest({ utterance, history: history.slice(-HISTORY_TURNS) });
        history.push({ who: 'them', text: utterance });
        lastSuggestions = result.suggestions;
        send({ type: 'turn', de: utterance, vi: result.vi, suggestions: result.suggestions });
      } catch (err) {
        log.error('[llm]', err.message);
        send({ type: 'error', message: 'Không tạo được gợi ý' });
      }
      while (history.length > HISTORY_TURNS * 2) history.shift();
    };

    // Deepgram confidence of the final pieces of the current utterance. Speech that is
    // not German (e.g. Vietnamese nearby) usually comes back with low confidence.
    let confSum = 0;
    let confCount = 0;

    const flush = () => {
      const utterance = buffer.trim();
      const confidence = confCount ? confSum / confCount : 1;
      buffer = '';
      confSum = 0;
      confCount = 0;
      if (!utterance) return;
      if (confidence < minConfidence) {
        send({ type: 'ignored', text: utterance });
        return;
      }
      queue = queue.then(() => handleUtterance(utterance));
    };

    // German listening is only used by older agents: open the paid STT stream lazily,
    // on the first audio chunk outside "Tôi muốn nói".
    let stt = null;
    const sttHandlers = {
      onInterim: (text, confidence = 1) => {
        if (confidence >= minConfidence) send({ type: 'interim', text: `${buffer} ${text}`.trim() });
      },
      onFinal: (text, confidence = 1) => {
        buffer = `${buffer} ${text}`;
        confSum += confidence;
        confCount += 1;
      },
      onUtteranceEnd: flush,
      onError: (err) => {
        log.error('[stt]', err.message);
        send({ type: 'error', message: 'Lỗi nhận dạng giọng nói' });
      },
    };

    // Typed text from /test behaves exactly like a finished spoken utterance.
    const session = {
      inject(text) {
        send({ type: 'interim', text });
        queue = queue.then(() => handleUtterance(text));
      },
      injectVi(text) {
        queue = queue.then(() => handleVietnamese(null, text));
      },
    };
    sessions.add(session);

    // "Tôi muốn nói": Vietnamese clip -> text -> German B1 line (shown, not spoken).
    const handleVietnamese = async (pcm, typed) => {
      send({ type: 'vi_processing' });
      const t0 = Date.now();
      const secs = (ms) => (ms / 1000).toFixed(1) + 's';
      try {
        const heard = typed || await transcribeVi(pcm);
        const t1 = Date.now();
        log.log(`[vi] nhận giọng ${secs(t1 - t0)}: ${heard || '(không nghe rõ)'}`);
        if (!heard) {
          send({ type: 'say_error', message: 'Không nghe rõ. Chạm để nói lại, nói gần và to hơn' });
          return;
        }
        send({ type: 'vi_text', vi: heard });
        const result = await toGerman({ vi: heard, history: history.slice(-HISTORY_TURNS) });
        log.log(`[vi] dịch ${secs(Date.now() - t1)} (${result.engine === 'local' ? 'trên điện thoại' : 'trên mạng'}): ${result.de}`);
        const { vi, de } = result;
        const chunks = Array.isArray(result.chunks) && result.chunks.length ? result.chunks : chunkGerman(de);
        lastSaid = { de };
        history.push({ who: 'me', text: de });
        while (history.length > HISTORY_TURNS * 2) history.shift();
        send({ type: 'say', vi, de, chunks, back: result.back || '', engine: result.engine || 'online' });
      } catch (err) {
        log.error('[vi]', err.message);
        send({ type: 'say_error', message: 'Không dịch được câu của bạn' });
      }
    };

    // Tap on the glasses: read one German line aloud (only when asked).
    const handleSpeak = async (text) => {
      try {
        let audio = ttsCache.get(text);
        if (!audio) {
          audio = await speakDe(text);
          ttsCache.set(text, audio);
          if (ttsCache.size > TTS_CACHE_SIZE) ttsCache.delete(ttsCache.keys().next().value);
        }
        if (!audio.length) throw new Error('empty audio');
        sendBinary(audio);
        lastAudio = { id: ++audioSeq, pcm: audio, de: text };
      } catch (err) {
        log.error('[tts]', err.message);
        send({ type: 'say_audio_error', message: 'Không đọc được tiếng Đức' });
      }
    };

    // Voice activity in VI mode, measured on the incoming 100 ms chunks.
    let viSpeechMs = 0; // loud audio heard so far
    let viSilenceMs = 0; // quiet audio since the last loud chunk
    let viTotalMs = 0;

    const finishVi = () => {
      viMode = false;
      const pcm = Buffer.concat(viChunks);
      viChunks = [];
      if (pcm.length < VI_MIN_BYTES) {
        send({ type: 'say_error', message: 'Không nghe thấy gì. Chạm để nói lại' });
        return;
      }
      queue = queue.then(() => handleVietnamese(pcm));
    };

    const trackVoice = (chunk) => {
      const ms = (chunk.length / 2 / 16000) * 1000;
      viTotalMs += ms;
      if (pcmRms(chunk) >= vad.speechRms) {
        viSpeechMs += ms;
        viSilenceMs = 0;
      } else {
        viSilenceMs += ms;
      }
      if (viSpeechMs >= vad.minSpeechMs && viSilenceMs >= vad.endSilenceMs) {
        send({ type: 'vi_auto_end' });
        finishVi();
      } else if (viSpeechMs < vad.minSpeechMs && viTotalMs >= vad.noSpeechTimeoutMs) {
        viMode = false;
        viChunks = [];
        send({ type: 'vi_timeout' });
      }
    };

    const onControl = (msg) => {
      if (msg.type === 'vi_start') {
        viMode = true;
        viChunks = [];
        viBytes = 0;
        viSpeechMs = 0;
        viSilenceMs = 0;
        viTotalMs = 0;
      } else if (msg.type === 'vi_end' && viMode) {
        finishVi();
      } else if (msg.type === 'vi_cancel') {
        viMode = false;
        viChunks = [];
      } else if (msg.type === 'speak' && typeof msg.text === 'string') {
        const text = msg.text.trim().slice(0, SPEAK_MAX_CHARS);
        if (text) handleSpeak(text);
      }
    };

    client.on('message', (data, isBinary) => {
      if (!isBinary) {
        let msg;
        try { msg = JSON.parse(data.toString()); } catch { return; }
        if (msg && typeof msg.type === 'string') onControl(msg);
        return;
      }
      if (viMode) {
        const chunk = Buffer.from(data);
        if (viBytes < VI_MAX_BYTES) {
          viChunks.push(chunk);
          viBytes += chunk.length;
        }
        trackVoice(chunk);
        return;
      }
      if (!stt) {
        try {
          stt = sttFactory(sttHandlers);
        } catch (err) {
          log.error('[stt]', err.message);
          stt = { send() {}, close() {} }; // German listening unavailable: drop the audio
          send({ type: 'error', message: 'Chế độ nghe tiếng Đức chưa được cấu hình' });
        }
      }
      stt.send(data);
    });
    client.on('close', () => {
      sessions.delete(session);
      if (stt) stt.close();
    });
  });

  return server;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { process.loadEnvFile(); } catch { /* .env is optional when vars are set elsewhere */ }
  const env = process.env;
  const provider = (env.LLM_PROVIDER || 'groq').toLowerCase();
  if (provider !== 'groq' && provider !== 'claude') {
    console.error(`LLM_PROVIDER phải là "groq" hoặc "claude" (đang là "${provider}")`);
    process.exit(1);
  }
  if (!env.APP_TOKEN) {
    console.error('Thiếu biến môi trường: APP_TOKEN (xem .env.example)');
    process.exit(1);
  }

  // Internet AI (best quality). Missing keys = that part runs on the phone only.
  const hasGroq = Boolean(env.GROQ_API_KEY);
  const onlineChat = provider === 'claude' && env.ANTHROPIC_API_KEY
    ? createClaudeChat({ apiKey: env.ANTHROPIC_API_KEY, model: env.CLAUDE_MODEL || undefined })
    : (hasGroq ? createGroqChat({ apiKey: env.GROQ_API_KEY, model: env.GROQ_MODEL || undefined }) : null);
  const onlineStt = hasGroq ? createGroqWhisper({ apiKey: env.GROQ_API_KEY }) : null;

  // Offline AI on the phone (whisper-server + llama-server), see scripts/termux-*.sh.
  const localStt = env.LOCAL_WHISPER_URL ? createWhisperServerStt({ url: env.LOCAL_WHISPER_URL }) : null;
  const localChat = env.LOCAL_LLM_URL ? createOpenAiChat({ baseUrl: env.LOCAL_LLM_URL }) : null;

  if (!onlineStt && !localStt) {
    console.error('Cần GROQ_API_KEY (nhận giọng trên mạng) hoặc LOCAL_WHISPER_URL (nhận giọng trên điện thoại)');
    process.exit(1);
  }
  if (!onlineChat && !localChat) {
    console.error('Cần GROQ_API_KEY / ANTHROPIC_API_KEY (dịch trên mạng) hoặc LOCAL_LLM_URL (dịch trên điện thoại)');
    process.exit(1);
  }

  const offlineReady = Boolean(localStt || localChat);
  const net = offlineReady ? createNetMonitor().start() : null;
  const onlineTimeoutMs = Number(env.ONLINE_TIMEOUT_MS) || 6000;
  const transcribeVi = withFallback({ name: 'nhận giọng', online: onlineStt, local: localStt, net, onlineTimeoutMs });
  const toGerman = withFallback({
    name: 'dịch',
    online: onlineChat ? createToGerman(onlineChat) : null,
    local: localChat ? createToGerman(localChat, { system: TO_GERMAN_LOCAL_PROMPT, withHistory: false }) : null,
    net,
    onlineTimeoutMs,
  });

  // German voice (Deepgram) only works with internet; fail fast when offline.
  const voice = env.DEEPGRAM_TTS_VOICE || undefined;
  const deepgramTts = env.DEEPGRAM_API_KEY ? createDeepgramTts({ apiKey: env.DEEPGRAM_API_KEY, voice }) : null;
  const speakDe = async (text) => {
    if (!deepgramTts) throw new Error('Chưa có DEEPGRAM_API_KEY');
    if (net && !net.isOnline()) throw new Error('Không có mạng');
    return deepgramTts(text);
  };

  console.log(`Nhận giọng: ${[onlineStt && 'Groq', localStt && 'điện thoại'].filter(Boolean).join(' → ')}`
    + ` | Dịch: ${[onlineChat && provider, localChat && 'điện thoại'].filter(Boolean).join(' → ')}`
    + ` | Giọng đọc: ${deepgramTts ? (voice || 'aura-2-julius-de') : 'không có'}`);
  const app = createApp({
    token: env.APP_TOKEN,
    suggest: createSuggest(onlineChat || localChat),
    toGerman,
    transcribeVi,
    speakDe,
    minConfidence: env.STT_MIN_CONFIDENCE ? Number(env.STT_MIN_CONFIDENCE) : undefined,
    sttFactory: (handlers) => {
      if (!env.DEEPGRAM_API_KEY) throw new Error('Chưa có DEEPGRAM_API_KEY');
      return createDeepgramStt({ apiKey: env.DEEPGRAM_API_KEY, model: env.DEEPGRAM_MODEL || undefined, ...handlers });
    },
  });
  const port = Number(env.PORT) || 8080;
  // HOST=0.0.0.0 so the glasses can reach the phone over its Wi-Fi hotspot.
  app.listen(port, env.HOST || undefined, () => console.log(`Server chạy ở cổng ${port} (WebSocket: /ws)`));
}
