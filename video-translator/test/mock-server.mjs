// 테스트용 가짜 서버: 영상 페이지, 가짜 유튜브 페이지/자막, OpenAI 호환 번역·음성 인식 API.
import http from 'node:http';
import https from 'node:https';

function wav(seconds = 60, rate = 16000) {
  // 1.6초 "말"(변조된 소리) + 0.9초 쉼 반복
  const n = seconds * rate;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    const on = (t % 2.5) < 1.6;
    const v = on ? 0.3 * Math.sin(2 * Math.PI * 220 * t) * (0.6 + 0.4 * Math.sin(2 * Math.PI * 4 * t)) : 0;
    buf.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
  }
  return buf;
}
const MEDIA = wav();

const VTT = `WEBVTT

00:00:00.500 --> 00:00:02.500
When I first came to Korea,

00:00:02.500 --> 00:00:04.500
I couldn't read a single word.

00:00:05.000 --> 00:00:07.500
Now I watch videos every day.

00:00:08.000 --> 00:00:11.000
Let's learn something new today!
`;

const GENERIC_PAGE = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Test video page</title>
<style>body{margin:0;background:#222;font-family:sans-serif;color:#eee} video{display:block;width:960px;height:540px;background:#000;margin:20px}</style></head>
<body><h3 style="margin:10px 20px">Generic HTML5 video with an English subtitle track</h3>
<video id="v" src="/media.wav" muted autoplay controls crossorigin="anonymous">
  <track kind="subtitles" srclang="en" label="English" src="/subs.vtt">
</video></body></html>`;

// 유튜브 json3 자동 생성 자막(단어 단위)
function asrJson3() {
  const sentences = [
    [0.3, "so today I'm going to show you how this works."],
    [3.2, "it's actually much easier than you think"],
    [6.5, "first you open the settings menu."],
    [9.0, "then you pick the language you want."],
  ];
  const events = [];
  for (const [start, s] of sentences) {
    const words = s.split(' ');
    events.push({ tStartMs: Math.round(start * 1000), dDurationMs: 2500, wWinId: 1,
      segs: words.map((w, i) => (i === 0 ? { utf8: w } : { utf8: ' ' + w, tOffsetMs: i * 220 })) });
    events.push({ tStartMs: Math.round(start * 1000) + 2400, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] });
  }
  return JSON.stringify({ wireMagic: 'pb3', events });
}

const YT_PAGE = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>How this works - YouTube</title>
<style>body{margin:0;background:#0f0f0f} #movie_player{position:relative;width:960px;height:540px;margin:20px;background:#000}
video{width:100%;height:100%} .ytp-caption-window-container{position:absolute;bottom:40px;width:100%;text-align:center;color:#fff;font-size:22px}
.ytp-subtitles-button{position:absolute;right:10px;bottom:6px}</style></head>
<body><div id="movie_player" class="html5-video-player ytp-autohide">
<video class="html5-main-video" src="/media.wav" muted autoplay crossorigin="anonymous"></video>
<div class="ytp-caption-window-container"><div class="caption-window"><span class="ytp-caption-segment">(native caption)</span></div></div>
<button class="ytp-subtitles-button" aria-pressed="true">CC</button>
</div>
<script>
setTimeout(() => {
  const x = new XMLHttpRequest();
  x.open('GET', '/api/timedtext?v=abc123&lang=en&kind=asr&fmt=json3&pot=xyz');
  x.send();
}, 400);
</script></body></html>`;

let sttCount = 0;
const log = [];

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks);
}

async function handler(req, res) {
  const url = new URL(req.url, 'http://x');
  const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' };
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
  log.push(req.method + ' ' + url.pathname);
  if (url.pathname === '/') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(GENERIC_PAGE); }
  if (url.pathname === '/watch') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(YT_PAGE); }
  if (url.pathname === '/media.wav') {
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    if (m) {
      const a = +m[1], b = m[2] ? +m[2] : MEDIA.length - 1;
      res.writeHead(206, { ...cors, 'Content-Type': 'audio/wav', 'Accept-Ranges': 'bytes',
        'Content-Range': `bytes ${a}-${b}/${MEDIA.length}`, 'Content-Length': b - a + 1 });
      return res.end(MEDIA.subarray(a, b + 1));
    }
    res.writeHead(200, { ...cors, 'Content-Type': 'audio/wav', 'Accept-Ranges': 'bytes', 'Content-Length': MEDIA.length });
    return res.end(MEDIA);
  }
  if (url.pathname === '/subs.vtt') { res.writeHead(200, { ...cors, 'Content-Type': 'text/vtt' }); return res.end(VTT); }
  if (url.pathname === '/api/timedtext') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(asrJson3()); }
  if (url.pathname === '/v1/chat/completions') {
    const body = JSON.parse(await readBody(req));
    const payload = JSON.parse(body.messages[1].content);
    const ko = payload.lines.map(l => '[번역] ' + l);
    res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ ko }) } }] }));
  }
  if (url.pathname === '/v1/audio/transcriptions') {
    const body = await readBody(req);
    const ok = body.includes(Buffer.from('RIFF')) && body.includes(Buffer.from('WAVE'));
    sttCount++;
    res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ text: ok ? `This is spoken sentence number ${sttCount}.` : '' }));
  }
  res.writeHead(404, cors); res.end('not found');
}

export function start({ port, httpsPort, key, cert }) {
  const a = http.createServer(handler).listen(port);
  const b = https.createServer({ key, cert }, handler).listen(httpsPort);
  return { close: () => { a.close(); b.close(); }, log };
}
