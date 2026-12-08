<script def>
{
  "navigationBarTitleText": "Nova"
}
</script>

<script setup>
import { SERVER_URL, APP_TOKEN } from '../../config.js';

// One sentence at a time: tap -> say one Vietnamese sentence -> German line to read aloud.
// The mic is only open while you speak; nothing listens in the background.
const CONNECT_TIMEOUT_MS = 10000;
const CHUNK_MS = 100;
const SAY_MAX_MS = 12000; // one sentence: stop recording after this long anyway
const TRANSLATE_MAX_MS = 40000; // never stay on "Đang dịch…" longer than this (offline AI can be slow)
const WS_IDLE_CLOSE_MS = 180000; // close the connection after 3 min without use (battery)
const TTS_RATE = 24000;
const ECHO_GUARD_MS = 300;
const AUDIO_CACHE_SIZE = 8;
const WHEEL_DEBOUNCE_MS = 400;
// Favor the wearer's own (quiet) voice.
const WEARER_MODES = ['wearer'];

const READY_STATUS = 'Chạm để nói 1 câu';
// Opening the app (e.g. "Rokid, mở Nói Đức") starts listening right away.
// Short wait so the assistant's own reply sound is not recorded.
const AUTO_START_DELAY_MS = 800;

// MediaRecorder audio/wav chunks may start with a 44-byte RIFF header.
// Strip it and keep raw little-endian PCM16 (same approach as the
// rokid-aiui-demos live translator, verified on device).
function wavChunkToPcm(ab) {
  const u8 = new Uint8Array(ab);
  const isRiff = u8.length >= 4 && u8[0] === 0x52 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x46;
  const offset = isRiff ? 44 : 0;
  const usable = (ab.byteLength - offset) & ~1;
  if (usable <= 0) return null;
  return ab.slice(offset, offset + usable);
}

async function openMic(modes) {
  const media = typeof navigator !== 'undefined' && navigator && navigator.mediaDevices;
  if (!media || typeof media.getUserMedia !== 'function') {
    throw new Error('Thiết bị không có API micro');
  }
  let lastError = null;
  for (const microphoneMode of modes) {
    try {
      return await media.getUserMedia({
        audio: { captureSource: 'microphone', microphoneMode, sampleRate: 16000, channelCount: 1, echoCancellation: false },
      });
    } catch (error) {
      lastError = error;
      if (!error || error.name !== 'OverconstrainedError') throw error;
    }
  }
  try {
    return await media.getUserMedia({ audio: true });
  } catch (error) {
    throw lastError || error;
  }
}

function pcm16ToFloat32(ab) {
  const view = new DataView(ab);
  const n = ab.byteLength >> 1;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i += 1) out[i] = view.getInt16(i * 2, true) / 32768;
  return out;
}

const EMPTY_RESULT = { heardVi: '', de: '', c0: '', c1: '', c2: '', c3: '', back: '' };

