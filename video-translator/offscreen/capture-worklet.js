// AudioWorklet: 탭 소리를 16kHz 모노로 바꾸고, 말이 끊기는 지점(무음)에서 잘라 한 덩어리씩 보냅니다.
const TARGET_RATE = 16000;
const FRAME = 320;                 // 20ms @16kHz

class CaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = options.processorOptions || {};
    this.minSec = o.minSec ?? 1.2;        // 이보다 짧으면 무음이 와도 계속 모음
    this.maxSec = o.maxSec ?? 8;          // 이보다 길면 강제로 자름
    this.silenceEndMs = o.silenceEndMs ?? 550;
    this.ratio = sampleRate / TARGET_RATE;
    this.pos = 0;                          // 리샘플링 위치
    this.frame = new Float32Array(FRAME);
    this.frameLen = 0;
    this.noise = 0.003;                    // 배경 소음 추정치
    this.reset();
    this.preroll = [];                     // 말 시작 직전 300ms
    this.port.onmessage = e => { if (e.data === 'flush') this.emit(); };
  }

  reset() {
    this.chunks = [];
    this.samples = 0;
    this.voicedMs = 0;
    this.silentMs = 0;
    this.recording = false;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input.length) return true;
    const chs = input.length;
    const n = input[0].length;
    // 모노로 합친 뒤(앞 블록의 마지막 샘플을 0번에 둠) 선형 보간으로 16kHz 리샘플링
    const mono = new Float32Array(n + 1);
    mono[0] = this.last || 0;
    for (let k = 0; k < n; k++) {
      let s = 0;
      for (let c = 0; c < chs; c++) s += input[c][k];
      mono[k + 1] = s / chs;
    }
    this.last = mono[n];
    let i = this.pos;
    while (i < n) {
      const i0 = Math.floor(i);
      const f = i - i0;
      this.frame[this.frameLen++] = mono[i0] * (1 - f) + mono[i0 + 1] * f;
      if (this.frameLen === FRAME) { this.onFrame(this.frame.slice()); this.frameLen = 0; }
      i += this.ratio;
    }
    this.pos = i - n;
    return true;
  }

  onFrame(frame) {
    let sum = 0;
    for (let k = 0; k < frame.length; k++) sum += frame[k] * frame[k];
    const rms = Math.sqrt(sum / frame.length);
    // 소음 추정: 조용할 땐 빨리 따라 내려가고 시끄러울 땐 천천히 올라감
    this.noise = rms < this.noise ? this.noise * 0.9 + rms * 0.1 : this.noise * 0.999 + rms * 0.001;
    const voiced = rms > Math.max(0.006, this.noise * 2.2);

    if (!this.recording) {
      this.preroll.push(frame);
      if (this.preroll.length > 15) this.preroll.shift();
      if (voiced) {
        this.recording = true;
        for (const p of this.preroll) this.push(p);
        this.preroll = [];
        this.voicedMs = 20;
      }
      return;
    }

    this.push(frame);
    if (voiced) { this.voicedMs += 20; this.silentMs = 0; } else { this.silentMs += 20; }
    const sec = this.samples / TARGET_RATE;
    // 길어질수록 짧은 쉼에서도 자름
    const needSilence = sec > this.maxSec * 0.6 ? 200 : this.silenceEndMs;
    if ((sec >= this.minSec && this.silentMs >= needSilence) || sec >= this.maxSec) this.emit();
    else if (this.silentMs >= 1500 && this.voicedMs < 300) this.reset();
  }

  push(frame) {
    this.chunks.push(frame);
    this.samples += frame.length;
  }

  emit() {
    if (this.samples && this.voicedMs >= 250) {
      const out = new Float32Array(this.samples);
      let off = 0;
      for (const c of this.chunks) { out.set(c, off); off += c.length; }
      this.port.postMessage({ pcm: out, voicedMs: this.voicedMs }, [out.buffer]);
    }
    this.reset();
  }
}

registerProcessor('vt-capture', CaptureProcessor);
