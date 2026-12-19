// 번역 엔진. background(자막 번역)와 offscreen(음성 번역)이 함께 씁니다.
//  - google : 구글 번역 무료 엔드포인트. 키가 필요 없지만 공식 API가 아니어서 막힐 수 있습니다.
//  - openai : OpenAI 호환 Chat Completions API. 앞뒤 문맥과 영상 제목을 보고 자연스럽게 번역합니다.

const cache = new Map();          // `${engine}|${원문}` -> 번역문
const CACHE_LIMIT = 5000;

export class TranslateError extends Error {}

/**
 * 여러 줄을 한 번에 한국어로 번역합니다. 결과 배열의 길이는 입력과 같습니다.
 * @param {string[]} lines
 * @param {{engine:string, apiKey?:string, apiBase?:string, chatModel?:string,
 *          context?:string[], title?:string}} opts
 */
export async function translateLines(lines, opts) {
  const engine = opts.engine === 'openai' ? 'openai' : 'google';
  const out = new Array(lines.length);
  const todo = [];
  lines.forEach((line, i) => {
    const text = (line || '').trim();
    if (!text) { out[i] = ''; return; }
    if (isKorean(text)) { out[i] = text; return; }
    const hit = cache.get(`${engine}|${text}`);
    if (hit !== undefined) out[i] = hit; else todo.push(i);
  });
  if (todo.length) {
    const src = todo.map(i => lines[i].trim());
    const res = engine === 'openai' ? await openaiTranslate(src, opts) : await googleTranslate(src);
    todo.forEach((i, j) => {
      out[i] = res[j];
      remember(`${engine}|${src[j]}`, res[j]);
    });
  }
  return out;
}

/** 한글 비율이 높으면 이미 한국어로 봅니다. */
export function isKorean(text) {
  const letters = text.replace(/[\s\d\p{P}\p{S}]/gu, '');
  if (!letters) return false;
  const hangul = (letters.match(/[\uAC00-\uD7A3\u3131-\u318E]/g) || []).length;
  return hangul / letters.length > 0.5;
}

function remember(key, value) {
  if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value);
  cache.set(key, value);
}

// ---------------------------------------------------------------- Google

const GOOGLE_URL = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=ko&dt=t';
const GOOGLE_MAX_CHARS = 4000;

async function googleTranslate(lines) {
  // 줄바꿈으로 이어 붙여 한 번에 보내고 결과를 다시 줄 단위로 나눕니다.
  const batches = [];
  let cur = [];
  let len = 0;
  for (const line of lines) {
    if (cur.length && len + line.length + 1 > GOOGLE_MAX_CHARS) { batches.push(cur); cur = []; len = 0; }
    cur.push(line.replace(/\s*\n\s*/g, ' '));
    len += line.length + 1;
  }
  if (cur.length) batches.push(cur);

  const out = [];
  for (const batch of batches) {
    const text = await googleRequest(batch.join('\n'));
    let parts = text.split('\n').map(s => s.trim());
    if (parts.length !== batch.length) {
      // 줄 수가 어긋나면 한 줄씩 따로 번역합니다.
      parts = await Promise.all(batch.map(l => googleRequest(l).then(t => t.replace(/\n/g, ' ').trim())));
    }
    out.push(...parts);
  }
  return out;
}

async function googleRequest(q) {
  let res;
  try {
    res = await fetch(GOOGLE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      body: 'q=' + encodeURIComponent(q),
    });
  } catch (e) {
    throw new TranslateError('구글 번역 서버에 연결하지 못했습니다. 인터넷 연결을 확인하세요.');
  }
  if (!res.ok) {
    throw new TranslateError(res.status === 429
      ? '구글 무료 번역 사용량이 일시적으로 초과되었습니다. 잠시 뒤 다시 시도하거나 설정에서 OpenAI 엔진을 쓰세요.'
      : `구글 번역 오류 (${res.status}). 설정에서 OpenAI 엔진을 쓰면 안정적으로 번역됩니다.`);
  }
  let data;
  try { data = await res.json(); } catch {
    throw new TranslateError('구글 번역이 요청을 막았습니다. 설정에서 OpenAI 엔진을 쓰세요.');
  }
  if (!Array.isArray(data) || !Array.isArray(data[0])) throw new TranslateError('구글 번역 응답을 읽지 못했습니다.');
  return data[0].map(seg => (Array.isArray(seg) && typeof seg[0] === 'string') ? seg[0] : '').join('');
}

// ---------------------------------------------------------------- OpenAI

