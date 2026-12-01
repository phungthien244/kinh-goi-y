// Streaming German speech-to-text via Deepgram's live WebSocket API.
// Input: raw PCM16 little-endian, 16 kHz, mono.
import WebSocket from 'ws';

export function createDeepgramStt({ apiKey, model = 'nova-3', onInterim, onFinal, onUtteranceEnd, onError }) {
  const params = new URLSearchParams({
    model,
    language: 'de',
    encoding: 'linear16',
    sample_rate: '16000',
    channels: '1',
    interim_results: 'true',
    smart_format: 'true',
    endpointing: '400',
    utterance_end_ms: '1200',
    vad_events: 'true',
  });
  const ws = new WebSocket(`wss://api.deepgram.com/v1/listen?${params}`, {
    headers: { Authorization: `Token ${apiKey}` },
  });

  const pending = [];
  let closed = false;
  const keepAlive = setInterval(() => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'KeepAlive' }));
  }, 8000);

  ws.on('open', () => {
    while (pending.length) ws.send(pending.shift());
  });

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (msg.type === 'Results') {
      const alt = msg.channel?.alternatives?.[0] || {};
      const text = alt.transcript || '';
      const confidence = typeof alt.confidence === 'number' ? alt.confidence : 1;
      if (msg.is_final) {
        if (text) onFinal(text, confidence);
        if (msg.speech_final) onUtteranceEnd();
      } else if (text) {
        onInterim(text, confidence);
      }
    } else if (msg.type === 'UtteranceEnd') {
      onUtteranceEnd();
    }
  });

  ws.on('error', (err) => { if (!closed) onError(err); });
  ws.on('close', (code) => {
    clearInterval(keepAlive);
    if (!closed && code !== 1000) onError(new Error(`Deepgram closed (${code})`));
  });

  return {
    send(chunk) {
      if (closed) return;
      if (ws.readyState === WebSocket.OPEN) ws.send(chunk);
      else if (ws.readyState === WebSocket.CONNECTING && pending.length < 200) pending.push(chunk);
    },
    close() {
      if (closed) return;
      closed = true;
      clearInterval(keepAlive);
      try {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'CloseStream' }));
        ws.close(1000);
      } catch { /* ignore */ }
    },
  };
}
