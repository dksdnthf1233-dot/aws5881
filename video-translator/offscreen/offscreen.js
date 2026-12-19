// 오프스크린 문서: 탭 오디오를 받아 → 말 단위로 자르고 → 음성 인식(STT) → 한국어 번역 → 탭으로 전달.
import { translateLines, openaiPost, isKorean } from '../translator.js';

let session = null;

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.target !== 'offscreen') return false;
  if (msg.type === 'start') {
    startFromStreamId(msg).then(
      () => sendResponse({ ok: true }),
      e => { stop(); sendResponse({ ok: false, error: e?.message || String(e) }); },
    );
    return true;
  }
  if (msg.type === 'stop') {
    stop();
    sendResponse({ ok: true });
  }
  return false;
});

async function startFromStreamId({ streamId, tabId, settings }) {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
    video: false,
  });
  await startPipeline(stream, tabId, settings, { playback: true });
}

/**
 * 오디오 스트림을 받아 번역 파이프라인을 시작합니다.
 * playback: 탭 소리를 캡처하면 탭이 음소거되므로 다시 스피커로 내보냅니다.
 */
export async function startPipeline(stream, tabId, settings, { playback = false } = {}) {
  stop();
  const ctx = new AudioContext();
  const src = ctx.createMediaStreamSource(stream);
  if (playback) src.connect(ctx.destination);
  await ctx.audioWorklet.addModule('capture-worklet.js');
  const node = new AudioWorkletNode(ctx, 'vt-capture', { processorOptions: { maxSec: 8 } });
  src.connect(node);

  const s = {
    ctx, stream, node, tabId, settings,
    seq: 0,
    chain: Promise.resolve(),
    history: [],          // 최근 원문 (번역 문맥, 음성 인식 힌트)
    stopped: false,
    errors: 0,
  };
  session = s;
  node.port.onmessage = e => onSegment(s, e.data);
  for (const track of stream.getAudioTracks()) {
    track.addEventListener('ended', () => {
      if (!s.stopped) chrome.runtime.sendMessage({ type: 'speech-ended', tabId }).catch(() => {});
    });
  }
}

function stop() {
  if (!session) return;
  const s = session;
  session = null;
  s.stopped = true;
  try { s.node.port.onmessage = null; s.node.disconnect(); } catch {}
  try { s.stream.getTracks().forEach(t => t.stop()); } catch {}
  try { s.ctx.close(); } catch {}
}

function onSegment(s, { pcm }) {
  if (s.stopped) return;
  const seq = ++s.seq;
  const wav = encodeWav(pcm, 16000);
  const prompt = s.history.slice(-2).join(' ').slice(-300);
  // 음성 인식은 바로 시작하고(동시에 여러 개 가능), 번역·표시는 순서대로 처리합니다.
  const sttP = transcribe(s.settings, wav, prompt).catch(e => ({ error: e }));
  s.chain = s.chain.then(async () => {
    if (s.stopped) return;
    const r = await sttP;
    if (r.error) return report(s, r.error);
    const text = cleanTranscript(r.text);
    if (!text) return;
    let korean = text;
    if (!isKorean(text)) {
      try {
        [korean] = await translateLines([text], {
          ...s.settings,
          context: s.history.slice(-3),
        });
      } catch (e) {
        return report(s, e);
      }
    }
    s.history.push(text);
    if (s.history.length > 10) s.history.shift();
    s.errors = 0;
    if (s.stopped) return;
    chrome.runtime.sendMessage({ type: 'speech-result', tabId: s.tabId, seq, original: text, korean }).catch(() => {});
  });
}

function report(s, e) {
  s.errors++;
  const fatal = e?.status === 401 || e?.status === 404 || s.errors >= 5;
  chrome.runtime.sendMessage({
    type: 'speech-error', tabId: s.tabId, fatal,
    message: e?.message || String(e),
  }).catch(() => {});
}

async function transcribe(settings, wav, prompt) {
  const form = new FormData();
  form.append('file', new Blob([wav], { type: 'audio/wav' }), 'speech.wav');
  form.append('model', settings.sttModel || 'gpt-4o-mini-transcribe');
  form.append('response_format', 'json');
  if (prompt) form.append('prompt', prompt);
  const json = await openaiPost(settings, '/audio/transcriptions', form);
  return { text: json?.text || '' };
}

// 무음·음악 구간에서 음성 인식 모델이 지어내는 흔한 문구를 걸러냅니다.
const HALLUCINATIONS = [
  /^(thanks?|thank you)( so much)? for watching[.!]*$/i,
  /^(please )?(like and )?subscribe[.!]*$/i,
  /^subtitles? (by|from) /i,
  /amara\.org/i,
  /^시청해 주셔서 감사합니다[.!]*$/,
  /^구독과 좋아요/,
  /^ご視聴ありがとうございました[。!]*$/,
  /^字幕/,
  /^(you|bye)[.!]*$/i,
  /^[.\s…·-]*$/,
];

function cleanTranscript(text) {
  const t = (text || '').replace(/\s+/g, ' ').trim();
  if (!t) return '';
  if (HALLUCINATIONS.some(re => re.test(t))) return '';
  return t;
}

function encodeWav(samples, rate) {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + samples.length * 2, true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, samples.length * 2, true);
  let o = 44;
  for (let i = 0; i < samples.length; i++, o += 2) {
    const x = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(o, x < 0 ? x * 0x8000 : x * 0x7fff, true);
  }
  return buf;
}

// 테스트용으로 파이프라인을 직접 시작할 수 있게 노출합니다.
globalThis.__vtStartPipeline = startPipeline;
