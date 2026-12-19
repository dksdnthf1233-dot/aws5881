// 설정 기본값. background / popup / offscreen 이 함께 씁니다.
// (content script 는 모듈을 불러올 수 없어 content.js 에 필요한 값만 따로 적어 둡니다.)
export const DEFAULTS = {
  enabled: true,              // 외국어 자막을 한국어로 번역해 표시
  autoCaptions: true,         // 유튜브에서 자막(CC)이 꺼져 있으면 자동으로 켜기
  showOriginal: true,         // 한국어 자막 위에 원문도 작게 표시
  fontScale: 1,               // 자막 글자 크기 배율
  engine: 'google',           // 'google'(무료, 키 불필요) | 'openai'(문맥 반영, 고품질)
  apiKey: '',                 // OpenAI API 키 (음성 번역, OpenAI 엔진에 필요)
  apiBase: 'https://api.openai.com/v1',
  chatModel: 'gpt-5-mini',    // 번역에 쓸 모델
  sttModel: 'gpt-4o-mini-transcribe', // 음성 인식에 쓸 모델
};

export async function getSettings() {
  const s = await chrome.storage.local.get(DEFAULTS);
  return { ...DEFAULTS, ...s };
}
