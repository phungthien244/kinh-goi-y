<script def>
{
  "navigationBarTitleText": "Goi Y Tieng Duc"
}
</script>

<script setup>
import { SERVER_URL, APP_TOKEN } from '../../config.js';

const CONNECT_TIMEOUT_MS = 10000;
const CHUNK_MS = 100;
const VI_MAX_MS = 25000;
const TTS_RATE = 24000;
const ECHO_GUARD_MS = 300;
// No German heard and no button used for this long = pause (stop mic, stop sending audio).
const IDLE_PAUSE_MS = 60000;
const AUDIO_CACHE_SIZE = 8;
const WHEEL_DEBOUNCE_MS = 400;
// Listening to the other person: favor the speaker in front.
const LISTEN_MODES = ['far-field', 'omnidirectional'];
// "Tôi muốn nói": favor the wearer's own (quiet) voice.
const WEARER_MODES = ['wearer'];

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

export default {
  data: {
    listening: false,
    paused: false,
    speakingVi: false,
    status: 'Đang khởi động…',
    inCard: false,
    heard: '',
    translation: '',
    hasSay: false,
    sayDe: '',
    sayVi: '',
    hasSuggestions: false,
    sugIndex: 0,
    sugTotal: 0,
    sugDe: '',
    sugVi: '',
  },

  onLoad() {
    this.ws = null;
    this.stream = null;
    this.recorder = null;
    this.audioCtx = null;
    this.player = null;
    this.connectTimer = null;
    this.viTimer = null;
    this.muteUntil = 0;
    this.suggestions = [];
    this.run = 0;
    this.audioCache = new Map();
    this.pendingSpeak = null;
    this.lastActivity = Date.now();
    this.lastInputAt = 0;
    this.lastWheelAt = 0;
    this.idleTimer = setInterval(() => this.checkIdle(), 5000);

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
    // Listening starts as soon as the app is opened (no tap needed).
    if (!this.data.listening && !this.data.paused) this.startListening();
  },

  // _current = small card in the chat flow (no audio playback),
  // _blank = full screen after a double tap (audio allowed).
  onTargetChanged(target) {
    console.log('[goiy] target', target);
    this.setData({ inCard: target === '_current' });
  },

  onHide() {
    this.stopListening('Đã tạm dừng');
    this.setData({ paused: false });
  },

  onUnload() {
    this.stopListening('');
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
    console.log('[goiy] v0.7 key', key);
    let action = null;
    if (key === 'Enter' || key === 'Space') action = 'tap';
    // Swipe forward = ArrowUp, swipe backward = ArrowDown (observed in the simulators).
    else if (key === 'ArrowUp' || key === 'ArrowRight') action = 'up';
    else if (key === 'ArrowDown' || key === 'ArrowLeft') action = 'down';
    if (!action) return; // Backspace: keep host default (go back / close agent).
    if (e && typeof e.preventDefault === 'function') e.preventDefault();
    this.handleInput(action);
  },

  // tap  = hear the German line on screen (or: finish speaking / resume when paused)
  // up   = next suggestion
  // down = "Tôi muốn nói" (or: cancel while speaking)
  handleInput(action) {
    const now = Date.now();
    // A ring click may arrive both as a key and as a tap event.
    if (action === 'tap' && now - this.lastInputAt < 250) return;
    if (action === 'tap') this.lastInputAt = now;
    this.lastActivity = now;

    if (action === 'tap') {
      if (this.data.speakingVi) this.endVietnamese();
      else if (this.data.listening) this.speakCurrent();
      else this.startListening();
    } else if (action === 'up') {
      if (!this.data.speakingVi) this.showSuggestion(this.data.sugIndex + 1);
    } else if (action === 'down') {
      if (this.data.speakingVi) this.cancelVietnamese();
      else if (this.data.listening && this.ws && this.ws.readyState === 1) this.startVietnamese();
      else this.startListening(() => this.startVietnamese());
    }
  },

  checkIdle() {
    if (!this.data.listening || this.data.speakingVi || this.pendingSpeak) return;
    if (Date.now() < this.muteUntil) return;
    if (Date.now() - this.lastActivity < IDLE_PAUSE_MS) return;
    console.log('[goiy] idle pause');
    this.stopListening('Tạm nghỉ để tiết kiệm · chạm để nghe lại');
    this.setData({ paused: true });
  },

  currentGerman() {
    if (this.data.hasSay) return this.data.sayDe && this.data.sayDe !== '…' ? this.data.sayDe : '';
    if (this.data.hasSuggestions) return this.data.sugDe || '';
    return '';
  },

  speakCurrent() {
    const text = this.currentGerman();
    if (!text) {
      this.setData({ status: 'Chưa có câu tiếng Đức để đọc' });
      return;
    }
    const cached = this.audioCache.get(text);
    if (cached) {
      this.playGerman(cached);
      return;
    }
    if (this.pendingSpeak === text) return;
    this.pendingSpeak = text;
    this.setData({ status: 'Đang tải giọng đọc…' });
    this.sendJson({ type: 'speak', text });
  },

  showSuggestion(index) {
    const total = this.suggestions.length;
    if (!total) return;
    const i = ((index % total) + total) % total;
    const s = this.suggestions[i] || {};
    this.setData({ hasSay: false, sugIndex: i, sugTotal: total, sugDe: s.de || '', sugVi: s.vi || '' });
  },

  sendJson(msg) {
    if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(msg));
  },

  async startListening(onReady) {
    const run = ++this.run;
    this.lastActivity = Date.now();
    this.pendingSpeak = null;
    this.setData({ listening: true, paused: false, speakingVi: false, status: 'Đang mở micro…' });

    // Fallback player, created inside the tap handler so later playback is allowed.
    if (!this.audioCtx && typeof AudioPlayer !== 'function') {
      try { this.audioCtx = new AudioContext(); } catch (_) { this.audioCtx = null; }
    }
    if (this.audioCtx && this.audioCtx.state === 'suspended') {
      Promise.resolve(this.audioCtx.resume()).catch(() => {});
    }

    try {
      this.stream = await openMic(LISTEN_MODES);
    } catch (error) {
      if (run !== this.run) return;
      this.fail(run, 'Không mở được micro: ' + ((error && (error.message || error.name)) || error));
      return;
    }
    if (run !== this.run) { this.releaseMic(); return; }

    this.setData({ status: 'Đang kết nối server…' });
    let ws;
    try {
      const sep = SERVER_URL.indexOf('?') >= 0 ? '&' : '?';
      ws = new WebSocket(SERVER_URL + sep + 'token=' + encodeURIComponent(APP_TOKEN));
      ws.binaryType = 'arraybuffer';
    } catch (error) {
      this.fail(run, 'Lỗi kết nối: ' + ((error && error.message) || error));
      return;
    }
    this.ws = ws;
    this.connectTimer = setTimeout(() => {
      this.connectTimer = null;
      if (run === this.run && ws.readyState !== 1) this.fail(run, 'Hết thời gian kết nối server');
    }, CONNECT_TIMEOUT_MS);

    ws.addEventListener('open', () => {
      if (run !== this.run) return;
      if (this.connectTimer) { clearTimeout(this.connectTimer); this.connectTimer = null; }
      this.startRecorder(run, 'Đang nghe…');
      if (typeof onReady === 'function') onReady();
    });
    ws.addEventListener('message', (event) => this.onServerMessage(run, event));
    ws.addEventListener('error', () => {
      if (run === this.run) this.fail(run, 'Mất kết nối server');
    });
    ws.addEventListener('close', () => {
      if (run === this.run && this.data.listening) this.fail(run, 'Server đã đóng kết nối');
    });
  },

  startRecorder(run, status) {
    try {
      if (!MediaRecorder.isTypeSupported('audio/wav')) throw new Error('audio/wav không được hỗ trợ');
      const recorder = new MediaRecorder(this.stream, { mimeType: 'audio/wav' });
      this.recorder = recorder;
      recorder.addEventListener('dataavailable', async (ev) => {
        if (run !== this.run || this.recorder !== recorder || !ev || !ev.data) return;
        try {
          let pcm = wavChunkToPcm(await ev.data.arrayBuffer());
          if (!pcm || !this.ws || this.ws.readyState !== 1) return;
          // While the glasses play German speech, send silence so it is not
          // transcribed as the other person talking.
          if (Date.now() < this.muteUntil) pcm = new ArrayBuffer(pcm.byteLength);
          this.ws.send(pcm);
        } catch (error) {
          console.warn('[goiy] chunk error', error);
        }
      });
      recorder.start(CHUNK_MS);
      if (status) this.setData({ status });
    } catch (error) {
      this.fail(run, 'Không ghi âm được: ' + ((error && error.message) || error));
    }
  },

  // Changing microphoneMode requires a new stream (AIUI media docs).
  async switchMic(modes, status) {
    const run = this.run;
    this.releaseMic();
    try {
      this.stream = await openMic(modes);
    } catch (error) {
      if (run === this.run) this.fail(run, 'Không đổi được micro: ' + ((error && (error.message || error.name)) || error));
      return false;
    }
    if (run !== this.run) { this.releaseMic(); return false; }
    this.startRecorder(run, status);
    return true;
  },

  async startVietnamese() {
    this.sendJson({ type: 'vi_start' });
    this.setData({ speakingVi: true, hasSay: false, status: 'Nói tiếng Việt… ngừng nói là tự dịch' });
    const ok = await this.switchMic(WEARER_MODES, 'Nói tiếng Việt… ngừng nói là tự dịch');
    if (!ok) return;
    if (this.viTimer) clearTimeout(this.viTimer);
    this.viTimer = setTimeout(() => {
      this.viTimer = null;
      if (this.data.speakingVi) this.endVietnamese();
    }, VI_MAX_MS);
  },

  // fromServer: the server already detected you stopped talking and ended the clip.
  async endVietnamese(fromServer) {
    if (!this.data.speakingVi) return;
    if (this.viTimer) { clearTimeout(this.viTimer); this.viTimer = null; }
    if (!fromServer) this.sendJson({ type: 'vi_end' });
    this.setData({ speakingVi: false, status: 'Đang dịch câu của bạn…' });
    // No status here: the translation may already have arrived while the mic switches.
    await this.switchMic(LISTEN_MODES, null);
  },

  async cancelVietnamese() {
    if (this.viTimer) { clearTimeout(this.viTimer); this.viTimer = null; }
    this.sendJson({ type: 'vi_cancel' });
    this.setData({ speakingVi: false });
    await this.switchMic(LISTEN_MODES, 'Đã hủy. Đang nghe…');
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

  onServerMessage(run, event) {
    if (run !== this.run) return;
    if (typeof event.data !== 'string') {
      const text = this.pendingSpeak;
      this.pendingSpeak = null;
      if (text) {
        this.audioCache.set(text, event.data);
        if (this.audioCache.size > AUDIO_CACHE_SIZE) this.audioCache.delete(this.audioCache.keys().next().value);
      }
      this.lastActivity = Date.now();
      this.setData({ status: 'Đang nghe…' });
      this.playGerman(event.data);
      return;
    }
    let msg;
    try { msg = JSON.parse(event.data); } catch (_) { return; }
    if (!msg || typeof msg.type !== 'string') return;
    if (msg.type !== 'ignored') this.lastActivity = Date.now();

    if (msg.type === 'ignored') {
      // Probably not German (e.g. Vietnamese nearby): nothing to show.
    } else if (msg.type === 'interim') {
      this.setData({ heard: String(msg.text || '') });
    } else if (msg.type === 'thinking') {
      this.setData({ heard: String(msg.de || ''), status: 'Đang dịch…' });
    } else if (msg.type === 'turn') {
      this.suggestions = Array.isArray(msg.suggestions)
        ? msg.suggestions.filter((s) => s && typeof s.de === 'string').slice(0, 3)
        : [];
      this.setData({
        heard: String(msg.de || ''),
        translation: String(msg.vi || ''),
        hasSuggestions: this.suggestions.length > 0,
        status: 'Đang nghe…',
      });
      this.showSuggestion(0);
    } else if (msg.type === 'self') {
      // The wearer read a suggestion or their own line aloud; keep the current card.
      this.setData({ status: 'Đang nghe…' });
    } else if (msg.type === 'vi_auto_end') {
      this.endVietnamese(true);
    } else if (msg.type === 'vi_timeout') {
      this.endVietnamese(true);
      this.setData({ status: 'Không nghe thấy tiếng bạn, vuốt lùi để nói lại' });
    } else if (msg.type === 'vi_processing') {
      this.setData({ status: 'Đang dịch câu của bạn…' });
    } else if (msg.type === 'vi_text') {
      this.setData({ hasSay: true, sayVi: String(msg.vi || ''), sayDe: '…' });
    } else if (msg.type === 'say') {
      this.setData({
        hasSay: true,
        sayVi: String(msg.vi || ''),
        sayDe: String(msg.de || ''),
        status: 'Chạm để nghe phát âm · đang nghe…',
      });
    } else if (msg.type === 'say_audio_error') {
      this.pendingSpeak = null;
      this.setData({ status: 'Lỗi: ' + String(msg.message || '') });
    } else if (msg.type === 'say_error' || msg.type === 'error') {
      this.setData({ status: 'Lỗi: ' + String(msg.message || '') });
    }
  },

  fail(run, message) {
    if (run !== this.run) return;
    console.warn('[goiy]', message);
    this.stopListening(message + '. Chạm để thử lại');
    this.setData({ paused: false });
  },

  releaseMic() {
    if (this.recorder) {
      try { if (this.recorder.state !== 'inactive') this.recorder.stop(); } catch (_) {}
      this.recorder = null;
    }
    if (this.stream) {
      try { this.stream.getTracks().forEach((t) => t.stop()); } catch (_) {}
      this.stream = null;
    }
  },

  stopListening(status) {
    ++this.run;
    if (this.connectTimer) { clearTimeout(this.connectTimer); this.connectTimer = null; }
    if (this.viTimer) { clearTimeout(this.viTimer); this.viTimer = null; }
    this.releaseMic();
    if (this.ws) {
      try { this.ws.close(); } catch (_) {}
      this.ws = null;
    }
    this.pendingSpeak = null;
    if (status) this.setData({ listening: false, speakingVi: false, status });
  },
};
</script>

