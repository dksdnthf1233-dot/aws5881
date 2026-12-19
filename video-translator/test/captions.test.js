// node --test test/
const test = require('node:test');
const assert = require('node:assert');
const C = require('../content/captions.js');

test('자동 생성(ASR) json3 자막을 문장 단위로 묶는다', () => {
  const json = { events: [
    { tStartMs: 0, dDurationMs: 5000, wWinId: 1, segs: [
      { utf8: 'hello' }, { utf8: ' everyone', tOffsetMs: 400 }, { utf8: ' welcome', tOffsetMs: 900 },
      { utf8: ' back.', tOffsetMs: 1300 } ] },
    { tStartMs: 1800, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
    { tStartMs: 1800, dDurationMs: 4000, wWinId: 1, segs: [
      { utf8: 'today' }, { utf8: ' we', tOffsetMs: 300 }, { utf8: ' talk', tOffsetMs: 600 },
      { utf8: ' about', tOffsetMs: 900 }, { utf8: ' AI', tOffsetMs: 1200 } ] },
    // 긴 쉼 뒤 새 문장
    { tStartMs: 9000, dDurationMs: 2000, wWinId: 1, segs: [
      { utf8: 'let\'s' }, { utf8: ' go', tOffsetMs: 300 } ] },
  ] };
  const cues = C.parseJson3(json, { asr: true });
  assert.deepStrictEqual(cues.map(c => c.text), ['hello everyone welcome back.', 'today we talk about AI', "let's go"]);
  assert.strictEqual(cues[0].start, 0);
  assert.strictEqual(cues[0].end, 1.8);                 // 다음 문장 시작까지
  assert.ok(cues[1].end <= 9 && cues[1].end > 3);       // 긴 쉼 전에 끝남
  assert.strictEqual(C.findCue(cues, 0.5), 0);
  assert.strictEqual(C.findCue(cues, 2.5), 1);
  assert.strictEqual(C.findCue(cues, 8.5), -1);
  assert.strictEqual(C.findCue(cues, 9.1), 2);
});

test('직접 만든 자막은 한 문장이 쪼개진 cue 를 합친다', () => {
  const json = { events: [
    { tStartMs: 0, dDurationMs: 2000, segs: [{ utf8: 'When I was a kid,' }] },
    { tStartMs: 2000, dDurationMs: 2000, segs: [{ utf8: 'I lived\nin Seoul.' }] },
    { tStartMs: 4500, dDurationMs: 2000, segs: [{ utf8: 'It was <i>great</i>!' }] },
  ] };
  const cues = C.parseJson3(json);
  assert.deepStrictEqual(cues.map(c => c.text), ['When I was a kid, I lived in Seoul.', 'It was great!']);
  assert.deepStrictEqual([cues[0].start, cues[0].end], [0, 4]);
});

test('롤업 자막의 중복을 정리한다', () => {
  const cues = C.mergeCues([
    { start: 0, end: 2, text: 'this is' },
    { start: 1, end: 3, text: 'this is a test.' },
    { start: 3, end: 5, text: 'this is a test.' },
    { start: 5, end: 7, text: 'Next one.' },
  ]);
  assert.deepStrictEqual(cues.map(c => c.text), ['this is a test.', 'Next one.']);
  assert.strictEqual(cues[0].end, 5);
});

test('일본어처럼 띄어쓰기 없는 언어도 묶는다', () => {
  const words = [
    { t: 0, text: 'こんにちは' }, { t: 0.5, text: '皆さん' }, { t: 1.0, text: '今日は' }, { t: 1.4, text: 'いい天気です。' },
    { t: 2.5, text: 'そうですね' },
  ];
  const cues = C.groupWords(words);
  assert.deepStrictEqual(cues.map(c => c.text), ['こんにちは皆さん今日はいい天気です。', 'そうですね']);
});