export default {
  data: {
    // ready | recording | translating | result | error
    phase: 'ready',
    status: 'Đang kết nối…',
    inCard: false,
    heardVi: '',
    de: '',
    c0: '',
    c1: '',
    c2: '',
    c3: '',
    back: '',
  },

  onLoad() {
    this.ws = null;
    this.wsReady = null; // promise of the current connection attempt
    this.stream = null;
    this.recorder = null;
    this.audioCtx = null;
    this.player = null;
    this.sayTimer = null;
    this.translateTimer = null;
    this.autoTimer = null;
    this.autoStarted = false; // current sentence was started by opening the app
    this.muteUntil = 0;
    this.run = 0;
    this.audioCache = new Map();
    this.pendingSpeak = null;
    this.lastActivity = Date.now();
    this.lastInputAt = 0;
    this.lastWheelAt = 0;
    this.idleTimer = setInterval(() => this.checkIdle(), 10000);

    // Ring controllers that behave like a Bluetooth mouse: click -> tap, wheel -> swipe.
    const self = this;
    this.onTapEvent = () => self.handleInput('tap');
    this.onWheelEvent = (e) => {
      const now = Date.now();
      if (now - self.lastWheelAt < WHEEL_DEBOUNCE_MS) return;
      self.lastWheelAt = now;
      const dy = (e && (e.deltaY || e.detail)) || 0;
      self.handleInput(dy < 0 ? 'up' : 'down');
    };
    try {
      if (typeof this.addEventListener === 'function') this.addEventListener('tap', this.onTapEvent);
      if (typeof addEventListener === 'function') addEventListener('wheel', this.onWheelEvent);
    } catch (error) {
      console.warn('[goiy] pointer listeners unavailable', error);
    }
  },

  onShow() {
    const phase = this.data.phase;
    if (phase === 'recording' || phase === 'translating') return;
    // Opening the app = start one sentence straight away (no first tap needed).
    const run = this.run;
    if (this.autoTimer) clearTimeout(this.autoTimer);
    this.autoTimer = setTimeout(() => {
      this.autoTimer = null;
      if (run === this.run && this.data.phase !== 'recording' && this.data.phase !== 'translating') {
        this.startSay(true);
      }
    }, AUTO_START_DELAY_MS);
    // Connect meanwhile (no mic yet), so recording can start without waiting.
    this.connect().catch(() => {});
  },

  // _current = small card in the chat flow (no audio playback),
  // _blank = full screen after a double tap (audio allowed).
  onTargetChanged(target) {
    console.log('[goiy] target', target);
    this.setData({ inCard: target === '_current' });
  },

  onHide() {
    if (this.autoTimer) { clearTimeout(this.autoTimer); this.autoTimer = null; }
    if (this.data.phase === 'recording') this.cancelSay('Đã huỷ');
    this.closeSocket();
  },

  onUnload() {
    if (this.autoTimer) { clearTimeout(this.autoTimer); this.autoTimer = null; }
    this.stopMic();
    this.closeSocket();
    if (this.idleTimer) { clearInterval(this.idleTimer); this.idleTimer = null; }
    try {
      if (typeof this.removeEventListener === 'function') this.removeEventListener('tap', this.onTapEvent);
      if (typeof removeEventListener === 'function') removeEventListener('wheel', this.onWheelEvent);
    } catch (_) {}
    if (this.player) {
      try { this.player.stop(); } catch (_) {}
      try { this.player.destroy(); } catch (_) {}
      this.player = null;
    }
    if (this.audioCtx) {
      try { Promise.resolve(this.audioCtx.close()).catch(() => {}); } catch (_) {}
      this.audioCtx = null;
    }
  },

  onKeyUp(e) {
    const key = (e && (e.code || e.key)) || '';
    let action = null;
    if (key === 'Enter' || key === 'Space') action = 'tap';
    // Swipe forward = ArrowUp, swipe backward = ArrowDown (observed in the simulators).
    else if (key === 'ArrowUp' || key === 'ArrowRight') action = 'up';
    else if (key === 'ArrowDown' || key === 'ArrowLeft') action = 'down';
    if (!action) return; // Backspace: keep host default (go back / close agent).
    if (e && typeof e.preventDefault === 'function') e.preventDefault();
    this.handleInput(action);
  },

  // tap  = start a sentence / finish it now
  // up   = hear the German line (only when asked)
  // down = cancel while speaking / clear the screen
  handleInput(action) {
    const now = Date.now();
    // A ring click may arrive both as a key and as a tap event.
    if (action === 'tap' && now - this.lastInputAt < 250) return;
    if (action === 'tap') this.lastInputAt = now;
    this.lastActivity = now;
    if (this.autoTimer) { clearTimeout(this.autoTimer); this.autoTimer = null; }
    const phase = this.data.phase;

    if (action === 'tap') {
      if (phase === 'recording') this.finishSay();
      else if (phase === 'translating') this.setData({ status: 'Đang dịch, chờ chút… (vuốt lùi để huỷ)' });
      else this.startSay();
    } else if (action === 'up') {
      if (phase === 'result') this.speakCurrent();
    } else if (action === 'down') {
      if (phase === 'recording' || phase === 'translating') this.cancelSay('Đã huỷ · ' + READY_STATUS.toLowerCase());
      else if (phase === 'result' || phase === 'error') this.setData({ phase: 'ready', status: READY_STATUS, ...EMPTY_RESULT });
    }
  },

  checkIdle() {
    if (this.data.phase === 'recording' || this.data.phase === 'translating' || this.pendingSpeak) return;
    if (this.ws && Date.now() - this.lastActivity > WS_IDLE_CLOSE_MS) {
      console.log('[goiy] idle: closing connection');
      this.closeSocket();
    }
  },

  connect() {
    if (this.ws && this.ws.readyState === 1) return Promise.resolve(this.ws);
    if (this.wsReady) return this.wsReady;
    const run = this.run;
    this.wsReady = new Promise((resolve, reject) => {
      let ws;
      try {
        const sep = SERVER_URL.indexOf('?') >= 0 ? '&' : '?';
        ws = new WebSocket(SERVER_URL + sep + 'token=' + encodeURIComponent(APP_TOKEN));
        ws.binaryType = 'arraybuffer';
      } catch (error) {
        this.wsReady = null;
        reject(error);
        return;
      }
      this.ws = ws;
      const timer = setTimeout(() => {
        if (ws.readyState !== 1) {
          try { ws.close(); } catch (_) {}
          if (this.ws === ws) { this.ws = null; this.wsReady = null; }
          reject(new Error('Hết thời gian kết nối server'));
        }
      }, CONNECT_TIMEOUT_MS);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        this.wsReady = null;
        resolve(ws);
      });
      ws.addEventListener('message', (event) => this.onServerMessage(event));
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        if (this.ws === ws) { this.ws = null; this.wsReady = null; }
        reject(new Error('Mất kết nối server'));
      });
      ws.addEventListener('close', () => {
        clearTimeout(timer);
        if (this.ws !== ws) return;
        this.ws = null;
        this.wsReady = null;
        const phase = this.data.phase;
        if (phase === 'recording' || phase === 'translating') {
          this.stopMic();
          this.showError('Mất kết nối server');
        }
      });
    });
    this.wsReady.catch(() => {
      if (run === this.run && this.data.phase === 'ready') this.setData({ status: 'Chưa kết nối được · ' + READY_STATUS.toLowerCase() });
    });
    return this.wsReady;
  },

  closeSocket() {
    const ws = this.ws;
    this.ws = null;
    this.wsReady = null;
    if (ws) { try { ws.close(); } catch (_) {} }
  },

  sendJson(msg) {
    if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(msg));
  },

  // auto: started by opening the app rather than by a tap.
  async startSay(auto) {
    const run = ++this.run;
    this.autoStarted = auto === true;
    this.pendingSpeak = null;
    // Stop any German line still playing, so the mic does not pick it up.
    if (this.player) {
      try { this.player.stop(); } catch (_) {}
      try { this.player.destroy(); } catch (_) {}
      this.player = null;
    }
    this.setData({ phase: 'recording', status: 'Đang mở micro…', ...EMPTY_RESULT });

    // Fallback player, created inside the tap handler so later playback is allowed.
    if (!this.audioCtx && typeof AudioPlayer !== 'function') {
      try { this.audioCtx = new AudioContext(); } catch (_) { this.audioCtx = null; }
    }
    if (this.audioCtx && this.audioCtx.state === 'suspended') {
      Promise.resolve(this.audioCtx.resume()).catch(() => {});
    }

    let ws;
    try {
      if (!this.ws || this.ws.readyState !== 1) this.setData({ status: 'Đang kết nối…' });
      ws = await this.connect();
    } catch (error) {
      if (run === this.run) this.showError((error && error.message) || 'Không kết nối được server');
      return;
    }
    if (run !== this.run) return;

    try {
      this.stream = await openMic(WEARER_MODES);
    } catch (error) {
      if (run === this.run) this.showError('Không mở được micro: ' + ((error && (error.message || error.name)) || error));
      return;
    }
    if (run !== this.run) { this.stopMic(); return; }

    try {
      if (!MediaRecorder.isTypeSupported('audio/wav')) throw new Error('audio/wav không được hỗ trợ');
      ws.send(JSON.stringify({ type: 'vi_start' }));
      const recorder = new MediaRecorder(this.stream, { mimeType: 'audio/wav' });
      this.recorder = recorder;
      recorder.addEventListener('dataavailable', async (ev) => {
        if (run !== this.run || this.recorder !== recorder || !ev || !ev.data) return;
        try {
          const pcm = wavChunkToPcm(await ev.data.arrayBuffer());
          if (pcm && this.ws && this.ws.readyState === 1) this.ws.send(pcm);
        } catch (error) {
          console.warn('[goiy] chunk error', error);
        }
      });
      recorder.start(CHUNK_MS);
    } catch (error) {
      this.stopMic();
      this.sendJson({ type: 'vi_cancel' });
      this.showError('Không ghi âm được: ' + ((error && error.message) || error));
      return;
    }
    this.setData({ status: 'Nói 1 câu tiếng Việt · ngừng nói là tự dịch' });
    this.sayTimer = setTimeout(() => {
      this.sayTimer = null;
      if (run === this.run && this.data.phase === 'recording') this.finishSay();
    }, SAY_MAX_MS);
  },

  // fromServer: the server already noticed you stopped talking and ended the clip.
  finishSay(fromServer) {
    if (this.data.phase !== 'recording') return;
    this.stopMic();
    if (!fromServer) this.sendJson({ type: 'vi_end' });
    this.setData({ phase: 'translating', status: 'Đang dịch…' });
    const run = this.run;
    if (this.translateTimer) clearTimeout(this.translateTimer);
    this.translateTimer = setTimeout(() => {
      this.translateTimer = null;
      if (run === this.run && this.data.phase === 'translating') {
        ++this.run;
        this.showError('Dịch quá lâu · chạm để nói lại');
      }
    }, TRANSLATE_MAX_MS);
  },

  cancelSay(status) {
    ++this.run;
    if (this.translateTimer) { clearTimeout(this.translateTimer); this.translateTimer = null; }
    this.stopMic();
    this.sendJson({ type: 'vi_cancel' });
    this.setData({ phase: 'ready', status, ...EMPTY_RESULT });
  },

  showError(message) {
    this.stopMic();
    this.setData({ phase: 'error', status: message });
  },

  stopMic() {
    if (this.sayTimer) { clearTimeout(this.sayTimer); this.sayTimer = null; }
    if (this.translateTimer && this.data.phase !== 'translating') { clearTimeout(this.translateTimer); this.translateTimer = null; }
    if (this.recorder) {
      try { if (this.recorder.state !== 'inactive') this.recorder.stop(); } catch (_) {}
      this.recorder = null;
    }
    if (this.stream) {
      try { this.stream.getTracks().forEach((t) => t.stop()); } catch (_) {}
      this.stream = null;
    }
  },

  speakCurrent() {
    const text = this.data.de;
    if (!text) return;
    const cached = this.audioCache.get(text);
    if (cached) {
      this.playGerman(cached);
      return;
    }
    if (this.pendingSpeak === text) return;
    if (!this.ws || this.ws.readyState !== 1) {
      this.setData({ status: 'Đang kết nối…' });
      this.connect().then(() => this.speakCurrent()).catch(() => this.setData({ status: 'Không kết nối được, hãy đọc theo chữ' }));
      return;
    }
    this.pendingSpeak = text;
    this.setData({ status: 'Đang tải giọng đọc…' });
    this.sendJson({ type: 'speak', text });
  },

  playGerman(ab) {
    if (!ab || ab.byteLength < 2) return;
    const seconds = (ab.byteLength >> 1) / TTS_RATE;
    this.muteUntil = Date.now() + Math.ceil(seconds * 1000) + ECHO_GUARD_MS;

    // Preferred: AudioPlayer streaming PCM (AIUI docs + official TTS sample).
    console.log('[goiy] v0.7 play', ab.byteLength, 'bytes, AudioPlayer:', typeof AudioPlayer);
    if (typeof AudioPlayer === 'function') {
      try {
        if (this.player) {
          const old = this.player;
          this.player = null;
          try { old.stop(); } catch (_) {}
          try { old.destroy(); } catch (_) {}
        }
        const player = new AudioPlayer({ sampleRate: TTS_RATE, format: 'pcm' });
        this.player = player;
        player.onEnded(() => {
          this.muteUntil = Date.now() + ECHO_GUARD_MS;
          if (this.player === player) {
            try { player.destroy(); } catch (_) {}
            this.player = null;
          }
        });
        player.onError((error) => {
          if (this.player !== player) return; // an older player being replaced
          console.warn('[goiy] AudioPlayer error', error);
          this.muteUntil = 0;
        });
        player.append(ab);
        player.play();
        player.finish();
        return;
      } catch (error) {
        const message = String((error && error.message) || error);
        if (message.indexOf('_current') >= 0) {
          // Audio is only allowed full screen (_blank): ask for a double tap.
          this.muteUntil = 0;
          this.setData({ inCard: true, status: 'Dạng thẻ nhỏ không phát được tiếng, hãy đọc theo chữ' });
          return;
        }
        console.warn('[goiy] AudioPlayer failed, trying AudioContext', error);
      }
    }
    this.playWithAudioContext(ab);
  },

  playWithAudioContext(ab) {
    const ctx = this.audioCtx;
    if (!ctx) {
      this.muteUntil = 0;
      this.setData({ status: 'Không phát được âm thanh, hãy đọc theo chữ' });
      return;
    }
    try {
      const samples = pcm16ToFloat32(ab);
      let buffer;
      try {
        buffer = ctx.createBuffer(1, samples.length, TTS_RATE);
        buffer.copyToChannel(samples, 0);
      } catch (_) {
        // Context may not accept 24 kHz buffers: resample linearly.
        const dstRate = ctx.sampleRate || 48000;
        const outLen = Math.round((samples.length * dstRate) / TTS_RATE);
        const out = new Float32Array(outLen);
        const ratio = TTS_RATE / dstRate;
        for (let i = 0; i < outLen; i += 1) {
          const pos = i * ratio;
          const idx = Math.floor(pos);
          const s0 = samples[idx] || 0;
          const s1 = samples[Math.min(idx + 1, samples.length - 1)] || 0;
          out[i] = s0 + (s1 - s0) * (pos - idx);
        }
        buffer = ctx.createBuffer(1, outLen, dstRate);
        buffer.copyToChannel(out, 0);
      }
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(ctx.destination);
      source.start(0);
      this.muteUntil = Date.now() + Math.ceil(buffer.duration * 1000) + ECHO_GUARD_MS;
    } catch (error) {
      console.warn('[goiy] playback error', error);
      this.muteUntil = 0;
      this.setData({ status: 'Không phát được âm thanh, hãy đọc theo chữ' });
    }
  },

  onServerMessage(event) {
    if (typeof event.data !== 'string') {
      const text = this.pendingSpeak;
      this.pendingSpeak = null;
      if (text) {
        this.audioCache.set(text, event.data);
        if (this.audioCache.size > AUDIO_CACHE_SIZE) this.audioCache.delete(this.audioCache.keys().next().value);
      }
      this.lastActivity = Date.now();
      if (this.data.phase === 'result') this.setData({ status: 'Đọc to theo câu này' });
      this.playGerman(event.data);
      return;
    }
    let msg;
    try { msg = JSON.parse(event.data); } catch (_) { return; }
    if (!msg || typeof msg.type !== 'string') return;
    this.lastActivity = Date.now();
    const phase = this.data.phase;

    if (msg.type === 'vi_auto_end') {
      this.finishSay(true);
    } else if (msg.type === 'vi_timeout') {
      if (phase !== 'recording') return;
      if (this.autoStarted) {
        this.stopMic();
        this.setData({ phase: 'ready', status: READY_STATUS });
      } else {
        this.showError('Không nghe thấy tiếng bạn · chạm để nói lại');
      }
    } else if (msg.type === 'vi_processing') {
      if (phase === 'recording') this.finishSay(true);
      else if (phase === 'translating') this.setData({ status: 'Đang dịch…' });
    } else if (msg.type === 'vi_text') {
      if (phase === 'translating') this.setData({ heardVi: String(msg.vi || '') });
    } else if (msg.type === 'say') {
      if (phase !== 'translating') return; // cancelled or a newer sentence started
      if (this.translateTimer) { clearTimeout(this.translateTimer); this.translateTimer = null; }
      const de = String(msg.de || '');
      const chunks = Array.isArray(msg.chunks) && msg.chunks.length ? msg.chunks.map(String) : [de];
      this.setData({
        phase: 'result',
        status: msg.engine === 'local' ? 'Đọc to theo câu này · offline' : 'Đọc to theo câu này',
        heardVi: String(msg.vi || ''),
        de,
        c0: chunks[0] || '',
        c1: chunks[1] || '',
        c2: chunks[2] || '',
        c3: chunks.slice(3).join(' '),
        back: String(msg.back || ''),
      });
    } else if (msg.type === 'say_audio_error') {
      this.pendingSpeak = null;
      this.setData({ status: 'Không tải được giọng đọc, hãy đọc theo chữ' });
    } else if (msg.type === 'say_error') {
      if (phase === 'recording' || phase === 'translating') this.showError(String(msg.message || 'Không dịch được') );
    } else if (msg.type === 'error') {
      console.warn('[goiy] server error', msg.message);
    }
  },
};
</script>