<page>
  <view class="page">
    <view class="status-row">
      <text class="badge {{listening ? 'badge-on' : ''}}">{{speakingVi ? 'BẠN NÓI' : (listening ? 'NGHE' : (paused ? 'NGHỈ' : 'DỪNG'))}}</text>
      <text class="status">{{status}}</text>
    </view>
    <text class="card-hint" ink:if="{{inCard}}">Dạng thẻ nhỏ: không phát được tiếng, hãy đọc theo chữ</text>

    <view class="block">
      <text class="label">Họ nói</text>
      <text class="heard">{{heard || '—'}}</text>
      <text class="translation">{{translation}}</text>
    </view>

    <view class="divider"></view>

    <view class="block" ink:if="{{hasSay}}">
      <text class="label">Bạn nói · chạm để nghe phát âm</text>
      <text class="sug-de">{{sayDe}}</text>
      <text class="sug-vi">{{sayVi}}</text>
    </view>
    <view class="block" ink:elif="{{hasSuggestions}}">
      <text class="label">Gợi ý {{sugIndex + 1}}/{{sugTotal}} · chạm nghe · vuốt tới đổi · vuốt lùi tự nói</text>
      <text class="sug-de">{{sugDe}}</text>
      <text class="sug-vi">{{sugVi}}</text>
    </view>
    <view class="block" ink:else>
      <text class="label">Gợi ý trả lời</text>
      <text class="hint">Sẽ hiện sau khi người kia nói xong · vuốt lùi để tự nói tiếng Việt</text>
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
  margin-bottom: 8px;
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
.label {
  font-size: 11px;
  letter-spacing: 0.05em;
  color: rgba(64, 255, 94, 0.48);
  margin-bottom: 2px;
}
.heard {
  font-size: 13px;
  line-height: 1.35;
  color: rgba(64, 255, 94, 0.48);
}
.translation {
  font-size: 16px;
  font-weight: 500;
  line-height: 1.3;
  color: rgba(64, 255, 94, 0.72);
  margin-top: 2px;
}
.divider {
  height: 1px;
  margin: 10px 0;
  background: rgba(64, 255, 94, 0.24);
}
.sug-de {
  font-size: 20px;
  font-weight: 500;
  line-height: 1.2;
  color: #40ff5e;
}
.sug-vi {
  font-size: 13px;
  line-height: 1.35;
  color: rgba(64, 255, 94, 0.48);
  margin-top: 4px;
}
.card-hint {
  font-size: 12px;
  color: #40ff5e;
  margin-bottom: 6px;
}
.hint {
  font-size: 13px;
  color: rgba(64, 255, 94, 0.24);
}
</style>
