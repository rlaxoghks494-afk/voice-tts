// 가짜 ONNX 모델(test/make_fake_models.py)로 엔진 배선을 onnxruntime-node에서 검사
import { mapPitch } from '../src/voice/timbre';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as path from 'node:path';
import { InferenceSession, Tensor } from 'onnxruntime-node';

import { VoiceEngine, PitchTracker } from '../src/voice/engine';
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

test('높이·억양 폭 맞추기: 120Hz 남자 목소리를 245Hz로', async () => {
  const { mapPitch, pitchStats } = await import('../src/voice/timbre');
  const f = Float32Array.from({ length: 50 }, (_, i) => 120 * Math.pow(2, 0.1 * Math.sin(i / 3)));
  const to = { mu: Math.log2(245), sd: 0.1 };
  mapPitch(f, pitchStats(f), to);
  const st = pitchStats(f);
  assert.ok(Math.abs(Math.pow(2, st.mu) - 245) < 2);
  assert.ok(Math.abs(st.sd - 0.1) < 0.01);
});

test('음색 맞추기: 고음이 약한 소리를 고음이 강한 목표에 맞추면 고음이 커집니다', async () => {
  const { bandPower, EqMatcher } = await import('../src/voice/timbre');
  const sr = 40000;
  const noise = (n: number, seed: number) => { let s = seed; return Float32Array.from({ length: n }, () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648 - 0.5)); };
  // 저역 통과(1차)로 고음을 줄인 소리
  const x = noise(sr, 1); for (let i = 1; i < x.length; i++) x[i] = 0.9 * x[i - 1] + 0.1 * x[i];
  const target = bandPower(noise(16000, 2), 16000).bands; // 평탄한 음색
  const eq = new EqMatcher(target, sr);
  eq.observe(x);
  const y = eq.process(x);
  const before = bandPower(x, sr).bands, after = bandPower(y, sr).bands;
  const tilt = (b: Float64Array) => Math.log10(b[22] / b[4]);
  assert.ok(tilt(after) > tilt(before) + 0.3, `${tilt(before)} -> ${tilt(after)}`);
});

test('음색 맞추기: 이미 내 목소리와 같은 소리는 크기가 작아도 낮은 울림을 깎지 않습니다', async () => {
  const { bandPower, EqMatcher } = await import('../src/voice/timbre');
  // 높이가 180~240Hz로 움직이는 배음 + 실제 녹음처럼 약한 바탕 잡음. 같은 소리를 등록(16kHz)과 변환 결과(40kHz)로 씀
  const voice = (sr: number, level: number) => {
    let phase = 0, seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32) - 0.5;
    return Float32Array.from({ length: sr * 4 }, (_, i) => {
      phase += (2 * Math.PI * (210 + 30 * Math.sin((2 * Math.PI * 0.7 * i) / sr))) / sr;
      let v = 0;
      for (let h = 1; h <= 30; h++) v += Math.sin(h * phase) / h;
      return level * (v + 0.05 * Math.sqrt(sr / 16000) * rnd());
    });
  };
  const target = bandPower(voice(16000, 0.4), 16000).bands;
  const share = (x: Float32Array) => { const b = bandPower(x, 40000, 4096).bands; return 10 * Math.log10((b[4] + b[5] + b[6]) / (b[12] + b[13] + b[14] + b[15])); };
  const change = [0.4, 0.1, 0.03].map((level) => {
    const x = voice(40000, level), eq = new EqMatcher(target, 40000);
    eq.observe(x);
    return share(eq.process(x)) - share(x);
  });
  // 배음 사이가 깨끗한 가짜 소리라 창 길이 차이로 조금 어긋남 (실제 녹음 2개로는 1dB 안). 고치기 전에는 -2.9~-4.8dB
  assert.ok(change.every((d) => Math.abs(d) < 2), `낮은 울림 변화 ${change.map((d) => d.toFixed(1))}dB`);
  assert.ok(Math.abs(change[0] - change[2]) < 0.1, '소리 크기에 따라 음색이 달라짐');
});

