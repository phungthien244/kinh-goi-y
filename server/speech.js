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

export function createDeepgramTts({ apiKey, voice = 'aura-2-julius-de', timeoutMs = 15000 }) {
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
    return wavToPcm(Buffer.from(await res.arrayBuffer()));
  };
}
