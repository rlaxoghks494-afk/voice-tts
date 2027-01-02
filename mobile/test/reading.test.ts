import assert from 'node:assert/strict';
import { test } from 'node:test';

import { applyAccents, drawOut, phrases, readingPitch, renderReading, shapeEndings } from '../src/voice/reading';
import { convertLong } from '../src/voice/stream';

test('물음표와 따옴표, 연속 부호, 쉼표, 말줄임표를 원문 그대로 나눈다', () => {
  assert.deepEqual(phrases('“괜찮아?!” 응, 정말이야！ 잠깐... 글쎄… 그래？끝.'), [
    { text: '“괜찮아?!”', mark: '‽' }, { text: '응,', mark: ',' },
    { text: '정말이야！', mark: '!' }, { text: '잠깐...', mark: '…' },
    { text: '글쎄…', mark: '…' }, { text: '그래？', mark: '?' }, { text: '끝.', mark: '.' },
  ]);
  assert.deepEqual(phrases('3.14에 1,000원? v1.2.3과 https://example.com/a?x=1 확인해').map(p => p.text),
    ['3.14에 1,000원?', 'v1.2.3과 https://example.com/a?x=1 확인해']);
});

test('기존 무음 길이와 관계없이 쉼표는 짧게, 말줄임표는 길게 쉰다', async () => {
  for (const [mark, ms] of [[',',145],['.',290],['…',520]] as const) {
    for (const extra of [0, 100, 7000]) {
      const clip = new Float32Array(3200 + 2 * extra);
      clip.fill(0.4, extra, extra + 3200);
      const { wav } = await renderReading('지금' + mark + ' 가자', 1, async () => clip);
      assert.equal(wav.length, 6400 + ms * 16 + 2 * extra);
      assert.ok(wav.subarray(3200 + extra, 3200 + extra + ms * 16).every(x => !x));
    }
  }
});

test('한 문장 무부호 원본 유지 및 빈 구절 오류', async () => {
  const clip = new Float32Array(8000).fill(0.2);
  const { wav, endings } = await renderReading('좋아요', 1, async () => clip);
  assert.deepEqual(wav, clip);
  assert.deepEqual(endings, []);
  await assert.rejects(renderReading('그래?', 1, async () => new Float32Array(800)), /음성이 생성/);
});

test('끝에 무음이 있어도 질문만 올리고 무성 구간과 앞 문장은 그대로 둔다', () => {
  const f = new Float32Array(120).fill(160, 0, 90);
  f.fill(0, 77, 81);
  shapeEndings(f, [{ start: 0, end: 40, mark: '.' }, { start: 50, end: 120, mark: '?' }]);
  assert.ok(f[39] < 150 && f[89] > 190);
  assert.ok(f.subarray(40, 62).every(x => x === 160));
  assert.ok(f.subarray(77, 81).every(x => x === 0) && f.subarray(90).every(x => !x));
});

test('이미 높은 의문문은 유지하고 강하게 내려가는 발음도 보정량을 제한한다', () => {
  const rising = Float32Array.from({ length: 28 }, (_, i) => 100 + 2 * i);
  const falling = rising.slice().reverse();
  const old = rising.slice();
  const question = [{ start: 0, end: 28, mark: '?' as const }];
  shapeEndings(rising, question);
  shapeEndings(falling, question);
  assert.deepEqual(rising, old);
  assert.ok(falling[27] > 100 && falling[27] <= 100 * 2 ** (7 / 12) + 0.001);
});

test('느낌표는 중간을 강조하고 말줄임표는 부드럽게 낮춘다', () => {
  const f = new Float32Array(56).fill(180);
  const accents = shapeEndings(f, [{ start: 0, end: 28, mark: '!' }, { start: 28, end: 56, mark: '…' }]);
  // 가운데는 약 4반음 위, 끝은 약 1반음 아래, 말줄임표는 그대로 부드럽게
  assert.ok(f[14] > 180 * 2 ** (3 / 12) && f[14] < 180 * 2 ** (6 / 12));
  assert.ok(Math.abs(12 * Math.log2(f[27] / 180) + 1) < 0.15);
  assert.ok(f[55] < 180 && f[55] > 165);
  assert.equal(accents.length, 1);
  assert.ok(Math.abs(accents[0].db - 2.5) < 1e-6);
});

