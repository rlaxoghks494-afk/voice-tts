// 가짜 ONNX 모델(test/make_fake_models.py)로 엔진 배선을 onnxruntime-node에서 검사
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as path from 'node:path';
import { InferenceSession, Tensor } from 'onnxruntime-node';

import { VoiceEngine } from '../src/voice/engine';
import { StreamProcessor } from '../src/voice/stream';

const dir = path.join(__dirname, 'fixtures');
const tone = (n: number) => Float32Array.from({ length: n }, (_, i) => 0.5 * Math.sin((2 * Math.PI * 220 * i) / 16000));

async function engine() {
  const open = (f: string) => InferenceSession.create(path.join(dir, f));
  return new VoiceEngine(Tensor as any, await open('contentvec.onnx'), await open('swift.onnx'), await open('voice.onnx'), { name: 't', sr: 40000 });
}

test('1초 입력 → 40kHz 1초 출력, 음높이 전달', async () => {
  const e = await engine();
  const y = await e.convert(tone(16000));
  assert.equal(y.length, 40000); // 50프레임 x2 = 100프레임 x 400
  // 가짜 voice 모델은 nsff0/1000 을 그대로 내보냄 → 200Hz = 0.2 (앞뒤 끝 프레임 제외)
  assert.ok(Math.abs(y[20000] - 0.2) < 1e-3, `got ${y[20000]}`);
});

test('반음 +12 = 음높이 2배', async () => {
  const e = await engine();
  const y = await e.convert(tone(16000), { semitones: 12 });
  assert.ok(Math.abs(y[20000] - 0.4) < 1e-3);
});

test('tailFrames만큼만 생성', async () => {
  const e = await engine();
  const y = await e.convert(tone(16000), { tailFrames: 44 });
  assert.equal(y.length, 44 * 400);
});

test('실시간 처리기와 함께: 길이 보존', async () => {
  const e = await engine();
  const proc = new StreamProcessor((w, t) => e.convert(w, { tailFrames: t }), e.outHop, { blockFrames: 40, contextFrames: 100 });
  const x = tone(16000 * 3);
  const out: Float32Array[] = [];
  for (let i = 0; i < x.length; i += 1600) out.push(...(await proc.feed(x.subarray(i, i + 1600))));
  out.push(...(await proc.flush()));
  const n = out.reduce((s, b) => s + b.length, 0);
  assert.equal(n, 3 * 40000);
});

test('index.onnx가 있으면 섞어서 변환합니다 (길이는 같음)', async () => {
  const open = (f: string) => InferenceSession.create(path.join(dir, f));
  const base = await engine();
  const withIdx = new VoiceEngine(Tensor as any, await open('contentvec.onnx'), await open('swift.onnx'), await open('voice.onnx'), { name: 't', sr: 40000 }, await open('index.onnx'));
  assert.ok(withIdx.hasIndex && !base.hasIndex);
  const x = tone(16000);
  const a = await base.convert(x);
  const b = await withIdx.convert(x, { indexRate: 0.75 });
  assert.equal(a.length, b.length);
});

test('실시간 음높이 이어 주기: 한 옥타브 떨어진 조각을 되돌립니다', async () => {
  const { PitchTracker } = await import('../src/voice/engine');
  const pt = new PitchTracker();
  pt.fix(new Float32Array(20).fill(200));
  const low = new Float32Array(20).fill(100);
  pt.fix(low);
  assert.ok(Math.abs(low[0] - 200) < 1e-3);
  const ok = new Float32Array(20).fill(210);
  pt.fix(ok);
  assert.ok(Math.abs(ok[0] - 210) < 1e-3);
});

test('TTS 높이 맞추기: 312Hz TTS → 245Hz 내 목소리면 −4반음', async () => {
  const { pitchMatchSemitones } = await import('../src/voice/pitchmatch');
  assert.equal(pitchMatchSemitones(312, 245), -4);
  assert.equal(pitchMatchSemitones(0, 245), 0);
  assert.equal(pitchMatchSemitones(100, 1000), 12);
});

test('실시간 자동 높이: 평소 높이를 내 목소리 높이로 옮깁니다', async () => {
  const { PitchTracker, shiftToTarget } = await import('../src/voice/engine');
  const pt = new PitchTracker();
  const f = new Float32Array(20).fill(120);
  pt.fix(f);
  shiftToTarget(f, pt.level, 240);
  assert.ok(Math.abs(f[0] - 240) < 1e-2);
});
