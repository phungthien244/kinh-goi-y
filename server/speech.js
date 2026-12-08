// Vietnamese speech-to-text (Groq Whisper) and German text-to-speech (Deepgram Aura-2).

export const TTS_SAMPLE_RATE = 24000;

// Wrap raw PCM16 mono into a WAV file so Whisper can read it.
export function pcmToWav(pcm, sampleRate = 16000) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

// Return the PCM payload of a WAV file (or the input unchanged if it is not RIFF).
export function wavToPcm(buf) {
  if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF') return buf;
  let offset = 12;
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    if (id === 'data') return buf.subarray(offset + 8, Math.min(buf.length, offset + 8 + size));
    offset += 8 + size + (size & 1);
  }
  return Buffer.alloc(0);
}

// Loudness of PCM16 audio, 0 (silence) .. 1 (full scale).
export function pcmRms(pcm) {
  const n = pcm.length >> 1;
  if (!n) return 0;
  let sum = 0;
  for (let i = 0; i < n; i += 1) {
    const s = pcm.readInt16LE(i * 2) / 32768;
    sum += s * s;
  }
  return Math.sqrt(sum / n);
}

// Below this the clip is treated as "nothing said" (about -48 dBFS).
export const SILENCE_RMS = 0.004;

// Lines Whisper is known to invent on silent or noisy Vietnamese audio
// (end-of-video phrases from its YouTube training data).
const HALLUCINATIONS = [
  /subscribe/i,
  /đăng\s*ký\s*kênh/i,
  /ghiền\s*mì\s*gõ/i,
  /like\s*(và|and)\s*share/i,
  /bỏ\s*lỡ\s*những\s*video/i,
  /cảm\s*ơn\s*(các\s*bạn\s*)?đã\s*(theo\s*dõi|xem)/i,
  /hẹn\s*gặp\s*lại\s*(các\s*bạn\s*)?trong\s*(những\s*)?video/i,
];

export function isHallucination(text) {
  return HALLUCINATIONS.some((re) => re.test(text));
}

// Keep only segments Whisper itself believes contain speech.
export function speechText(data) {
  if (!Array.isArray(data.segments)) return String(data.text || '').trim();
  return data.segments
    .filter((s) => !(s.no_speech_prob > 0.6 && s.avg_logprob < -0.7))
    .map((s) => String(s.text || '').trim())
    .filter((t) => t && !isHallucination(t))
    .join(' ')
    .trim();
}

export function createGroqWhisper({ apiKey, model = 'whisper-large-v3-turbo', timeoutMs = 15000 }) {
  return async function transcribeVi(pcm) {
    if (pcmRms(pcm) < SILENCE_RMS) return '';
    const form = new FormData();
    form.append('file', new Blob([pcmToWav(pcm)], { type: 'audio/wav' }), 'speech.wav');
    form.append('model', model);
    form.append('language', 'vi');
    form.append('temperature', '0');
    form.append('response_format', 'verbose_json');
    const res = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
      method: 'POST',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { authorization: `Bearer ${apiKey}` },
      body: form,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`Groq Whisper ${res.status}: ${body.slice(0, 200)}`);
    }
    const text = speechText(await res.json());
    return isHallucination(text) ? '' : text;
  };
}

export function createDeepgramTts({ apiKey, voice = 'aura-2-elara-de', speed = 0.85, timeoutMs = 15000 }) {
  return async function speakDe(text) {
    const params = new URLSearchParams({
      model: voice,
      encoding: 'linear16',
      sample_rate: String(TTS_SAMPLE_RATE),
      container: 'wav',
    });
    const res = await fetch(`https://api.deepgram.com/v1/speak?${params}`, {
      method: 'POST',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { authorization: `Token ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ text }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`Deepgram TTS ${res.status}: ${body.slice(0, 200)}`);
    }
    return timeStretch(wavToPcm(Buffer.from(await res.arrayBuffer())), speed);
  };
}

// Slow speech down (speed < 1) without changing the pitch (WSOLA time-stretch).
// Deepgram cannot change the speed of its German voices, so it is done here.
export function timeStretch(pcm, speed, sampleRate = TTS_SAMPLE_RATE) {
  if (!speed || Math.abs(speed - 1) < 0.01 || pcm.length < 4) return pcm;
  const n = pcm.length >> 1;
  const x = new Float32Array(n);
  for (let i = 0; i < n; i += 1) x[i] = pcm.readInt16LE(i * 2);

  const N = Math.round(0.03 * sampleRate); // 30 ms frames
  const Hs = N >> 1; // output hop
  const Ha = Hs * speed; // input hop
  const tol = Math.round(0.008 * sampleRate); // search ±8 ms for the best match
  const win = new Float32Array(N);
  for (let i = 0; i < N; i += 1) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1));

  const outLen = Math.ceil(n / speed) + N;
  const y = new Float32Array(outLen);
  const w = new Float32Array(outLen);
  let prev = 0;
  let out = 0;
  for (let k = 0; ; k += 1) {
    const nominal = Math.round(k * Ha);
    if (nominal + N >= n) break;
    let pos = nominal;
    if (k > 0) {
      // Pick the frame that best continues what was just written.
      const ref = prev + Hs;
      let best = -Infinity;
      const lo = Math.max(0, nominal - tol);
      const hi = Math.min(n - N - 1, nominal + tol);
      for (let p = lo; p <= hi; p += 1) {
        let c = 0;
        for (let i = 0; i < Hs; i += 2) c += x[ref + i] * x[p + i];
        if (c > best) { best = c; pos = p; }
      }
    }
    for (let i = 0; i < N; i += 1) {
      y[out + i] += x[pos + i] * win[i];
      w[out + i] += win[i];
    }
    prev = pos;
    out += Hs;
  }
  const len = Math.min(outLen, out + Hs);
  const res = Buffer.alloc(len * 2);
  for (let i = 0; i < len; i += 1) {
    const v = w[i] > 1e-3 ? y[i] / w[i] : 0;
    res.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(v))), i * 2);
  }
  return res;
}