test('물음표는 평평한 끝을 약 5반음 올린다', () => {
  const f = new Float32Array(28).fill(150);
  shapeEndings(f, [{ start: 0, end: 28, mark: '?' }]);
  const up = 12 * Math.log2(f[27] / 150);
  assert.ok(up > 4.8 && up < 5.2, String(up));
});

test('느낌표 끝 글자만 최대 +2.5dB로 키우고 앞뒤는 그대로', () => {
  const y = new Float32Array(4000).fill(0.1);
  applyAccents(y, [{ from: 10, to: 20, db: 2.5 }], 16000);
  assert.equal(y[1599], Math.fround(0.1)); assert.equal(y[3300], Math.fround(0.1));
  const max = Math.max(...y);
  assert.ok(Math.abs(20 * Math.log10(max / 0.1) - 2.5) < 0.05);
});

test('8초 경계 양쪽과 마지막 짧은 블록에서 보정 시점이 어긋나지 않는다', async () => {
  const wav = new Float32Array(160 * 1611 + 80);
  const starts: number[] = [];
  const pitch = await readingPitch({ pitch: async (x, n) => {
    assert.ok(n <= 880);
    return Float32Array.from({ length: n }, (_, j) => x.byteOffset / 640 + j);
  } }, wav);
  assert.equal(pitch.length, 1612);
  assert.ok(pitch.every((x, i) => i === x));
  await convertLong(async (x, tail, start) => {
    starts.push(start);
    return new Float32Array(tail * 160);
  }, 160, wav);
  assert.deepEqual(starts, [0, 700, 1500]);
});

test('물결·줄바꿈·?!: 숫자 사이 물결은 그대로, 부호 뒤 줄바꿈은 쉼을 한 번만', () => {
  assert.deepEqual(phrases('그래~ 3~5시에 봐\n정말?!\n끝.\n다음'), [
    { text: '그래~', mark: '~' }, { text: '3~5시에 봐', mark: '.' },
    { text: '정말?!', mark: '‽' }, { text: '끝.', mark: '.' }, { text: '다음', mark: '' },
  ]);
  assert.deepEqual(phrases('좋아!?'), [{ text: '좋아!?', mark: '‽' }]);
});

test('물결 끝은 마지막 0.2초를 늘리고 앞부분은 그대로 둔다', () => {
  const w = Float32Array.from({ length: 16000 }, (_, i) => 0.3 * Math.sin(i / 8));
  const y = drawOut(w, 16000);
  assert.equal(y.length, 16000 - 3200 + Math.round(3200 * 1.6));
  assert.deepEqual(y.subarray(0, 12800), w.subarray(0, 12800));
  assert.ok(y.every(Number.isFinite) && Math.max(...y.map(Math.abs)) < 0.35);
});

test('?!는 물음표보다 더 높이 올리고, 물결은 살짝 올렸다 내린다', () => {
  const q = new Float32Array(28).fill(150), s = new Float32Array(28).fill(150), t = new Float32Array(28).fill(150);
  shapeEndings(q, [{ start: 0, end: 28, mark: '?' }]);
  const acc = shapeEndings(s, [{ start: 0, end: 28, mark: '‽' }]);
  shapeEndings(t, [{ start: 0, end: 28, mark: '~' }]);
  assert.ok(s[27] > q[27] && Math.max(...s) > Math.max(...q));
  assert.equal(acc.length, 1);
  assert.ok(t[14] > 150 * 2 ** (1 / 12) && Math.abs(t[27] - 150) < 0.5);
});
