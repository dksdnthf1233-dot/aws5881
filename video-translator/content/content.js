// 페이지에 주입되는 스크립트.
//  - 유튜브: yt-hook.js 가 넘겨준 자막을 문장 단위로 묶어 한국어로 번역하고 영상 위에 표시
//  - 그 밖의 사이트: <video> 의 자막 트랙(textTracks)을 읽어 같은 방식으로 번역·표시
//  - 음성 번역: background 가 보내 주는 결과를 영상 위에 표시
(() => {
  if (window.__vtContent) return;
  window.__vtContent = true;

  const C = globalThis.VTCaptions;
  const IS_YT = /(^|\.)youtube(-nocookie)?\.com$/.test(location.hostname);
  const IS_TOP = window === window.top;
  const DEFAULTS = { enabled: true, autoCaptions: true, showOriginal: true, fontScale: 1, engine: 'google' };
  const CHUNK = 20;            // 한 번에 번역할 자막 줄 수
  const LOOKAHEAD = 240;       // 현재 위치에서 몇 초 앞까지 미리 번역할지
  const PARALLEL = 2;

  let settings = { ...DEFAULTS };
  let video = null;
  let track = null;            // 지금 번역 중인 자막 { key, source, lang, kind, cues, chunks, inflight, error }
  let nativeKorean = false;    // 유튜브에서 한국어 자막을 보고 있음(번역 불필요)
  let lastVideoId = '';
  const koCache = new Map();   // 원문 -> 번역문
  const speech = { active: false, lines: [] };
  const dom = { text: '', ko: '', timer: 0, lastRead: 0 };   // 유튜브 화면 자막 읽기(예비 경로)

  const send = msg => {
    try { return chrome.runtime.sendMessage(msg); } catch (e) { return Promise.reject(e); }
  };
  const langName = code => {
    if (!code) return '';
    try { return new Intl.DisplayNames(['ko'], { type: 'language' }).of(code) || code; } catch { return code; }
  };
  const isKorean = text => {
    const letters = text.replace(/[\s\d\p{P}\p{S}]/gu, '');
    if (!letters) return false;
    return (letters.match(/[\uAC00-\uD7A3\u3131-\u318E]/g) || []).length / letters.length > 0.5;
  };

  // ------------------------------------------------------------------ 설정

  chrome.storage.local.get(DEFAULTS).then(s => {
    settings = { ...DEFAULTS, ...s };
    postConfig();
    kick();
  }).catch(() => {});

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    for (const k of Object.keys(changes)) if (k in DEFAULTS) settings[k] = changes[k].newValue ?? DEFAULTS[k];
    if (changes.engine || changes.chatModel || changes.apiKey || changes.apiBase) retranslate();
    if (changes.enabled && !settings.enabled) restoreTextTrack();
    postConfig();
    updateNativeHiding();
    pump();
    kick();
  });

  function postConfig() {
    if (IS_YT) window.postMessage({ __vt: 'config', autoCaptions: settings.enabled && settings.autoCaptions }, '*');
  }

  // ------------------------------------------------------------------ 유튜브 자막 받기

  window.addEventListener('message', e => {
    if (e.source !== window || !e.data || e.data.__vt !== 'timedtext') return;
    try { onTimedText(e.data.url, e.data.body); } catch (err) { console.warn('[영상 번역] 자막 처리 오류', err); }
  });
  if (IS_YT) window.postMessage({ __vt: 'hello' }, '*');

  function currentVideoId() {
    const u = new URL(location.href);
    return u.searchParams.get('v')
      || (u.pathname.match(/\/(?:shorts|embed|live)\/([\w-]{6,})/) || [])[1]
      || '';
  }

  function onTimedText(url, body) {
    let u;
    try { u = new URL(url); } catch { return; }
    const p = u.searchParams;
    const vid = p.get('v') || '';
    const lang = p.get('tlang') || p.get('lang') || '';
    const kind = p.get('kind') || '';
    if (vid && currentVideoId() && vid !== currentVideoId()) return;   // 다른 영상의 자막
    if (/^ko/i.test(lang)) {                                          // 한국어 자막은 그대로 둠
      nativeKorean = true;
      setTrack(null);
      return;
    }
    const key = `yt|${vid}|${lang}|${kind}`;
    if (track && track.key === key && track.cues.length) return;
    const cues = parseTimedText(body, kind === 'asr');
    if (!cues.length) return;
    nativeKorean = false;
    setTrack({ key, source: 'youtube', lang, kind, cues, videoId: vid });
  }

  function parseTimedText(body, asr) {
    const text = String(body || '').trim();
    if (!text) return [];
    if (text.startsWith('{')) return C.parseJson3(JSON.parse(text), { asr });
    if (!text.startsWith('<')) return [];
    const doc = new DOMParser().parseFromString(text, 'text/xml');
    // srv3: <p t="ms" d="ms"><s t="ms">word</s>...</p>
    const ps = Array.from(doc.getElementsByTagName('p'));
    if (ps.length) {
      const words = [];
      const cues = [];
      let wordTimed = false;
      for (const el of ps) {
        const t = +el.getAttribute('t') / 1000;
        const d = +(el.getAttribute('d') || 2000) / 1000;
        const ss = Array.from(el.getElementsByTagName('s'));
        if (ss.length && ss.some(s => s.hasAttribute('t'))) {
          wordTimed = true;
          for (const s of ss) words.push({ t: t + (+(s.getAttribute('t') || 0)) / 1000, text: s.textContent });
        } else {
          cues.push({ start: t, end: t + d, text: el.textContent });
        }
      }
      return wordTimed || asr ? C.groupWords(words.length ? words : cues.map(c => ({ t: c.start, text: c.text + ' ' })))
                              : C.mergeCues(cues);
    }
    // srv1: <text start="s" dur="s">...</text>
    const ts = Array.from(doc.getElementsByTagName('text'));
    return C.mergeCues(ts.map(el => {
      const start = +el.getAttribute('start');
      return { start, end: start + +(el.getAttribute('dur') || 2), text: el.textContent };
    }));
  }

  // ------------------------------------------------------------------ 일반 사이트: <video> 자막 트랙

  function scanTextTracks() {
    if (!video || !settings.enabled) return;
    if (track && track.source === 'youtube') return;
    const list = Array.from(video.textTracks || []).filter(t => t.kind === 'subtitles' || t.kind === 'captions');
    if (!list.length) {
      if (track && track.source === 'texttrack') setTrack(null);
      return;
    }
    const owned = track && track.source === 'texttrack' && list.includes(track.textTrack) ? track.textTrack : null;
    // 사용자가(또는 사이트 플레이어가) 다른 자막을 켜면 그쪽을 따라감
    let tt = list.find(t => t.mode === 'showing' && t !== owned) || owned;
    if (!tt && settings.autoCaptions) tt = list.find(t => !/^ko/i.test(t.language || ''));
    if (!tt) return;
    if (/^ko/i.test(tt.language || '')) {
      if (track && track.source === 'texttrack') setTrack(null);
      return;
    }
    if (tt !== owned) {
      if (track) track.restoreMode = null;     // 사용자가 고른 새 자막을 따르므로 이전 자막은 되돌리지 않음
      const restoreMode = tt.mode;
      tt.mode = 'hidden';      // 자막 내용은 불러오되 브라우저 기본 자막은 숨김
      setTrack({ key: `tt|${tt.language}|${tt.label}`, source: 'texttrack', lang: tt.language, kind: tt.kind,
        cues: [], textTrack: tt, restoreMode, sig: '' });
    } else if (tt.mode === 'showing') {
      tt.mode = 'hidden';
    }
    // 자막 cue 는 늦게 또는 조금씩(HLS) 들어오므로 바뀔 때마다 다시 읽음
    const cues = tt.cues ? Array.from(tt.cues) : [];
    const sig = cues.length + ':' + (cues.length ? cues[cues.length - 1].startTime : 0);
    if (sig !== track.sig) {
      track.sig = sig;
      const parsed = C.mergeCues(cues.map(c => ({ start: c.startTime, end: c.endTime, text: c.text || '' })));
      setTrack({ ...track, cues: parsed }, { keepKey: true });
    }
  }

  function restoreTextTrack() {
    if (track && track.textTrack && track.restoreMode) {
      try { track.textTrack.mode = track.restoreMode; } catch {}
    }
  }

  // ------------------------------------------------------------------ 번역 스케줄링

  function setTrack(t, { keepKey = false } = {}) {
    if (!keepKey) restoreTextTrack();
    track = t;
    if (t) {
      t.inflight = 0;
      t.error = null;
      for (const c of t.cues) {
        const k = koCache.get(c.text);
        if (k !== undefined) c.ko = k;
      }
      t.chunks = [];
      for (let i = 0; i < t.cues.length; i += CHUNK) {
        const to = Math.min(i + CHUNK, t.cues.length);
        const done = t.cues.slice(i, to).every(c => c.ko !== undefined);
        t.chunks.push({ from: i, to, state: done ? 'done' : 'todo', tries: 0, retryAt: 0 });
      }
    }
    updateNativeHiding();
    pump();
    kick();
  }

  function retranslate() {
    koCache.clear();
    if (track) setTrack({ ...track, cues: track.cues.map(({ start, end, text }) => ({ start, end, text })) }, { keepKey: true });
    dom.ko = '';
    dom.text = '';
  }

  function pump() {
    const tr = track;
    if (!tr || !settings.enabled || !tr.chunks) return;
    const t = video ? video.currentTime : 0;
    while (tr.inflight < PARALLEL) {
      const c = nextChunk(tr, t);
      if (!c) break;
      runChunk(tr, c);
    }
  }

  function nextChunk(tr, t) {
    const now = Date.now();
    for (const c of tr.chunks) {
      if (c.state !== 'todo' || c.retryAt > now) continue;
      const first = tr.cues[c.from];
      const last = tr.cues[c.to - 1];
      if (last.end >= t - 5 && first.start <= t + LOOKAHEAD) return c;
    }
    return null;
  }

  function runChunk(tr, c) {
    c.state = 'busy';
    tr.inflight++;
    const lines = tr.cues.slice(c.from, c.to).map(x => x.text);
    const context = tr.cues.slice(Math.max(0, c.from - 3), c.from).map(x => x.text);
    send({ type: 'translate', lines, context, title: pageTitle() })
      .then(res => {
        if (!res || !res.ok) throw new Error((res && res.error) || '번역하지 못했습니다.');
        res.ko.forEach((k, j) => {
          const cue = tr.cues[c.from + j];
          if (!cue) return;
          cue.ko = k;
          koCache.set(cue.text, k);
        });
        c.state = 'done';
        tr.error = null;
      })
      .catch(err => {
        c.tries++;
        c.state = c.tries >= 4 ? 'error' : 'todo';
        c.retryAt = Date.now() + 1500 * 2 ** c.tries;
        tr.error = contextError(err);
        showToast(tr.error);
      })
      .finally(() => {
        tr.inflight--;
        if (track === tr) pump();
        kick();
      });
  }

  function contextError(err) {
    const m = (err && err.message) || String(err);
    return /context invalidated|Receiving end/i.test(m)
      ? '확장 프로그램이 업데이트되었습니다. 페이지를 새로고침하세요.'
      : m;
  }

  function pageTitle() {
    return document.title.replace(/\s*-\s*YouTube$/, '').trim();
  }

  // ------------------------------------------------------------------ 유튜브 화면 자막 읽기(예비)
  // 자막 데이터를 가로채지 못했을 때(라이브 방송 등) 화면에 뜬 자막 글자를 읽어 번역합니다.

  function readDomCaption() {
    if (!IS_YT || !settings.enabled || (track && track.source === 'youtube')) return;
    const now = performance.now();
    if (now - dom.lastRead < 250) return;
    dom.lastRead = now;
    const segs = document.querySelectorAll('.ytp-caption-window-container .ytp-caption-segment');
    const text = Array.from(segs).map(s => s.textContent).join(' ').replace(/\s+/g, ' ').trim();
    if (text === dom.text) return;
    dom.text = text;
    clearTimeout(dom.timer);
    if (!text || isKorean(text)) { dom.ko = ''; updateNativeHiding(); return; }
    const cached = koCache.get(text);
    if (cached !== undefined) { dom.ko = cached; updateNativeHiding(); return; }
    // 자막이 한 단어씩 늘어나는 동안은 기다렸다가 멈추면 번역
    dom.timer = setTimeout(() => {
      const src = dom.text;
      send({ type: 'translate', lines: [src], context: [], title: pageTitle() }).then(res => {
        if (!res || !res.ok) throw new Error((res && res.error) || '번역하지 못했습니다.');
        koCache.set(src, res.ko[0]);
        if (dom.text === src) { dom.ko = res.ko[0]; updateNativeHiding(); kick(); }
      }).catch(err => showToast(contextError(err)));
    }, 450);
  }

  function updateNativeHiding() {
    const hideYt = IS_YT && settings.enabled && !nativeKorean
      && ((track && track.source === 'youtube' && track.cues.length > 0) || !!dom.ko);
    document.documentElement.classList.toggle('vt-hide-yt-captions', hideYt);
  }

  function ytCaptionsOff() {
    const btn = document.querySelector('#movie_player .ytp-subtitles-button');
    return !!btn && btn.getAttribute('aria-pressed') === 'false';
  }

  // ------------------------------------------------------------------ 화면 표시

  const OVERLAY_CSS = `
    :host { all: initial; }
    .root { position: fixed; pointer-events: none; display: none; z-index: 2147483646;
      font-family: "Pretendard", "Apple SD Gothic Neo", "Malgun Gothic", "Noto Sans KR", "Nanum Gothic", sans-serif;
      --fs: 24px; --bottom: 8%; }
    .root.on { display: block; }
    .stack { position: absolute; left: 4%; right: 4%; bottom: var(--bottom);
      display: flex; flex-direction: column; align-items: center; gap: calc(var(--fs) * .25);
      transition: bottom .2s ease; }
    .line { max-width: 100%; text-align: center; line-height: 1.45; }
    .line[hidden] { display: none; }
    .line > span { background: rgba(10, 10, 10, .74); color: #fff; padding: .1em .45em; border-radius: .22em;
      font-size: var(--fs); font-weight: 600; letter-spacing: -0.01em; white-space: pre-wrap;
      word-break: keep-all; overflow-wrap: anywhere; text-shadow: 0 1px 2px rgba(0,0,0,.5);
      -webkit-box-decoration-break: clone; box-decoration-break: clone; }
    .orig > span { font-size: calc(var(--fs) * .64); font-weight: 400; color: #dcdcdc; }
    .pending > span { color: #c9c9c9; font-weight: 400; }
    .speech > .k { color: #ffe58a; }
    .speech > .o { font-size: calc(var(--fs) * .6); font-weight: 400; color: #dcdcdc; }
    .speech > .o:empty, .speech > .o:empty ~ br, .speech > br:has(+ .o:empty) { display: none; }
    .badge { position: absolute; top: 10px; left: 10px; display: none; align-items: center; gap: 6px;
      background: rgba(10,10,10,.7); color: #fff; font-size: 12px; padding: 4px 9px 4px 8px; border-radius: 999px; }
    .badge.on { display: inline-flex; }
    .badge i { width: 7px; height: 7px; border-radius: 50%; background: #ff5a5f; animation: blink 1.4s infinite; }
    @keyframes blink { 50% { opacity: .25; } }
    .toast { position: absolute; top: 10px; left: 50%; transform: translateX(-50%); max-width: 80%;
      display: none; background: rgba(190, 38, 46, .94); color: #fff; font-size: 13px; line-height: 1.45;
      padding: 8px 12px; border-radius: 8px; text-align: center; }
    .toast.on { display: block; }
  `;

  let host = null, ui = null;
  let toastUntil = 0, lastToast = '', lastToastAt = 0;

  function ensureOverlay() {
    if (!host) {
      host = document.createElement('vt-overlay');
      const shadow = host.attachShadow({ mode: 'closed' });
      shadow.innerHTML = `<style>${OVERLAY_CSS}</style>
        <div class="root">
          <div class="badge"><i></i>음성 번역 중</div>
          <div class="toast"></div>
          <div class="stack">
            <div class="line speech s1" hidden><span class="k"></span><br><span class="o"></span></div>
            <div class="line speech s2" hidden><span class="k"></span><br><span class="o"></span></div>
            <div class="line orig" hidden><span></span></div>
            <div class="line ko" hidden><span></span></div>
          </div>
        </div>`;
      const $ = s => shadow.querySelector(s);
      ui = { root: $('.root'), stack: $('.stack'), badge: $('.badge'), toast: $('.toast'),
        s1: $('.s1'), s2: $('.s2'), orig: $('.orig'), ko: $('.ko') };
    }
    const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
    const parent = fsEl && fsEl.tagName !== 'VIDEO' && fsEl.tagName !== 'IFRAME' ? fsEl : document.documentElement;
    if (parent && host.parentNode !== parent) parent.appendChild(host);
  }

  function setLine(el, text, cls) {
    const span = el.firstElementChild;
    if (!text) { el.hidden = true; return; }
    el.hidden = false;
    if (span.textContent !== text) span.textContent = text;
    if (cls !== undefined) el.classList.toggle('pending', cls === 'pending');
  }

  function setSpeech(el, line) {
    if (!line) { el.hidden = true; return; }
    el.hidden = false;
    const [k, , o] = el.children;
    const orig = settings.showOriginal && line.original !== line.korean ? line.original : '';
    if (k.textContent !== line.korean) k.textContent = line.korean;
    if (o.textContent !== orig) o.textContent = orig;
  }

  function showToast(message) {
    if (!message) return;
    const now = Date.now();
    if (message === lastToast && now - lastToastAt < 20000) return;
    lastToast = message;
    lastToastAt = now;
    toastUntil = now + 7000;
    kick();
  }

  function acceptsSpeech() {
    if (video) return true;
    if (!IS_TOP) return false;
    // 최상위 문서에 영상이 없고 큰 iframe(영상이 들어 있을 수 있음)도 없으면 화면 하단에 띄움
    return !Array.from(document.querySelectorAll('iframe')).some(f => {
      const r = f.getBoundingClientRect();
      return r.width >= 320 && r.height >= 180;
    });
  }

  function needsOverlay() {
    const subs = settings.enabled && video && ((track && track.cues.length) || dom.ko);
    return !!(subs || speech.active || speech.lines.length || Date.now() < toastUntil);
  }

  let rafId = 0;
  function kick() {
    if (!rafId && needsOverlay()) rafId = requestAnimationFrame(tick);
  }

  function tick() {
    rafId = 0;
    if (!needsOverlay()) {
      if (ui) ui.root.classList.remove('on');
      return;
    }
    render();
    rafId = requestAnimationFrame(tick);
  }

  function render() {
    ensureOverlay();
    let rect;
    if (video && video.isConnected) {
      rect = video.getBoundingClientRect();
      if (rect.width < 50 || rect.height < 30) { ui.root.classList.remove('on'); return; }
    } else {
      rect = { left: 0, top: 0, width: innerWidth, height: innerHeight };
    }
    const r = ui.root;
    r.classList.add('on');
    r.style.left = rect.left + 'px';
    r.style.top = rect.top + 'px';
    r.style.width = rect.width + 'px';
    r.style.height = rect.height + 'px';
    const fs = Math.max(13, Math.min(46, rect.height * 0.043 * (settings.fontScale || 1)));
    r.style.setProperty('--fs', fs.toFixed(1) + 'px');
    let bottom = 12;
    if (IS_YT) {
      bottom = 7;
      const player = document.getElementById('movie_player');
      if (player && !player.classList.contains('ytp-autohide')) bottom = 14;   // 재생바가 보일 때는 위로
    }
    r.style.setProperty('--bottom', bottom + '%');

    // 자막 번역
    let orig = '', ko = '', pending = false;
    if (settings.enabled && video && !(IS_YT && ytCaptionsOff())) {
      if (track && track.cues.length) {
        const i = C.findCue(track.cues, video.currentTime);
        if (i >= 0) {
          const cue = track.cues[i];
          orig = cue.text;
          if (cue.ko !== undefined) ko = cue.ko; else { ko = cue.text; pending = true; pump(); }
        }
      } else if (dom.ko) {
        orig = dom.text;
        ko = dom.ko;
      }
    }
    setLine(ui.orig, settings.showOriginal && !pending && orig !== ko ? orig : '');
    setLine(ui.ko, ko, pending ? 'pending' : '');

    // 음성 번역
    const now = Date.now();
    speech.lines = speech.lines.filter(l => l.until > now).slice(-2);
    const sl = speech.lines;
    setSpeech(ui.s1, sl.length === 2 ? sl[0] : null);
    setSpeech(ui.s2, sl.length ? sl[sl.length - 1] : null);
    ui.badge.classList.toggle('on', speech.active);

    // 안내/오류
    const showT = now < toastUntil;
    ui.toast.classList.toggle('on', showT);
    if (showT && ui.toast.textContent !== lastToast) ui.toast.textContent = lastToast;
  }

  // ------------------------------------------------------------------ 메시지 (팝업·백그라운드)

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    switch (msg && msg.type) {
      case 'speech-state':
        if (!acceptsSpeech()) return false;
        speech.active = !!msg.active;
        if (!msg.active) speech.lines = [];
        kick();
        return false;
      case 'speech-result':
        if (!acceptsSpeech()) return false;
        speech.active = true;
        speech.lines.push({
          original: msg.original,
          korean: msg.korean,
          until: Date.now() + Math.max(3500, Math.min(9000, 2500 + msg.korean.length * 90)),
        });
        kick();
        return false;
      case 'speech-error':
        if (acceptsSpeech()) showToast('음성 번역: ' + msg.message);
        return false;
      case 'get-status':
        if (!video && !(IS_TOP && acceptsSpeech())) return false;   // 영상이 있는 프레임만 답함
        sendResponse(status());
        return false;
    }
    return false;
  });

  function status() {
    const tr = track;
    return {
      hasVideo: !!video,
      isYouTube: IS_YT,
      source: tr ? tr.source : (dom.ko || dom.text ? 'dom' : null),
      lang: tr ? tr.lang : '',
      langName: tr ? langName(tr.lang) : '',
      asr: !!(tr && tr.kind === 'asr'),
      total: tr ? tr.cues.length : 0,
      done: tr ? tr.cues.filter(c => c.ko !== undefined).length : 0,
      error: tr ? tr.error : null,
      nativeKorean,
      ytCaptionsOff: IS_YT && ytCaptionsOff(),
    };
  }

  // ------------------------------------------------------------------ 주기 점검

  function pickVideo() {
    // 화면에 가장 크게 보이는 영상 (유튜브 쇼츠처럼 숨은 플레이어가 함께 있는 경우도 고려)
    let best = null, area = 0;
    for (const v of document.querySelectorAll('video')) {
      const r = v.getBoundingClientRect();
      const a = r.width * r.height;
      if (r.width >= 160 && r.height >= 90 && a > area) { best = v; area = a; }
    }
    return best;
  }

  function onVideoEvent() { pump(); kick(); }

  function maintain() {
    const v = pickVideo();
    if (v !== video) {
      if (video) ['play', 'seeked', 'loadeddata'].forEach(e => video.removeEventListener(e, onVideoEvent));
      video = v;
      if (video) ['play', 'seeked', 'loadeddata'].forEach(e => video.addEventListener(e, onVideoEvent));
    }
    if (IS_YT) {
      const id = currentVideoId();
      if (id !== lastVideoId) {
        lastVideoId = id;
        nativeKorean = false;
        dom.text = dom.ko = '';
        if (track && track.source === 'youtube' && track.videoId && track.videoId !== id) setTrack(null);
      }
    } else {
      scanTextTracks();
    }
    pump();
    kick();
  }

  setInterval(maintain, 1000);
  if (IS_YT) setInterval(() => { readDomCaption(); if (dom.ko) kick(); }, 300);
  maintain();
})();