test('WAV 직접 읽기: 만든 WAV를 다시 읽으면 같은 소리', async () => {
  const { encodeWav, decodeWav } = await import('../src/voice/wav');
  const x = tone(1600);
  const w = decodeWav(encodeWav(x, 40000))!;
  assert.equal(w.sr, 40000);
  assert.equal(w.data.length, x.length);
  assert.ok(Math.abs(w.data[100] - x[100]) < 1e-3);
});

test('실시간: 짧은 조각으로도 억양 폭을 제대로 재서, 내가 말하면 억양이 그대로', () => {
  const tr = new PitchTracker();
  const target = { mu: Math.log2(245), sd: 0.15 };
  let maxErr = 0;
  for (let c = 0; c < 60; c++) {
    // 0.4초 조각, 천천히 오르내리는 억양 (sd ≈ 0.15 옥타브)
    const f0 = Float32Array.from({ length: 40 }, (_, i) => 245 * Math.pow(2, 0.21 * Math.sin((c * 40 + i) / 60)));
    const orig = Float32Array.from(f0);
    tr.fix(f0, 0);
    mapPitch(f0, { mu: tr.mu, sd: tr.sd }, target);
    if (c >= 10) for (let i = 0; i < 40; i++) maxErr = Math.max(maxErr, Math.abs(12 * Math.log2(f0[i] / orig[i])));
  }
  assert.ok(maxErr < 1.5, `반음 오차 ${maxErr.toFixed(2)}`);
});

test('목소리 밝기: 0이면 그대로, +6이면 높은 소리만 커짐', async () => {
  const { Brightness } = await import('../src/voice/timbre');
  const sr = 40000;
  const sine = (f: number) => Float32Array.from({ length: sr }, (_, i) => Math.sin((2 * Math.PI * f * i) / sr));
  const level = (x: Float32Array) => Math.sqrt(x.subarray(sr / 2).reduce((a, v) => a + v * v, 0) / (sr / 2));
  const lo = sine(200), hi = sine(6000);
  assert.ok(Math.abs(level(new Brightness(sr).process(lo, 0)) - level(lo)) < 1e-6);
  assert.ok(level(new Brightness(sr).process(lo, 6)) / level(lo) < 1.1);
  assert.ok(level(new Brightness(sr).process(hi, 6)) / level(hi) > 1.7);
  assert.ok(level(new Brightness(sr).process(hi, -6)) / level(hi) < 0.6);
});

test('글 읽기 전용 음높이를 한 번만 적용하고 기존 반음 조절과 원본을 보존한다', async () => {
  const e = await engine();
  const pitch = new Float32Array(180).fill(120, 80);
  const y = await e.convert(tone(16000), { reading: { pitch, start: 80 }, semitones: 12, expression: 1.3,
    source: { mu: 7, sd: 0.1 }, target: { mu: 8, sd: 0.2 } });
  assert.ok(Math.abs(y[20000] - 0.24) < 1e-3);
  assert.equal(pitch[130], 120);
});

test('실시간 소리 크기 맞추기: 작은 말소리는 키우고, 잡음뿐인 조각은 그대로', async () => {
  const { InputLevel } = await import('../src/voice/dsp');
  const lv = new InputLevel();
  const chunk = (a: number) => Float32Array.from({ length: 1600 }, (_, i) => a * Math.sin(i / 5));
  let y = new Float32Array(0);
  for (let k = 0; k < 10; k++) y = lv.process(chunk(0.08));
  const peak = (v: Float32Array) => v.reduce((m, x) => Math.max(m, Math.abs(x)), 0);
  assert.ok(peak(y) > 0.38 && peak(y) <= 0.41, `말소리 peak ${peak(y)} (최대 5배)`);
  lv.process(chunk(0.003));
  const n = lv.process(chunk(0.003));
  assert.ok(peak(n) < 0.01, `잡음 peak ${peak(n)}`);
});