<page>
  <view class="page">
    <view class="status-row">
      <text class="badge {{phase === 'recording' ? 'badge-on' : ''}}">{{phase === 'recording' ? 'ĐANG NGHE' : (phase === 'translating' ? 'ĐANG DỊCH' : (phase === 'result' ? 'ĐỌC TO' : (phase === 'error' ? 'LỖI' : 'SẴN SÀNG')))}}</text>
      <text class="status">{{status}}</text>
    </view>
    <text class="card-hint" ink:if="{{inCard}}">Dạng thẻ nhỏ: không phát được tiếng, hãy đọc theo chữ</text>

    <view class="block" ink:if="{{phase === 'result'}}">
      <text class="de">{{c0}}</text>
      <text class="de" ink:if="{{c1}}">{{c1}}</text>
      <text class="de" ink:if="{{c2}}">{{c2}}</text>
      <text class="de" ink:if="{{c3}}">{{c3}}</text>
      <text class="back">Nghĩa: {{back || heardVi}}</text>
      <text class="hint">chạm: câu mới · vuốt tới: nghe · vuốt lùi: xoá</text>
    </view>
    <view class="block" ink:elif="{{phase === 'recording'}}">
      <text class="big">Nói 1 câu tiếng Việt…</text>
      <text class="hint">chạm: xong ngay · vuốt lùi: huỷ</text>
    </view>
    <view class="block" ink:elif="{{phase === 'translating'}}">
      <text class="back">Bạn nói: {{heardVi || '…'}}</text>
      <text class="hint">Đang dịch sang tiếng Đức… · vuốt lùi: huỷ</text>
    </view>
    <view class="block" ink:elif="{{phase === 'error'}}">
      <text class="big">Chạm để nói lại</text>
    </view>
    <view class="block" ink:else>
      <text class="big">Chạm → nói 1 câu tiếng Việt</text>
      <text class="hint">Ngừng nói là tự dịch. Câu tiếng Đức hiện ra để bạn đọc to.</text>
    </view>
  </view>