const SYSTEM_PROMPT = `You are a professional subtitle translator. Translate video subtitles from any language into natural, fluent Korean.

Input is JSON: {"title": video title, "context": earlier subtitle lines (for understanding only), "lines": subtitle lines to translate}.
Return JSON only: {"ko": [...]} with exactly one Korean string per item of "lines", in the same order.

Rules:
- The lines are consecutive speech. A sentence may continue across lines: translate each line so the sequence reads naturally in Korean, but never merge, drop or split items.
- Write concise, spoken Korean suitable for on-screen subtitles. Match the speaker's tone (casual or formal).
- Keep proper nouns, brand names and technical terms accurate; transliterate names into Korean when that is the common practice.
- Translate sound tags like [Music] or [Applause] as [음악], [박수] etc.
- If a line is already Korean, return it unchanged. Never add notes or explanations.`;

// 모델마다 지원하는 파라미터가 달라, 거부되면 다음 조합으로 다시 시도합니다.
const paramVariants = model => /^(gpt-5|o\d)/i.test(model)
  ? [{ reasoning_effort: 'minimal' }, { reasoning_effort: 'none' }, { reasoning_effort: 'low' }, {}]
  : [{}];
const workingVariant = new Map();

async function openaiTranslate(lines, opts) {
  const ko = await openaiTranslateOnce(lines, opts);
  if (ko.length === lines.length) return ko;
  if (lines.length > 1) {
    // 줄 수가 어긋나면 반으로 나눠 다시 번역합니다.
    const mid = Math.ceil(lines.length / 2);
    const a = await openaiTranslate(lines.slice(0, mid), opts);
    const b = await openaiTranslate(lines.slice(mid), { ...opts, context: lines.slice(Math.max(0, mid - 3), mid) });
    return [...a, ...b];
  }
  return [ko.join(' ') || lines[0]];
}

async function openaiTranslateOnce(lines, opts) {
  const model = opts.chatModel || 'gpt-5-mini';
  const payload = {
    title: opts.title || '',
    context: (opts.context || []).slice(-4),
    lines,
  };
  const messages = [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: JSON.stringify(payload) },
  ];
  const variants = paramVariants(model);
  let start = workingVariant.get(model) ?? 0;
  let lastErr;
  for (let v = start; v < variants.length; v++) {
    try {
      const json = await openaiPost(opts, '/chat/completions', {
        model,
        messages,
        response_format: { type: 'json_object' },
        ...variants[v],
      });
      workingVariant.set(model, v);
      const content = json?.choices?.[0]?.message?.content || '';
      return parseKoArray(content);
    } catch (e) {
      lastErr = e;
      if (!(e.status === 400 && /reasoning|effort|unsupported/i.test(e.message))) break;
    }
  }
  throw lastErr;
}

function parseKoArray(content) {
  let obj;
  try { obj = JSON.parse(content); } catch {
    const m = content.match(/\{[\s\S]*\}/);
    if (!m) throw new TranslateError('번역 결과를 읽지 못했습니다.');
    obj = JSON.parse(m[0]);
  }
  const arr = Array.isArray(obj) ? obj : (obj.ko || obj.lines || obj.translations || Object.values(obj).find(Array.isArray));
  if (!Array.isArray(arr)) throw new TranslateError('번역 결과를 읽지 못했습니다.');
  return arr.map(x => (typeof x === 'string' ? x : String(x?.ko ?? x?.text ?? '')).trim());
}

/** OpenAI 호환 API 공통 호출. body 가 FormData 면 그대로 보냅니다. */
export async function openaiPost(opts, path, body) {
  if (!opts.apiKey) throw new TranslateError('OpenAI API 키가 없습니다. 확장 프로그램 아이콘 → 설정에서 입력하세요.');
  const base = (opts.apiBase || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const isForm = typeof FormData !== 'undefined' && body instanceof FormData;
  let res;
  try {
    res = await fetch(base + path, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${opts.apiKey}`,
        ...(isForm ? {} : { 'Content-Type': 'application/json' }),
      },
      body: isForm ? body : JSON.stringify(body),
    });
  } catch {
    throw new TranslateError('OpenAI 서버에 연결하지 못했습니다. 인터넷 연결이나 API 주소를 확인하세요.');
  }
  if (!res.ok) {
    let msg = '';
    try { msg = (await res.json())?.error?.message || ''; } catch {}
    const err = new TranslateError(
      res.status === 401 ? 'OpenAI API 키가 올바르지 않습니다. 설정에서 키를 확인하세요.'
      : res.status === 429 ? 'OpenAI 사용 한도를 넘었거나 잔액이 부족합니다. ' + msg
      : res.status === 404 ? `모델을 찾지 못했습니다. 설정에서 모델 이름을 확인하세요. ${msg}`
      : `OpenAI 오류 (${res.status}) ${msg}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}