test('소리 크기 맞추기: 쉬었다 말하면 0.6초에 걸쳐 키우고, 조각 길이(통화 0.5초, 실시간 0.7초)가 달라도 같은 빠르기', async () => {
  const { InputLevel } = await import('../src/voice/dsp');
  const gains = (n: number) => {
    const lv = new InputLevel(), g: number[] = [];
    for (let k = 0; k * n < 48000; k++) { const y = lv.process(new Float32Array(n).fill(0.09)); for (const v of y) g.push(v / 0.09); }
    return g;
  };
  const a = gains(8000), b = gains(11200);
  for (const at of [100, 4800, 7999, 9599, 9700, 20000]) {
    assert.ok(Math.abs(a[at] - b[at]) < 1e-3, `${at}`);
    assert.ok(Math.abs(a[at] - Math.min(5, 1 + (4 * (at + 1)) / 9600)) < 1e-3, `${at} ${a[at]}`);
  }
});

test('치찰음 줄이기: 낮은 소리는 그대로, 갑자기 튀는 높은 소리는 줄임', async () => {
  const { DeEsser } = await import('../src/voice/timbre');
  const sr = 40000;
  const sine = (f: number) => Float32Array.from({ length: sr / 2 }, (_, i) => 0.5 * Math.sin((2 * Math.PI * f * i) / sr));
  const level = (x: Float32Array) => Math.sqrt(x.subarray(x.length / 2).reduce((a, v) => a + v * v, 0) / (x.length / 2));
  const lo = sine(200), hi = sine(8000);
  assert.ok(level(new DeEsser(sr).process(lo)) / level(lo) > 0.97);
  const r = level(new DeEsser(sr).process(hi)) / level(hi);
  assert.ok(r < 0.75 && r >= 0.45, `높은 소리 비율 ${r}`);
});

test('실시간 음높이 다듬기: 한두 프레임 튀는 값과 틈을 없앰', async () => {
  const { smoothF0 } = await import('../src/voice/dsp');
  const f = Float32Array.from([0, 200, 202, 300, 201, 0, 203, 204, 0, 0, 0, 0, 205]);
  const y = smoothF0(f);
  assert.equal(y[0], 0);
  assert.ok(Math.abs(y[3] - 202) < 3, `튄 값 ${y[3]}`);
  assert.ok(y[5] > 190, `짧은 틈 ${y[5]}`);
  assert.equal(y[9], 0); // 긴 무성 구간은 그대로
});

test('실시간: 말끝의 짧은 음절이 무음 판정으로 지워지지 않음', async () => {
  const { StreamProcessor } = await import('../src/voice/stream');
  let called = 0;
  const proc = new StreamProcessor(async (w, t) => { called++; return new Float32Array(t! * 2); }, 2, { blockFrames: 50, contextFrames: 50, silenceRms: 0.005 });
  const block = new Float32Array(8000);
  for (let i = 0; i < 480; i++) block[i] = 0.03 * Math.sin(i / 5); // 30ms 작은 음절 + 나머지 무음
  await proc.feed(block);
  assert.equal(called, 1);
});

test('실시간 음높이 다듬기: 빠른 떨림은 줄이고 느린 억양은 유지', async () => {
  const { smoothF0 } = await import('../src/voice/dsp');
  const n = 100;
  const f = new Float32Array(n);
  for (let i = 0; i < n; i++) f[i] = 200 * (1 + 0.2 * i / n) * (1 + 0.03 * Math.sin(i * Math.PI / 2)); // 25Hz 떨림 + 억양
  const y = smoothF0(f);
  let wob = 0;
  for (let i = 10; i < n - 10; i++) wob = Math.max(wob, Math.abs(y[i] - y[i - 1]) / y[i]);
  assert.ok(wob < 0.015, `떨림 ${wob}`);
  assert.ok(y[n - 10] / y[10] > 1.12, '억양 유지');
});