</page>

<style>
.page {
  width: 100%;
  min-height: 100%;
  display: flex;
  flex-direction: column;
  padding: 12px 16px;
  background: #000000;
  color: rgba(64, 255, 94, 0.72);
}
.status-row {
  display: flex;
  flex-direction: row;
  align-items: center;
  margin-bottom: 10px;
}
.badge {
  font-size: 11px;
  font-weight: 500;
  letter-spacing: 0.08em;
  padding: 1px 6px;
  margin-right: 8px;
  border: 1px solid rgba(64, 255, 94, 0.48);
  border-radius: 2px;
  color: rgba(64, 255, 94, 0.48);
}
.badge-on {
  border-color: #40ff5e;
  color: #40ff5e;
}
.status {
  font-size: 12px;
  color: rgba(64, 255, 94, 0.48);
}
.block {
  display: flex;
  flex-direction: column;
}
.de {
  font-size: 22px;
  font-weight: 500;
  line-height: 1.25;
  color: #40ff5e;
}
.big {
  font-size: 18px;
  font-weight: 500;
  line-height: 1.3;
  color: rgba(64, 255, 94, 0.72);
}
.back {
  font-size: 14px;
  line-height: 1.35;
  color: rgba(64, 255, 94, 0.48);
  margin-top: 8px;
}
.hint {
  font-size: 12px;
  line-height: 1.35;
  color: rgba(64, 255, 94, 0.32);
  margin-top: 8px;
}
.card-hint {
  font-size: 12px;
  color: #40ff5e;
  margin-bottom: 6px;
}
</style>
