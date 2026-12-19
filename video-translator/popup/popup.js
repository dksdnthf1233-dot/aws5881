import { DEFAULTS, getSettings } from '../defaults.js';

const $ = id => document.getElementById(id);
let tab = null;

init();

async function init() {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const s = await getSettings();

  for (const id of ['enabled', 'showOriginal', 'autoCaptions']) {
    $(id).checked = !!s[id];
    $(id).addEventListener('change', () => save({ [id]: $(id).checked }).then(refreshStatus));
  }
  $('fontScale').value = s.fontScale;
  $('fontScaleOut').textContent = Math.round(s.fontScale * 100) + '%';
  $('fontScale').addEventListener('input', () => {
    const v = +$('fontScale').value;
    $('fontScaleOut').textContent = Math.round(v * 100) + '%';
    save({ fontScale: v });
  });

  for (const r of document.querySelectorAll('input[name=engine]')) {
    r.checked = r.value === s.engine;
    r.addEventListener('change', () => { if (r.checked) save({ engine: r.value }); });
  }
  for (const id of ['apiKey', 'chatModel', 'sttModel', 'apiBase']) {
    $(id).value = s[id] || '';
    $(id).placeholder ||= DEFAULTS[id];
    $(id).addEventListener('change', () => save({ [id]: $(id).value.trim() || DEFAULTS[id] }));
  }

  $('speechBtn').addEventListener('click', toggleSpeech);
  await refreshSpeech();
  await refreshStatus();
  setInterval(refreshStatus, 1500);
}

function save(obj) {
  return chrome.storage.local.set(obj);
}

function setStatus(el, text, cls = '') {
  el.textContent = text;
  el.className = 'status' + (el.id === 'speechStatus' ? ' small' : '') + (cls ? ' ' + cls : '');
}

async function refreshStatus() {
  const el = $('subStatus');
  if (!$('enabled').checked) return setStatus(el, '꺼져 있어요. 켜면 외국어 자막을 한국어로 번역해요.');
  if (!tab || !/^(https?|file):/.test(tab.url || '')) {
    return setStatus(el, '영상이 있는 웹페이지(예: 유튜브)에서 열어 주세요.', 'warn');
  }
  let st;
  try {
    st = await chrome.tabs.sendMessage(tab.id, { type: 'get-status' });
  } catch {
    st = null;
  }
  if (!st) {
    return setStatus(el, '이 페이지에서 영상을 찾지 못했어요. 확장 프로그램을 설치하기 전에 열어 둔 탭이면 새로고침해 주세요.', 'warn');
  }
  if (st.nativeKorean) return setStatus(el, '한국어 자막이 켜져 있어 번역 없이 그대로 보여 줘요.', 'ok');
  if (st.source === 'youtube' || st.source === 'texttrack') {
    const kind = st.asr ? ' (자동 생성)' : '';
    const name = st.langName ? `${st.langName} 자막${kind}` : `자막${kind}`;
    if (st.error) return setStatus(el, `${name} · 번역 오류: ${st.error}`, 'err');
    if (st.ytCaptionsOff) return setStatus(el, `${name}을 찾았지만 자막(CC)이 꺼져 있어요. 영상의 CC 버튼을 켜 주세요.`, 'warn');
    const pct = st.total ? Math.round((st.done / st.total) * 100) : 0;
    const progress = st.done >= st.total ? '모두 번역됨' : `${st.done}/${st.total}문장 번역됨 (재생 위치부터 차례로 번역 중)`;
    return setStatus(el, `${name}을 한국어로 번역 중 · ${progress}`, pct >= 100 || st.done > 0 ? 'ok' : '');
  }
  if (st.source === 'dom') return setStatus(el, '화면에 나오는 자막을 읽어 번역하고 있어요.', 'ok');
  if (st.isYouTube) {
    return setStatus(el, '이 영상의 자막을 기다리는 중이에요. 영상의 CC(자막) 버튼을 켜 주세요. 자막이 없는 영상이면 아래 음성 번역을 쓰세요.', 'warn');
  }
  return setStatus(el, '이 영상에는 읽을 수 있는 자막이 없어요. 아래 음성 번역을 사용해 보세요.', 'warn');
}

async function refreshSpeech() {
  const r = await chrome.runtime.sendMessage({ type: 'speech-status' });
  const running = r?.tabId != null;
  const here = running && r.tabId === tab?.id;
  const btn = $('speechBtn');
  btn.disabled = false;
  btn.classList.toggle('stop', here);
  btn.textContent = here ? '음성 번역 중지' : '이 탭에서 음성 번역 시작';
  const s = await getSettings();
  if (here) setStatus($('speechStatus'), '듣는 중이에요. 말이 끝날 때마다 2~4초 뒤 노란 자막으로 번역돼요.', 'ok');
  else if (running) setStatus($('speechStatus'), '다른 탭에서 음성 번역 중이에요. 여기서 시작하면 그 탭은 멈춰요.');
  else if (!s.apiKey) setStatus($('speechStatus'), 'OpenAI API 키가 필요해요. 아래 번역 엔진 칸에 입력하세요.', 'warn');
  else setStatus($('speechStatus'), '');
}

async function toggleSpeech() {
  const btn = $('speechBtn');
  btn.disabled = true;
  const r = await chrome.runtime.sendMessage({ type: 'speech-status' });
  const here = r?.tabId != null && r.tabId === tab?.id;
  const res = await chrome.runtime.sendMessage(here ? { type: 'speech-stop' } : { type: 'speech-start', tabId: tab?.id });
  await refreshSpeech();
  if (!res?.ok) setStatus($('speechStatus'), res?.error || '실패했어요.', 'err');
}