test('잡음 문턱: 숨소리 수준 잡음은 지우고 말소리는 남김', async () => {
  const { NoiseGate } = await import('../src/voice/dsp');
  const g = new NoiseGate();
  const n = 16000;
  const x = new Float32Array(n * 2);
  let seed = 1; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5);
  for (let i = 0; i < x.length; i++) x[i] = 0.006 * rnd();             // 배경 잡음
  for (let i = n; i < n + 8000; i++) x[i] += 0.2 * Math.sin(i / 8);    // 0.5초 말소리
  const y = g.process(x);
  const r = (a: Float32Array, s: number, e: number) => { let t = 0; for (let i = s; i < e; i++) t += a[i] * a[i]; return Math.sqrt(t / (e - s)); };
  assert.ok(r(y, 4000, 12000) < 0.4 * r(x, 4000, 12000), `잡음 ${r(y, 4000, 12000)}`); // 숨소리는 작게 남김
  assert.ok(r(y, n + 1000, n + 7000) > 0.9 * r(x, n + 1000, n + 7000), '말소리 유지');
});

test('FCPE 음높이(10ms 간격)로도 변환: 길이와 음높이 전달', { skip: !require('node:fs').existsSync(path.join(__dirname, '../assets/fcpe.onnx')) }, async () => {
  const open = (f: string) => InferenceSession.create(f);
  const e = new VoiceEngine(Tensor as any, await open(path.join(dir, 'contentvec.onnx')), await open(path.join(__dirname, '../assets/fcpe.onnx')),
    await open(path.join(dir, 'voice.onnx')), { name: 't', sr: 40000 }, null, 160);
  const harm = Float32Array.from({ length: 16000 }, (_, i) => { const p = (2 * Math.PI * 220 * i) / 16000; return 0.3 * (Math.sin(p) + 0.5 * Math.sin(2 * p) + 0.3 * Math.sin(3 * p)); });
  const y = await e.convert(harm);
  assert.equal(y.length, 40000);
  assert.ok(Math.abs(y[20000] - 0.22) < 0.01, `got ${y[20000]}`);
});

test('긴 소리는 20초씩 나눠 음높이를 읽고, 시간 순서가 그대로 이어짐', async () => {
  const { PitchReader, PITCH_PIECE } = await import('../src/voice/engine');
  const sizes: number[] = [];
  const fake = {
    async run(feeds: Record<string, any>) {
      const len = feeds.audio.dims[1] as number;
      sizes.push(len);
      const n = Math.floor(len / 160) + 1;
      // 1초마다 음높이가 바뀌는 가짜 결과 (시간이 어긋나면 값이 틀어짐)
      const start = sizes.slice(0, -1).reduce((a, b) => a + b, 0);
      const p = Float32Array.from({ length: n }, (_, i) => 150 + Math.floor((start + i * 160) / 16000) * 5);
      return { pitch: { data: p, dims: [1, n] }, confidence: { data: new Float32Array(n).fill(0.9), dims: [1, n] } };
    },
  };
  class T { constructor(public type: string, public data: any, public dims: number[]) {} }
  const reader = new PitchReader(T as any, fake, 160);
  const x = new Float32Array(50 * 16000).fill(0.1);
  const f0 = await reader.pitch(x, 5000);
  assert.ok(Math.max(...sizes) <= PITCH_PIECE, '한 번에 20초 이하');
  assert.equal(sizes.length, 3);
  assert.ok(Math.abs(f0[50] - 150) < 1, `${f0[50]}`);   // 0.5초
  assert.ok(Math.abs(f0[2500] - 275) < 1, `${f0[2500]}`); // 25초 (두 번째 조각)
  assert.ok(Math.abs(f0[4500] - 375) < 1, `${f0[4500]}`); // 45초 (세 번째 조각)
});

