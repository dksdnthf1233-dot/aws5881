// 자막 파싱·문장 묶기. content.js 가 쓰고, node 테스트에서도 불러옵니다.
// 모든 시간 단위는 초(second)입니다.
(function (root) {
  const SENTENCE_END = /[.?!。？！…♪]["'”’)\]」』]*$/;

  function cleanText(t) {
    return String(t || '')
      .replace(/<[^>]+>/g, '')          // <i>, <c.color> 같은 태그
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
      .replace(/\s+/g, ' ')
      .trim();
  }

  /**
   * 유튜브 json3 자막을 cue 목록으로 바꿉니다.
   * 자동 생성(ASR) 자막은 단어 단위로 오기 때문에 문장 단위로 다시 묶습니다.
   */
  function parseJson3(obj, { asr } = {}) {
    const events = (obj && obj.events) || [];
    const hasWordTiming = events.some(ev => ev.segs && ev.segs.some(s => s.tOffsetMs != null));
    if (asr || hasWordTiming) {
      const words = [];
      for (const ev of events) {
        if (!ev.segs || ev.aAppend) continue;
        const base = ev.tStartMs || 0;
        for (const seg of ev.segs) {
          const text = (seg.utf8 || '').replace(/\n/g, ' ');
          if (!text) continue;
          words.push({ t: (base + (seg.tOffsetMs || 0)) / 1000, text });
        }
      }
      words.sort((a, b) => a.t - b.t);
      return groupWords(words);
    }
    const cues = [];
    for (const ev of events) {
      if (!ev.segs) continue;
      const text = cleanText(ev.segs.map(s => s.utf8 || '').join(''));
      if (!text) continue;
      const start = (ev.tStartMs || 0) / 1000;
      cues.push({ start, end: start + (ev.dDurationMs || 2000) / 1000, text });
    }
    return mergeCues(cues);
  }

  /** 단어 목록을 문장(또는 적당한 길이) 단위 cue 로 묶습니다. */
  function groupWords(words, opts = {}) {
    const maxWords = opts.maxWords || 22;
    const maxDur = opts.maxDur || 7;
    const groups = [];
    let cur = null;
    const close = () => {
      if (!cur) return;
      cur.text = cleanText(cur.text);
      if (cur.text) groups.push(cur);
      cur = null;
    };
    for (const w of words) {
      if (!w.text.trim()) { if (cur) cur.text += w.text; continue; }
      if (cur && w.t - cur.last > 1.5) close();
      if (!cur) cur = { start: w.t, last: w.t, text: '', n: 0 };
      cur.text += w.text;
      cur.last = w.t;
      cur.n++;
      const ends = SENTENCE_END.test(w.text.trim());
      if ((ends && cur.n >= 3) || cur.n >= maxWords || w.t - cur.start >= maxDur) close();
    }
    close();
    for (let i = 0; i < groups.length; i++) {
      const g = groups[i];
      const next = groups[i + 1];
      const natural = g.last + 2.5;
      g.end = next ? Math.min(next.start, natural) : natural;
      if (g.end - g.start < 1.2) g.end = next ? Math.min(next.start, g.start + 1.2) : g.start + 1.2;
      delete g.last; delete g.n;
    }
    return groups;
  }

  /**
   * 한 문장이 여러 cue 로 쪼개진 자막을 문장 단위로 합칩니다(번역 품질이 좋아짐).
   * 겹치거나 같은 문장이 반복되는 cue 도 정리합니다.
   */
  function mergeCues(cues, opts = {}) {
    const maxDur = opts.maxDur || 7;
    const maxChars = opts.maxChars || 160;
    const sorted = cues
      .map(c => ({ start: c.start, end: Math.max(c.end, c.start + 0.3), text: cleanText(c.text) }))
      .filter(c => c.text)
      .sort((a, b) => a.start - b.start);
    const out = [];
    for (const c of sorted) {
      const prev = out[out.length - 1];
      if (prev) {
        // 롤업 자막: 다음 cue 가 이전 문장을 그대로 포함하면 뒤 cue 로 대체
        if (c.text === prev.text) { prev.end = Math.max(prev.end, c.end); continue; }
        if (c.text.startsWith(prev.text + ' ') && c.start - prev.start < maxDur) {
          prev.text = c.text; prev.end = Math.max(prev.end, c.end); continue;
        }
        const gap = c.start - prev.end;
        const canJoin = !SENTENCE_END.test(prev.text)
          && gap < 0.6
          && c.end - prev.start <= maxDur
          && prev.text.length + c.text.length + 1 <= maxChars
          && !/^[-–—♪]/.test(c.text);
        if (canJoin) {
          prev.text = prev.text + ' ' + c.text;
          prev.end = Math.max(prev.end, c.end);
          continue;
        }
        if (prev.end > c.start) prev.end = c.start;
      }
      out.push({ ...c });
    }
    return out;
  }

  /** 시간 t 에 보여 줄 cue 의 인덱스(없으면 -1). */
  function findCue(cues, t) {
    let lo = 0, hi = cues.length - 1, ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (cues[mid].start <= t) { ans = mid; lo = mid + 1; } else hi = mid - 1;
    }
    if (ans >= 0 && t < cues[ans].end) return ans;
    return -1;
  }

  const api = { parseJson3, groupWords, mergeCues, findCue, cleanText };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.VTCaptions = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
