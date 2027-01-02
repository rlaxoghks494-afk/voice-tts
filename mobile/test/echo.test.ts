// 실시간 스피커 메아리 막기: 메아리만 막고 내 말소리(특히 첫소리)는 그대로인지
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as path from 'node:path';
import { InferenceSession, Tensor } from 'onnxruntime-node';

import { EchoGuard } from '../src/voice/echo';
import { VoiceEngine } from '../src/voice/engine';
import { StreamProcessor } from '../src/voice/stream';

/** [높이, 크기, 프레임 수] 구간들로 만든 창 */
function make(...parts: [number, number, number][]) {
  const f0: number[] = [], wav: number[] = [];
  for (const [hz, a, n] of parts) for (let i = 0; i < n; i++) { f0.push(hz); for (let k = 0; k < 160; k++) wav.push(a * Math.SQRT2 * Math.sin((2 * Math.PI * (hz || 1) * k) / 16000)); }
  return { f0: Float32Array.from(f0), wav: Float32Array.from(wav) };
}
const spoke = { inHz: 110, outHz: 220, outLo: 200, outHi: 240, voiced: 60 };
/** 내 말(110Hz)을 변환해 220Hz로 내보낸 뒤 */
function after() { const g = new EchoGuard(700); g.learn(spoke, 0.3, 1000, 2000); return g; }

test('조각 전체: 작고 내보낸 높이와 같으면 메아리, 크거나 내 높이거나 오래 지났으면 아님', () => {
  const g = after();
  assert.equal(g.block(225, 0.1, 2500), true);
  assert.equal(g.block(225, 0.2, 2500), false); // 내 말만큼 큰 소리
  assert.equal(g.block(115, 0.1, 2500), false); // 내 높이
  assert.equal(g.block(300, 0.1, 2500), false); // 내보낸 적 없는 높이
  assert.equal(g.block(225, 0.1, 3200), false); // 재생이 끝난 지 오래
  assert.equal(new EchoGuard(700).block(225, 0.1, 0), false);
  const long = new EchoGuard(1000); // 조각이 1초면 그만큼 늦게 들어온 메아리까지
  long.learn(spoke, 0.3, 1000, 2000);
  assert.equal(long.block(225, 0.1, 3350), true);
  assert.equal(long.block(225, 0.1, 3500), false);
});

test('메아리 조각 끝에서 내 말이 시작되면 전체를 막지 않고 메아리인 곳만', () => {
  const g = after();
  const w = make([110, 0.1, 100], [220, 0.02, 60], [110, 0.08, 10]);
  assert.equal(g.block(220, 0.1, 2500, w.f0, 100, w.wav), false);
  assert.deepEqual(g.parts(w.f0, 100, w.wav, 2500), [[100, 160]]);
});

test('한 조각에 섞인 메아리만 고르고, 내 말의 높은 억양과 큰 소리, 짧은 소리는 그대로', () => {
  const g = after(), at = (...p: [number, number, number][]) => { const w = make([110, 0.1, 100], ...p); return g.parts(w.f0, 100, w.wav, 2500); };
  assert.deepEqual(at([110, 0.1, 30], [0, 0, 5], [215, 0.03, 20], [0, 0, 25]), [[135, 155]]);
  assert.deepEqual(at([110, 0.1, 30], [215, 0.06, 20]), []); // 내 말처럼 큼
  assert.deepEqual(at([110, 0.1, 30], [150, 0.03, 20]), []); // 끝을 올린 내 말
  assert.deepEqual(at([110, 0.1, 30], [215, 0.03, 6]), []); // 60ms
  assert.deepEqual(new EchoGuard(700).parts(new Float32Array(100), 0, new Float32Array(16000), 0), []);
});

test('막지 못한 메아리를 내 높이로 배우지 않아서, 다음 메아리도 막음', () => {
  const g = after();
  for (let i = 0; i < 5; i++) g.learn({ inHz: 222, outHz: 230, outLo: 210, outHi: 250, voiced: 60 }, 0.2, 2000 + 700 * i, 3000 + 700 * i);
  assert.equal(g.block(225, 0.1, 5500), true);
});

test('메아리인 곳만 무음으로 내보내고, 다음 조각의 앞 문맥에서도 지움', async () => {
  const dir = path.join(__dirname, 'fixtures'), open = (f: string) => InferenceSession.create(path.join(dir, f)) as any;
  const e = new VoiceEngine(Tensor as any, await open('contentvec.onnx'), await open('swift.onnx'), await open('voice.onnx'), { name: 't', sr: 40000 });
  const x = Float32Array.from({ length: 160 * 100 }, (_, i) => 0.3 * Math.sin((2 * Math.PI * 200 * i) / 16000));
  const [plain, cut] = [await e.convert(x, { tailFrames: 60 }), await e.convert(x, { tailFrames: 60, echoParts: (f0, from) => (assert.deepEqual([f0.length, from], [100, 40]), [[60, 80]]) })];
  assert.deepEqual(e.lastPitch.echoParts, [[60, 80]]);
  for (let i = 0; i < cut.length; i++) {
    const f = i / 400;
    if (f < 20 || f >= 40) assert.equal(cut[i], plain[i]); else if (f >= 21 && f < 39) assert.equal(Math.abs(cut[i]), 0);
  }
  const seen: Float32Array[] = [];
  let echo = true;
  const s = new StreamProcessor(async (w, t) => { seen.push(w); return new Float32Array(t * 400); }, 400, { blockFrames: 70, contextFrames: 100, forget: () => (echo ? [[seen.at(-1)!.length - 11200, seen.at(-1)!.length]] : []) });
  const one = new Float32Array(11200).fill(0.5);
  await s.feed(one); echo = false; await s.feed(one); await s.feed(one);
  assert.ok(seen[1].subarray(0, 11200).every((v) => v === 0) && seen[1].subarray(11200).every((v) => v === 0.5));
  assert.ok(seen[2].subarray(0, 4800).every((v) => v === 0) && seen[2].subarray(4800).every((v) => v === 0.5));
});