test('노래 모드: 키만 옮기고 멜로디 폭은 그대로', async () => {
  const { mapPitch } = await import('../src/voice/timbre');
  const melody = Float32Array.from([220, 330, 440, 262, 0, 392]);
  const src = { mu: Math.log2(300), sd: 0.6 };
  const f0 = Float32Array.from(melody);
  mapPitch(f0, src, { mu: Math.log2(218), sd: src.sd });
  const k = f0[0] / melody[0];
  for (let i = 0; i < f0.length; i++) {
    if (melody[i] === 0) { assert.equal(f0[i], 0); continue; }
    assert.ok(Math.abs(f0[i] / melody[i] - k) < 1e-3, '모든 음이 같은 비율로 옮겨짐 (음정 유지)');
  }
  assert.ok(Math.abs(k - 218 / 300) < 1e-3);
});

test('내 노래(음 폭이 말할 때보다 넓음)는 멜로디를 누르지 않고 키만 옮김', async () => {
  const { mapPitch } = await import('../src/voice/timbre');
  const melody = Float32Array.from([196, 262, 392, 330, 247]);
  const f0 = Float32Array.from(melody);
  mapPitch(f0, { mu: Math.log2(280), sd: 0.45 }, { mu: Math.log2(218), sd: 0.15 });
  const k = f0[0] / melody[0];
  for (let i = 1; i < f0.length; i++) assert.ok(Math.abs(f0[i] / melody[i] - k) < 1e-3, '음정 유지');
  // 말(폭이 비슷함)은 예전처럼 내 폭에 맞춤
  const s = Float32Array.from([200, 260]);
  mapPitch(s, { mu: Math.log2(228), sd: 0.2 }, { mu: Math.log2(218), sd: 0.15 });
  assert.ok(Math.abs(s[1] / s[0] - 260 / 200) > 0.01, '말은 폭을 맞춤');
});

test('떨림 줄이기: 빠른 떨림(초당 8번)은 줄이고 느린 억양은 남김', async () => {
  const { steadyF0 } = await import('../src/voice/dsp');
  const n = 200;
  const f0 = new Float32Array(n).map((_, i) => 200 * Math.pow(2, (0.08 * Math.sin(2 * Math.PI * 8 * i / 100) + 0.3 * i / n) / 1));
  const y = steadyF0(f0);
  const wob = (a: Float32Array) => { let s = 0; for (let i = 20; i < n - 20; i++) s += Math.abs(Math.log2(a[i]) - (Math.log2(a[i - 1]) + Math.log2(a[i + 1])) / 2); return s; };
  assert.ok(wob(y) < wob(f0) * 0.5, `떨림 ${wob(y)} vs ${wob(f0)}`);
  assert.ok(y[n - 10] / y[10] > 1.15, '억양(느린 오르내림) 유지');
});

test('녹음 말소리 조각: 묶기·찾기·저장 형식, 엔진에 넣으면 같은 길이로 섞어 변환', async () => {
  const { kmeans, retrieve, encodeMine, decodeMine } = await import('../src/voice/mine');
  // 2차원 점 두 무리 → 묶음 2개
  const pts = Float32Array.from([0, 0, 0.1, 0, 0, 0.1, 5, 5, 5.1, 5, 5, 5.1]);
  const cen = kmeans(pts, 6, 2, 2, 5);
  const m = { k: 2, c: 2, centers: cen };
  const r = retrieve(Float32Array.from([5, 5]), 0, 1, m);
  assert.ok(Math.abs(r[0] - 5.03) < 0.1 && Math.abs(r[1] - 5.03) < 0.1, `찾은 조각 ${r}`);
  const back = decodeMine(encodeMine(m))!;
  assert.deepEqual(Array.from(back.centers), Array.from(cen));
  const e = await engine();
  const x = tone(16000);
  const plain = await e.convert(x, { indexRate: 0.75 });
  const f = await e.speechFeatures(x);
  assert.ok(f.n > 20 && f.c > 0);
  e.setMine({ k: 4, c: f.c, centers: kmeans(f.data, f.n, f.c, 4, 3) });
  const mixed = await e.convert(x, { indexRate: 0.75 });
  assert.equal(mixed.length, plain.length);
  assert.ok(mixed.every(Number.isFinite));
  // 닮은 정도 0이면 섞지 않음 (지금 목소리 그대로)
  e.setMine(null);
  const zero0 = await e.convert(x, { indexRate: 0 });
  e.setMine({ k: 4, c: f.c, centers: kmeans(f.data, f.n, f.c, 4, 3) });
  const zero1 = await e.convert(x, { indexRate: 0 });
  assert.deepEqual(Array.from(zero1), Array.from(zero0));
});

