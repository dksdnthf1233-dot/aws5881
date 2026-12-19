// 실제 크로미움에 확장 프로그램을 올려 자막 번역·음성 번역 흐름을 확인합니다.
// 실행: node test/e2e.mjs [스크린샷 폴더]
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { start } from './mock-server.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');

const here = path.dirname(fileURLToPath(import.meta.url));
const extDir = path.resolve(here, '..');
const shots = path.resolve(process.argv[2] || path.join(os.tmpdir(), 'vt-shots'));
fs.mkdirSync(shots, { recursive: true });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vt-e2e-'));

execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=www.youtube.com',
  '-keyout', path.join(tmp, 'key.pem'), '-out', path.join(tmp, 'cert.pem')], { stdio: 'ignore' });
const PORT = 8787, HTTPS_PORT = 8443;
const server = start({ port: PORT, httpsPort: HTTPS_PORT,
  key: fs.readFileSync(path.join(tmp, 'key.pem')), cert: fs.readFileSync(path.join(tmp, 'cert.pem')) });

const ctx = await chromium.launchPersistentContext(path.join(tmp, 'profile'), {
  channel: 'chromium',
  headless: true,
  ignoreHTTPSErrors: true,
  viewport: { width: 1000, height: 600 },
  args: [
    `--disable-extensions-except=${extDir}`,
    `--load-extension=${extDir}`,
    '--autoplay-policy=no-user-gesture-required',
    '--host-resolver-rules=MAP www.youtube.com 127.0.0.1',
    '--ignore-certificate-errors',
    '--no-proxy-server',
  ],
});

let failed = 0;
const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`);
  if (!ok) failed++;
};

try {
  let [sw] = ctx.serviceWorkers();
  if (!sw) sw = await ctx.waitForEvent('serviceworker');
  const extId = sw.url().split('/')[2];
  await sw.evaluate(base => chrome.storage.local.set({ engine: 'openai', apiKey: 'test-key', apiBase: base }),
    `http://127.0.0.1:${PORT}/v1`);

  // 오버레이는 closed shadow root 안에 있으므로 확장의 화면 표시 결과를 스크린샷으로 확인하고,
  // 내부 텍스트는 테스트용으로 열린 shadow 를 쓰지 않고 접근성 트리 대신 innerText 를 읽을 수 없으므로
  // 페이지 스크린샷 + 서버 로그 + get-status 응답으로 검증합니다.
  async function status(page) {
    return sw.evaluate(async url => {
      const [tab] = await chrome.tabs.query({ url });
      return chrome.tabs.sendMessage(tab.id, { type: 'get-status' });
    }, page.url().replace(/#.*/, '').replace(/:\d+\//, ':*/'));
  }

  // 1) 일반 사이트: <video> 자막 트랙
  const page = await ctx.newPage();
  await page.goto(`http://127.0.0.1:${PORT}/`);
  await page.waitForTimeout(3500);
  let st = await sw.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ url: 'http://127.0.0.1/*' });
    return chrome.tabs.sendMessage(tab.id, { type: 'get-status' });
  });
  check('일반 영상: 자막 트랙을 찾음', st && st.source === 'texttrack', JSON.stringify(st));
  check('일반 영상: 문장 단위로 합쳐 번역 완료', st && st.total === 3 && st.done === 3, `${st?.done}/${st?.total}`);
  await page.evaluate(() => { const v = document.querySelector('video'); v.pause(); v.currentTime = 1.5; });
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(shots, '1-generic-subtitles.png') });
  const nativeMode = await page.evaluate(() => document.querySelector('video').textTracks[0].mode);
  check('일반 영상: 브라우저 기본 자막은 숨김', nativeMode === 'hidden', nativeMode);

  // 2) 유튜브(가짜 페이지): 자동 생성 자막을 가로채 번역
  const yt = await ctx.newPage();
  await yt.goto(`https://www.youtube.com:${HTTPS_PORT}/watch?v=abc123`);
  await yt.waitForTimeout(3000);
  st = await sw.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ url: 'https://www.youtube.com/*' });
    return chrome.tabs.sendMessage(tab.id, { type: 'get-status' });
  });
  check('유튜브: 자막 응답을 가로챔', st && st.source === 'youtube' && st.asr && st.lang === 'en', JSON.stringify(st));
  check('유튜브: 단어 단위 자막을 4문장으로 묶어 번역', st && st.total === 4 && st.done === 4, `${st?.done}/${st?.total}`);
  const hidden = await yt.evaluate(() => getComputedStyle(document.querySelector('.ytp-caption-window-container')).opacity);
  check('유튜브: 원래 자막은 감춤', hidden === '0', 'opacity ' + hidden);
  await yt.evaluate(() => { const v = document.querySelector('video'); v.pause(); v.currentTime = 3.5; });
  await yt.waitForTimeout(400);
  await yt.screenshot({ path: path.join(shots, '2-youtube-asr.png') });

  // 3) 음성 번역 파이프라인: 오디오 → 말 단위로 자르기 → (가짜) 음성 인식 → 번역 → 영상 위 표시
  await page.bringToFront();
  await page.evaluate(() => { const v = document.querySelector('video'); v.currentTime = 30; });
  const off = await ctx.newPage();
  await off.goto(`chrome-extension://${extId}/offscreen/offscreen.html`);
  await off.waitForFunction(() => typeof globalThis.__vtStartPipeline === 'function');
  await off.evaluate(async port => {
    const [tab] = await chrome.tabs.query({ url: 'http://127.0.0.1/*' });
    const a = new Audio(`http://127.0.0.1:${port}/media.wav`);
    a.crossOrigin = 'anonymous';
    a.muted = false;
    await a.play();
    const s = await chrome.storage.local.get(null);
    await globalThis.__vtStartPipeline(a.captureStream(), tab.id, { ...s, engine: 'openai' });
    chrome.tabs.sendMessage(tab.id, { type: 'speech-state', active: true });
  }, PORT);
  await page.waitForTimeout(9000);
  const stt = server.log.filter(l => l.includes('/audio/transcriptions')).length;
  check('음성 번역: 말 단위로 잘라 음성 인식 요청', stt >= 2 && stt <= 5, `${stt}회 (8~9초 동안, 2.5초마다 한 문장)`);
  await page.screenshot({ path: path.join(shots, '3-speech.png') });

  // 4) 키 없이 음성 번역 시작 → 안내
  await sw.evaluate(() => chrome.storage.local.set({ apiKey: '' }));
  const r = await off.evaluate(() => chrome.runtime.sendMessage({ type: 'speech-start', tabId: 1 }));
  check('음성 번역: API 키가 없으면 안내', r && !r.ok && /API 키/.test(r.error), r?.error);

  // 5) 팝업 화면
  const pop = await ctx.newPage();
  await pop.setViewportSize({ width: 360, height: 900 });
  await pop.goto(`chrome-extension://${extId}/popup/popup.html`);
  await pop.waitForTimeout(800);
  await pop.screenshot({ path: path.join(shots, '4-popup.png'), fullPage: true });

  console.log('서버 요청:', [...new Set(server.log)].join(', '));
} finally {
  await ctx.close();
  server.close();
}
console.log(failed ? `\n${failed}개 실패` : '\n모두 통과');
console.log('스크린샷:', shots);
process.exit(failed ? 1 : 0);
