import assert from 'node:assert/strict';
import * as path from 'node:path';
import { test } from 'node:test';
import { InferenceSession, Tensor } from 'onnxruntime-node';

import { SR_16K } from '../src/voice/dsp';
import { PitchReader } from '../src/voice/engine';
import { measureProfile, profileFromFile } from '../src/voice/profile';
import { BAND_EDGES } from '../src/voice/timbre';
import { decodeWav, encodeWav } from '../src/voice/wav';

const sample = Float32Array.from({ length: SR_16K * 2 }, (_, i) => {
  const t = i / SR_16K, phase = 2 * Math.PI * 150 * t + 5 * Math.sin(t * 12);
  return 0.3 * (Math.sin(phase) + 0.5 * Math.sin(phase * 2) + 0.3 * Math.sin(phase * 3));
});

test('앱 내장 음높이 모델만으로 임의의 WAV에서 직접 녹음과 같은 보정값을 얻는다', async () => {
  const f0 = await InferenceSession.create(path.join(__dirname, '../assets/swift.onnx'));
  try {
    const reader = new PitchReader(Tensor, f0);
    const wav = decodeWav(encodeWav(sample, SR_16K))!;
    const p = await profileFromFile(reader, wav.data);
    assert.ok(p && p.pitchHz > 125 && p.pitchHz < 175);
    assert.ok(p.sd > 0 && p.bands.length === BAND_EDGES.length - 1);
    assert.deepEqual(p, await measureProfile(reader, wav.data, null));
    assert.deepEqual(JSON.parse(JSON.stringify(p)), p);
  } finally {
    await f0.release();
  }
});

test('무음, 너무 짧은 파일, 손상된 표본은 등록하지 않는다', async () => {
  const reader = { pitch: async () => { throw new Error('분석을 시작하면 안 됨'); } };
  assert.equal(await profileFromFile(reader, new Float32Array(0)), null);
  assert.equal(await profileFromFile(reader, sample.slice(0, 7000)), null);
  assert.equal(await profileFromFile(reader, new Float32Array(21 * SR_16K)), null);
  const bad = sample.slice();
  bad[100] = NaN;
  await assert.rejects(profileFromFile(reader, bad), /손상/);
});

test('음높이가 잡히는 구간이 부족하면 기존 설정을 대체할 값을 반환하지 않는다', async () => {
  const reader = { pitch: async () => new Float32Array(49).fill(135) };
  assert.equal(await profileFromFile(reader, sample), null);
});

test('긴 앞부분을 건너뛰고 음높이 분석은 20초 이내로 제한한다', async () => {
  const data = new Float32Array(62 * SR_16K);
  data.set(sample, 41 * SR_16K);
  const reader = { pitch: async (x: Float32Array, n: number) => {
    assert.ok(x.length <= 20 * SR_16K);
    return new Float32Array(n).fill(165);
  } };
  assert.equal((await profileFromFile(reader, data))?.pitchHz, 165);
});

test('직접 녹음의 기존 보정값 누적 동작은 유지한다', async () => {
  const reader = (hz: number) => ({ pitch: async () => new Float32Array(150).fill(hz) });
  const prev = await profileFromFile(reader(120), sample);
  assert.equal((await measureProfile(reader(180), sample, prev))?.pitchHz, 147);
  assert.equal((await profileFromFile(reader(180), sample))?.pitchHz, 180);
  assert.equal(prev?.pitchHz, 120);
});

test('FCPE 음높이 모델(앱 내장)이 SWIFT와 같은 방식으로 음높이를 읽는다', { skip: !require('node:fs').existsSync(path.join(__dirname, '../assets/fcpe.onnx')) }, async () => {
  const f0 = await InferenceSession.create(path.join(__dirname, '../assets/fcpe.onnx'));
  try {
    const reader = new PitchReader(Tensor, f0, 160);
    const n = Math.floor(sample.length / 160); // 10ms 프레임
    const pitch = await reader.pitch(sample, n);
    assert.equal(pitch.length, n);
    const voiced = Array.from(pitch).filter((v) => v > 0);
    assert.ok(voiced.length > n * 0.9, `유성 ${voiced.length}/${n}`);
    const mid = voiced.sort((a, b) => a - b)[voiced.length >> 1];
    assert.ok(mid > 140 && mid < 160, `중앙값 ${mid}`);
    const quiet = await reader.pitch(new Float32Array(16000), 100);
    assert.ok(quiet.every((v) => v === 0), '무음은 무성음');
    // 녹음 파일 등록도 FCPE로 된다
    const p = await profileFromFile(reader, sample);
    assert.ok(p && p.pitchHz > 135 && p.pitchHz < 165, `등록 음높이 ${p?.pitchHz}`);
  } finally {
    await f0.release();
  }
});