test('가볍게(lite): 내 녹음 조각이 있으면 index 대신 그걸로 찾고, 없으면 지금과 같음', async () => {
  const { kmeans } = await import('../src/voice/mine');
  const open = (f: string) => InferenceSession.create(path.join(dir, f));
  const e = new VoiceEngine(Tensor as any, await open('contentvec.onnx'), await open('swift.onnx'), await open('voice.onnx'), { name: 't', sr: 40000 }, await open('index.onnx'));
  const x = tone(16000);
  const a = await e.convert(x, { indexRate: 0.75 });
  const b = await e.convert(x, { indexRate: 0.75, lite: true });
  assert.deepEqual(Array.from(b), Array.from(a), '조각 없으면 lite도 index 그대로');
  const f = await e.speechFeatures(x);
  const m = { k: 4, c: f.c, centers: kmeans(f.data, f.n, f.c, 4, 3), same: true };
  const sim = await e.indexSimilarity(m);
  assert.ok(sim !== null && Number.isFinite(sim));
  e.setMine(m);
  const same = await e.convert(x, { indexRate: 0.75 });
  assert.deepEqual(Array.from(same), Array.from(a), '같은 녹음(same)이면 평소엔 섞지 않음');
  const lite = await e.convert(x, { indexRate: 0.75, lite: true });
  assert.equal(lite.length, a.length);
  assert.ok(lite.every(Number.isFinite));
});

test('옥타브 튐 되돌리기: 몇 프레임만 튄 건 되돌리고, 억양·말끝 올림·노래 도약은 그대로', async () => {
  const { foldOctaves } = await import('../src/voice/dsp');
  const n = 200;
  // 느린 억양(220Hz 근처 ±3반음) + 프레임 60~65는 한 옥타브 위, 120~123은 한 옥타브 아래로 튐
  const base = new Float32Array(n).map((_, i) => 220 * Math.pow(2, 0.25 * Math.sin(2 * Math.PI * i / 150)));
  const f = Float32Array.from(base);
  for (let i = 60; i < 66; i++) f[i] *= 2;
  for (let i = 120; i < 124; i++) f[i] /= 2;
  f[100] = 0; f[101] = 0; // 무성 프레임은 그대로
  const y = foldOctaves(f);
  for (let i = 0; i < n; i++) {
    if (i === 100 || i === 101) { assert.equal(y[i], 0); continue; }
    assert.ok(Math.abs(Math.log2(y[i] / base[i])) < 1e-3, `프레임 ${i}: ${y[i]} vs ${base[i]}`);
  }
  // 말끝 올림: 0.3초에 걸쳐 0.6옥타브 올라감 → 그대로
  const rise = new Float32Array(100).map((_, i) => 200 * Math.pow(2, i < 70 ? 0 : 0.6 * (i - 70) / 30));
  assert.deepEqual(Array.from(foldOctaves(rise)), Array.from(rise));
  // 노래: 0.5초 동안 한 옥타브 위로 도약해서 유지 → 그대로
  const sing = new Float32Array(150).map((_, i) => (i < 50 || i >= 100 ? 220 : 440));
  const ys = foldOctaves(sing);
  for (let i = 0; i < 150; i++) assert.equal(ys[i], sing[i], `노래 프레임 ${i}`);
});

