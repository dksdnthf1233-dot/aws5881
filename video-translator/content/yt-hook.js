// 유튜브 페이지 안(MAIN world)에서 실행됩니다.
// 1) 플레이어가 받아 오는 자막(/api/timedtext) 응답을 가로채 content.js 로 넘깁니다.
// 2) 설정이 켜져 있으면, 자막이 꺼진 영상에서 자막(CC)을 자동으로 켭니다.
(() => {
  if (window.__vtHook) return;
  window.__vtHook = true;

  const isTimedText = url => typeof url === 'string' && url.includes('/api/timedtext');
  const abs = url => { try { return new URL(url, location.href).href; } catch { return String(url); } };
  const recent = [];

  function emit(url, body) {
    if (!body) return;
    recent.push({ url, body });
    if (recent.length > 4) recent.shift();
    window.postMessage({ __vt: 'timedtext', url, body }, '*');
  }

  // fetch 가로채기
  const origFetch = window.fetch;
  if (origFetch) {
    window.fetch = function (input, init) {
      const p = origFetch.apply(this, arguments);
      try {
        const url = typeof input === 'string' ? input : (input && input.url) || String(input);
        if (isTimedText(url)) {
          p.then(r => r.clone().text()).then(t => emit(abs(url), t)).catch(() => {});
        }
      } catch {}
      return p;
    };
  }

  // XMLHttpRequest 가로채기
  const XHR = XMLHttpRequest.prototype;
  const origOpen = XHR.open;
  const origSend = XHR.send;
  XHR.open = function (method, url) {
    try { this.__vtUrl = String(url); } catch {}
    return origOpen.apply(this, arguments);
  };
  XHR.send = function () {
    if (isTimedText(this.__vtUrl)) {
      this.addEventListener('load', () => {
        try {
          let t = '';
          if (this.responseType === '' || this.responseType === 'text') t = this.responseText;
          else if (this.responseType === 'arraybuffer') t = new TextDecoder().decode(this.response);
          else if (this.responseType === 'json') t = JSON.stringify(this.response);
          else if (this.responseType === 'document' && this.response) t = new XMLSerializer().serializeToString(this.response);
          emit(abs(this.__vtUrl), t);
        } catch {}
      });
    }
    return origSend.apply(this, arguments);
  };

  // ------------------------------------------------------------ 자막 자동 켜기
  let autoCaptions = false;
  const handledVideos = new Set();

  function videoId() {
    const u = new URL(location.href);
    return u.searchParams.get('v')
      || (u.pathname.match(/\/(?:shorts|embed|live)\/([\w-]{6,})/) || [])[1]
      || '';
  }

  function tryEnableCaptions(attempt = 0) {
    if (!autoCaptions) return;
    const id = videoId();
    if (!id || handledVideos.has(id)) return;
    const player = document.getElementById('movie_player');
    const retry = () => { if (attempt < 8) setTimeout(() => tryEnableCaptions(attempt + 1), 1200); };
    if (!player || typeof player.getOption !== 'function') return retry();
    try {
      if (typeof player.loadModule === 'function') player.loadModule('captions');
      const cur = player.getOption('captions', 'track');
      if (cur && cur.languageCode) { handledVideos.add(id); return; }   // 이미 켜져 있음
      const list = player.getOption('captions', 'tracklist') || [];
      if (!list.length) return retry();
      const ko = list.find(t => /^ko/i.test(t.languageCode) && t.kind !== 'asr');
      const manual = list.find(t => t.kind !== 'asr');
      const choice = ko || manual || list[0];
      player.setOption('captions', 'track', choice);
      handledVideos.add(id);
    } catch {
      retry();
    }
  }

  window.addEventListener('message', e => {
    if (e.source !== window || !e.data) return;
    if (e.data.__vt === 'hello') {
      for (const r of recent) window.postMessage({ __vt: 'timedtext', url: r.url, body: r.body }, '*');
    } else if (e.data.__vt === 'config') {
      const was = autoCaptions;
      autoCaptions = !!e.data.autoCaptions;
      if (autoCaptions && !was) setTimeout(tryEnableCaptions, 800);
    }
  });
  document.addEventListener('yt-navigate-finish', () => setTimeout(tryEnableCaptions, 800));
  window.addEventListener('load', () => setTimeout(tryEnableCaptions, 800));
})();
