// 서비스 워커: 자막 번역 요청 처리, 음성 번역(탭 오디오 캡처) 시작·중지, 결과 전달.
import { getSettings } from './defaults.js';
import { translateLines } from './translator.js';

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target === 'offscreen') return false;
  switch (msg.type) {
    case 'translate':
      respond(handleTranslate(msg), sendResponse);
      return true;
    case 'speech-start':
      respond(startSpeech(msg.tabId), sendResponse);
      return true;
    case 'speech-stop':
      respond(stopSpeech(), sendResponse);
      return true;
    case 'speech-status':
      respond(speechTabId().then(id => ({ tabId: id })), sendResponse);
      return true;
    // offscreen 문서에서 온 음성 번역 결과/오류를 해당 탭으로 전달
    case 'speech-result':
    case 'speech-error':
      chrome.tabs.sendMessage(msg.tabId, msg).catch(() => {});
      if (msg.type === 'speech-error' && msg.fatal) stopSpeech();
      return false;
    case 'speech-ended':
      stopSpeech();
      return false;
  }
  return false;
});

function respond(promise, sendResponse) {
  promise.then(
    r => sendResponse({ ok: true, ...(r || {}) }),
    e => sendResponse({ ok: false, error: e?.message || String(e) }),
  );
}

async function handleTranslate({ lines, context, title }) {
  const s = await getSettings();
  const ko = await translateLines(lines, { ...s, context, title });
  return { ko };
}

// ---------------------------------------------------------------- 음성 번역

const OFFSCREEN_URL = 'offscreen/offscreen.html';

async function speechTabId() {
  const { speechTabId } = await chrome.storage.session.get('speechTabId');
  return speechTabId ?? null;
}

async function startSpeech(tabId) {
  if (tabId == null) throw new Error('번역할 탭을 찾지 못했습니다.');
  const s = await getSettings();
  if (!s.apiKey) {
    throw new Error('음성 번역에는 OpenAI API 키가 필요합니다. 아래 설정에서 API 키를 입력하세요.');
  }
  if ((await speechTabId()) != null) await stopSpeech();

  let streamId;
  try {
    streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
  } catch (e) {
    throw new Error('이 탭의 소리를 가져오지 못했습니다. 영상 탭에서 확장 프로그램 아이콘을 눌러 다시 시작하세요. (' + (e?.message || e) + ')');
  }
  await ensureOffscreen();
  const r = await sendToOffscreen({ target: 'offscreen', type: 'start', streamId, tabId, settings: s });
  if (!r?.ok) throw new Error(r?.error || '음성 번역을 시작하지 못했습니다.');

  await chrome.storage.session.set({ speechTabId: tabId });
  await chrome.action.setBadgeBackgroundColor({ color: '#e5484d', tabId });
  await chrome.action.setBadgeText({ text: 'ON', tabId });
  chrome.tabs.sendMessage(tabId, { type: 'speech-state', active: true }).catch(() => {});
  return { tabId };
}

async function stopSpeech() {
  const tabId = await speechTabId();
  await chrome.storage.session.remove('speechTabId');
  if (await hasOffscreen()) {
    try { await chrome.runtime.sendMessage({ target: 'offscreen', type: 'stop' }); } catch {}
    try { await chrome.offscreen.closeDocument(); } catch {}
  }
  if (tabId != null) {
    chrome.action.setBadgeText({ text: '', tabId }).catch(() => {});
    chrome.tabs.sendMessage(tabId, { type: 'speech-state', active: false }).catch(() => {});
  }
  return {};
}

// 오프스크린 문서가 막 만들어져 아직 메시지를 받을 준비가 안 됐을 수 있어 몇 번 다시 시도합니다.
async function sendToOffscreen(msg) {
  for (let i = 0; ; i++) {
    try {
      return await chrome.runtime.sendMessage(msg);
    } catch (e) {
      if (i >= 10 || !/Receiving end/i.test(e?.message || '')) throw e;
      await new Promise(r => setTimeout(r, 100));
    }
  }
}

async function hasOffscreen() {
  const ctx = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  return ctx.length > 0;
}

async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  await chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ['USER_MEDIA'],
    justification: '영상 탭의 소리를 받아 음성을 인식하고 한국어로 번역합니다.',
  });
}

chrome.tabs.onRemoved.addListener(async tabId => {
  if ((await speechTabId()) === tabId) stopSpeech();
});