test('음색 맞추기 고정: fix() 뒤에는 조각마다 바뀌지 않음', async () => {
  const { EqMatcher, bandPower } = await import('../src/voice/timbre');
  const sr = 40000;
  const tone = (f: number) => Float32Array.from({ length: sr / 2 }, (_, i) => 0.3 * Math.sin((2 * Math.PI * f * i) / sr) + 0.05 * Math.sin((2 * Math.PI * 3 * f * i) / sr));
  const target = Array.from(bandPower(tone(220), sr).bands);
  const eq = new EqMatcher(target, sr);
  eq.fix(Array.from(bandPower(tone(330), sr).bands));
  const x = tone(500);
  eq.observe(tone(1200)); // 고정이라 무시돼야 함
  const a = eq.process(x.slice());
  const eq2 = new EqMatcher(target, sr);
  eq2.fix(Array.from(bandPower(tone(330), sr).bands));
  const b = eq2.process(x.slice());
  let d = 0;
  for (let i = 0; i < a.length; i++) d = Math.max(d, Math.abs(a[i] - b[i]));
  assert.ok(d < 1e-6, `차이 ${d}`);
});

test('숨소리 막기: 내보낼 구간과 그 앞 0.3초에 음높이가 없으면 무음, 말끝 0.3초 안이면 변환', async () => {
  const e = await engine();
  const mk = (voicedMs: number) => {
    const x = new Float32Array(16000);
    for (let i = 0; i < voicedMs * 16; i++) x[i] = 0.5 * Math.sin((2 * Math.PI * 220 * i) / 16000);
    for (let i = voicedMs * 16; i < x.length; i++) x[i] = 0.0004 * Math.sin(i); // 아주 작은 숨소리 (음높이 없음)
    return x;
  };
  const peak = (v: Float32Array) => v.reduce((m, x) => Math.max(m, Math.abs(x)), 0);
  // 1초 창, 뒤 0.44초를 내보냄. 말소리가 0.1초에 끝남 → 내보낼 구간 앞 0.3초(0.26~0.56초)도 조용 → 무음
  const off = await e.convert(mk(100), { tailFrames: 44, skipUnvoiced: true });
  assert.equal(off.length, 44 * 400);
  assert.equal(peak(off), 0);
  // 말소리가 0.45초에 끝남 → 내보낼 구간(0.56초~) 바로 앞이라 말끝으로 보고 변환 (목소리 모델을 돌림)
  const v = (e as any).voice; let runs = 0; const run0 = v.run.bind(v); v.run = (...a: any[]) => { runs++; return run0(...a); };
  await e.convert(mk(450), { tailFrames: 44, skipUnvoiced: true });
  assert.equal(runs, 1, '말끝은 변환');
  await e.convert(mk(100), { tailFrames: 44, skipUnvoiced: true });
  assert.equal(runs, 1, '숨소리만 있으면 목소리 모델을 안 돌림');
  // 내보낼 구간 안에 말소리가 있으면 당연히 변환
  const on = await e.convert(mk(800), { tailFrames: 44, skipUnvoiced: true });
  assert.ok(peak(on) > 0.1, `말소리 ${peak(on)}`);
  // 옵션이 없으면(TTS) 늘 변환
  const before = runs;
  await e.convert(mk(100), { tailFrames: 44 });
  assert.equal(runs, before + 1, 'TTS는 그대로 변환');
});

test('높이 폭 제한: 위아래 8반음 안은 그대로, 넘는 튐만 한 옥타브 접거나 끝에 맞춤', async () => {
  const { capPitch } = await import('../src/voice/engine');
  const f = Float32Array.from([0, 213, 300, 338, 480, 900, 120, 60]);
  const y = capPitch(f, 213);
  assert.equal(y[0], 0);
  assert.equal(y[1], 213); assert.equal(y[2], 300); assert.equal(y[3], 338); // 폭 안(물음표 높이 포함)은 그대로
  assert.equal(y[4], 240);                                // 480 → 한 옥타브 내림
  assert.ok(Math.abs(y[5] - 213 * Math.pow(2, 8 / 12)) < 0.5); // 900 → 접어도 넘어서 위 끝
  assert.equal(y[6], 240);                                // 120 → 한 옥타브 올림
  assert.ok(Math.abs(y[7] - 213 / Math.pow(2, 8 / 12)) < 0.5); // 60 → 아래 끝
});

