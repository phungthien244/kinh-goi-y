// Offline support: speech recognition and translation running on the phone itself,
// used automatically when the internet is gone or too slow.
import { isHallucination, pcmRms, pcmToWav, SILENCE_RMS, speechText } from './speech.js';

// Vietnamese speech-to-text with whisper.cpp's `whisper-server` (model stays loaded).
export function createWhisperServerStt({ url, language = 'vi', timeoutMs = 30000 }) {
  const endpoint = `${url.replace(/\/+$/, '')}/inference`;
  return async function transcribeVi(pcm) {
    if (pcmRms(pcm) < SILENCE_RMS) return '';
    const form = new FormData();
    form.append('file', new Blob([pcmToWav(pcm)], { type: 'audio/wav' }), 'speech.wav');
    form.append('language', language);
    form.append('temperature', '0.0');
    form.append('response_format', 'verbose_json');
    const res = await fetch(endpoint, { method: 'POST', body: form, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`Local Whisper ${res.status}: ${body.slice(0, 200)}`);
    }
    const text = speechText(await res.json());
    return isHallucination(text) ? '' : text;
  };
}

// Errors that mean "no usable internet" (as opposed to e.g. a bad request).
export function isNetworkError(err) {
  if (!err) return false;
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return true;
  const code = err.code || (err.cause && err.cause.code) || '';
  if (/^(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|UND_ERR)/.test(code)) return true;
  return /fetch failed|network|timed? ?out/i.test(String(err.message || ''));
}

// Keeps a cheap "is the internet usable?" flag up to date in the background.
export function createNetMonitor({
  url = 'https://api.groq.com', intervalMs = 15000, timeoutMs = 3000, fetchImpl = fetch, log = console,
} = {}) {
  let online = true;
  let timer = null;
  const set = (value) => {
    if (value !== online) log.log(value ? '[mạng] Có internet: dùng AI trên mạng' : '[mạng] Mất internet: dùng AI trên điện thoại');
    online = value;
  };
  const probe = async () => {
    try {
      await fetchImpl(url, { method: 'HEAD', signal: AbortSignal.timeout(timeoutMs) });
      set(true); // any HTTP answer means the network works
    } catch {
      set(false);
    }
  };
  return {
    isOnline: () => online,
    markOffline: () => { set(false); },
    probe,
    start() { probe(); timer = setInterval(probe, intervalMs); if (timer.unref) timer.unref(); return this; },
    stop() { if (timer) clearInterval(timer); timer = null; },
  };
}

function withTimeout(promise, ms) {
  if (!ms) return promise;
  let t;
  const timeout = new Promise((_, reject) => {
    t = setTimeout(() => reject(Object.assign(new Error('timed out'), { name: 'TimeoutError' })), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(t));
}

// Try the internet service first (when online), otherwise or on failure the phone's own one.
// Object results get `engine: 'online' | 'local'` so the glasses can show which one answered.
export function withFallback({ name, online, local, net, onlineTimeoutMs = 6000, log = console }) {
  const tag = (value, engine) => {
    if (value && typeof value === 'object' && !Buffer.isBuffer(value)) value.engine = engine;
    return value;
  };
  return async (...args) => {
    if (online && (!local || !net || net.isOnline())) {
      try {
        return tag(await withTimeout(online(...args), local ? onlineTimeoutMs : 0), 'online');
      } catch (err) {
        if (!local) throw err;
        log.error(`[${name}] AI trên mạng lỗi (${err.message}), chuyển sang AI trên điện thoại`);
        if (net && isNetworkError(err)) net.markOffline();
      }
    }
    if (!local) throw new Error('Không có mạng');
    return tag(await local(...args), 'local');
  };
}
