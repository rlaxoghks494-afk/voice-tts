import assert from 'node:assert/strict';
import { test } from 'node:test';

import { alignF0, f0ToCoarse, repeatFrames, resample } from '../src/voice/dsp';
import { convertLong, StreamProcessor } from '../src/voice/stream';
import { encodeWav } from '../src/voice/wav';

const tone = (n: number, f = 300, sr = 16000) => Float32Array.from({ length: n }, (_, i) => 0.5 * Math.sin((2 * Math.PI * f * i) / sr));

// 통과 변환기: 입력 끝부분을 그대로 돌려줌 (출력 = 16kHz, outHop 160)
const identity = async (w: Float32Array, tail: number) => w.slice(Math.max(0, w.length - tail * 160));

test('f0ToCoarse는 colab/rvc_onnx.py와 같은 값', () => {
  const c = f0ToCoarse(Float32Array.from([0, 50, 220, 1100, 3000]));
  // python: f0_to_coarse(np.array([0,50,220,1100,3000.])) -> [1, 1, 60, 255, 255]
  assert.deepEqual(Array.from(c, Number), [1, 1, 60, 255, 255]);
});

test('alignF0 보간과 무성음 처리', () => {
  const pitch = new Float32Array(100).fill(200);
  const conf = new Float32Array(100).fill(1);
  conf.fill(0, 50);
  const out = alignF0(pitch, conf, 160);
  assert.equal(out.length, 160);
  assert.ok(out.slice(0, 70).every((v) => Math.abs(v - 200) < 0.05));
  assert.ok(out.slice(90).every((v) => v === 0));
});

test('repeatFrames', () => {
  const y = repeatFrames(Float32Array.from([1, 2, 3, 4]), 2, 2);
  assert.deepEqual(Array.from(y), [1, 2, 1, 2, 3, 4, 3, 4]);
});

test('스트림 처리: 통과 변환기면 원음 그대로', async () => {
  const x = tone(32000 + 123);
  const proc = new StreamProcessor(identity, 160, { blockFrames: 25, contextFrames: 50, fadeFrames: 4 });
  const out: Float32Array[] = [];
  for (let i = 0; i < x.length; i += 1000) out.push(...(await proc.feed(x.subarray(i, i + 1000))));
  out.push(...(await proc.flush()));
  const y = Float32Array.from(out.flatMap((b) => Array.from(b)));
  assert.equal(y.length, x.length);
  for (let i = 0; i < x.length; i++) assert.ok(Math.abs(y[i] - x[i]) < 1e-5, `sample ${i}`);
});

test('스트림 처리: 무음은 변환하지 않음', async () => {
  let calls = 0;
  const proc = new StreamProcessor(async (w, t) => { calls++; return identity(w, t); }, 160, { blockFrames: 25 });
  const out = await proc.feed(new Float32Array(16000));
  assert.equal(calls, 0);
  assert.ok(out.length > 0 && out.every((b) => b.every((v) => v === 0)));
});

test('긴 파일 변환 길이와 출력 샘플레이트 비율', async () => {
  const x = tone(16000 * 20 + 77);
  const y = await convertLong(identity, 160, x);
  assert.equal(y.length, x.length);
  // 40kHz 모델처럼 출력 hop 400이면 2.5배
  const up = async (w: Float32Array, tail: number) => resample(w.slice(w.length - tail * 160), 16000, 40000);
  const z = await convertLong(up, 400, x);
  assert.ok(Math.abs(z.length - x.length * 2.5) < 2);
});

test('WAV 헤더', () => {
  const b = encodeWav(new Float32Array(10), 40000);
  assert.equal(b.length, 64);
  assert.equal(String.fromCharCode(...b.slice(0, 4)), 'RIFF');
  assert.equal(new DataView(b.buffer).getUint32(24, true), 40000);
});