test('메아리 막기: isEcho가 true면 목소리 모델을 안 돌리고 무음, false면 변환', async () => {
  const e = await engine();
  const x = new Float32Array(16000);
  for (let i = 0; i < x.length; i++) x[i] = 0.5 * Math.sin((2 * Math.PI * 220 * i) / 16000);
  const v = (e as any).voice; let runs = 0; const run0 = v.run.bind(v); v.run = (...a: any[]) => { runs++; return run0(...a); };
  let seen = 0;
  const y = await e.convert(x, { tailFrames: 44, isEcho: (hz) => { seen = hz; return true; } });
  assert.equal(runs, 0); assert.ok(seen > 0, '들어온 높이를 넘겨줌');
  assert.equal(y.length, 44 * 400); assert.equal(y.reduce((m, s) => Math.max(m, Math.abs(s)), 0), 0);
  assert.ok(e.lastPitch.echo);
  await e.convert(x, { tailFrames: 44, isEcho: () => false });
  assert.equal(runs, 1);
});

test('숨소리 막기는 말 첫머리를 안 지움: 큰 소리로 시작한 말이 조각 끝 어디에 걸려도 변환', async () => {
  const e = await engine();
  const v = (e as any).voice; let runs = 0; const run0 = v.run.bind(v); v.run = (...a: any[]) => { runs++; return run0(...a); };
  // 1초 창, 뒤 0.44초 내보냄. 'ㄱ'(20ms 잡음 터짐) + 모음이 창 끝에서 k ms 전에 시작
  for (let k = 10; k <= 300; k += 10) {
    const x = new Float32Array(16000);
    const s = 16000 - k * 16;
    for (let i = s; i < Math.min(16000, s + 320); i++) x[i] = 0.4 * (Math.random() * 2 - 1);
    for (let i = s + 320; i < 16000; i++) x[i] = 0.5 * Math.sin((2 * Math.PI * 220 * i) / 16000);
    const before = runs;
    await e.convert(x, { tailFrames: 44, skipUnvoiced: true });
    assert.equal(runs, before + 1, `${k}ms 전에 시작한 말이 지워짐`);
  }
});

test('음색 맞추기: 네이티브 계산을 쓰고, 실패하면 자바스크립트로 이어서 같은 소리', async () => {
  const { bandPower, EqMatcher, setEqNative } = await import('../src/voice/timbre');
  const sr = 40000;
  const block = (b: number) => Float32Array.from({ length: 30000 }, (_, i) => 0.3 * Math.sin(i * (0.02 + 0.01 * b)) + 0.05 * Math.sin(i * 1.3));
  const target = Array.from({ length: 24 }, (_, i) => 1 + (i * 7) % 5);
  const run = () => { const eq = new EqMatcher(target, sr); return [0, 1, 2, 3].map((b) => { const x = block(b); eq.observe(x); return eq.process(x); }); };
  const want = run();
  let calls = 0;
  try {
    setEqNative({
      eqBands: (x, rate, nfft, _edges, bands) => { calls++; const r = bandPower(x, rate, nfft); bands.set(r.bands); return r.frames; },
      eqFilter: (h, x, out) => {
        if (++calls > 5) throw new Error('실패');
        for (let n = 0; n < out.length; n++) { let s = 0; for (let k = 0; k < h.length; k++) s += h[k] * x[n + h.length - 1 - k]; out[n] = s; }
      },
    });
    assert.deepEqual(run(), want);
    assert.equal(calls, 6); // 세 번째 조각의 필터에서 실패한 뒤로는 부르지 않음
  } finally { setEqNative(null); }
});
