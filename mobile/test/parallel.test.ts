// 동시에 계산하기: 순서대로 계산할 때와 결과가 완전히 같은지, 겹치면 안 되는 때 겹치지 않는지. CPU용 모델 쉬게 하기(Standby)도 여기서
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as path from 'node:path';
import { InferenceSession, Tensor } from 'onnxruntime-node';

import { CallPipe } from '../src/voice/callPipe';
import { DeviceSession, likeness, speechWindows, testSound } from '../src/voice/device';
import { VoiceEngine } from '../src/voice/engine';
import { Standby } from '../src/voice/standby';
import { DEFAULT_TONE } from '../src/voice/timbre';

const dir = path.join(__dirname, 'fixtures');
const open = (f: string) => InferenceSession.create(path.join(dir, f));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 걸리는 시간과 [시작, 끝]을 흉내 내는 세션. log에 무엇이 언제 돌았는지 남김 */
function slow(s: InferenceSession, name: string, ms: number, log: { name: string; from: number; to: number }[]) {
  const me = { span: [] as number[], close() {}, async run(f: any) {
    const from = performance.now();
    const out = await s.run(f);
    await wait(ms);
    me.span = [from, performance.now()];
    log.push({ name, from, to: me.span[1] });
    return out;
  } };
  return me;
}

async function call(device: 'cpu' | 'gpu', gapMs: number, voiceMs = 60) {
  const log: { name: string; from: number; to: number }[] = [];
  const voice = slow(await open('voice.onnx'), 'voice', voiceMs, log);
  const e = new VoiceEngine(Tensor as any, slow(await open('contentvec.onnx'), 'vec', 20, log) as any, slow(await open('swift.onnx'), 'f0', 10, log) as any, voice as any, { name: 't', sr: 40000 }, await open('index.onnx') as any);
  if (device !== 'cpu') {
    const d = new DeviceSession({ ...voice, run: voice.run, get span() { return voice.span; }, compare: async () => ({ there: new Float32Array(1), cpu: new Float32Array(1) }), placement: async () => [1, 0] } as any, voice as any, device);
    await d.run({ phone: new Tensor('float32', new Float32Array(200 * 768), [1, 200, 768]), phone_lengths: new Tensor('int64', BigInt64Array.from([200n]), [1]), sid: new Tensor('int64', BigInt64Array.from([0n]), [1]), rate: new Tensor('float32', Float32Array.from([0.4]), [1]), pitch: new Tensor('int64', new BigInt64Array(200).fill(70n), [1, 200]), nsff0: new Tensor('float32', new Float32Array(200).fill(150), [1, 200]) }).catch(() => {});
    d.on = device; d.preparing = false;
    e.setDevices({ voice: d });
    log.length = 0;
  }
  const out: Uint8Array[] = [], aheads: (number | undefined)[] = [];
  const pipe = new CallPipe((_k, _s, pcm) => { out.push(pcm); aheads.push(e.lastTiming.ahead); });
  pipe.reset('A');
  const x = testSound(600), jobs: Promise<void>[] = [];
  for (let seq = 0; seq < 12; seq++) {
    const pcm = Int16Array.from(x.subarray(seq * 8000, seq * 8000 + 8000), (v) => Math.round(v * 32767));
    jobs.push(pipe.push({ key: 'A', seq, pcm: Buffer.from(pcm.buffer).toString('base64') }, { engine: e, profile: null, tone: { ...DEFAULT_TONE, steady: true }, indexRate: 0.8, semitones: 0, ambientGate: true, chunk: 75 }));
    if (gapMs) await wait(gapMs);
  }
  await Promise.all(jobs);
  const both = (a: string, b: string) => log.filter((p) => p.name === a && log.some((q) => q.name === b && q.from < p.to - 1 && p.from < q.to - 1)).length;
  return { out: Buffer.concat(out), n: out.length, log, both };
}

test('말 분석과 음높이는 늘 동시에, CPU가 목소리를 만들 때는 다른 계산과 겹치지 않음', async () => {
  const r = await call('cpu', 20);
  assert.ok(r.both('vec', 'f0') >= 6);
  assert.equal(r.both('voice', 'vec') + r.both('voice', 'f0'), 0);
});

test('GPU·NPU가 목소리를 만들고 밀려 있으면 다음 조각의 말 분석을 미리 함. 소리는 하나도 안 바뀜', async () => {
  const calm = await call('gpu', 160, 0), cpu = await call('cpu', 160), late = await call('gpu', 30);
  assert.equal(cpu.n, 12); assert.equal(late.n, 12);
  assert.ok(late.both('vec', 'voice') >= 2, `겹친 말 분석 ${late.both('vec', 'voice')}`);
  assert.equal(late.log.filter((l) => l.name === 'vec').length, cpu.log.filter((l) => l.name === 'vec').length, '헛계산 없음');
  assert.ok(late.out.equals(cpu.out));
  assert.equal(calm.n, 12);
});

test('미리 한 말 분석은 소리나 설정이 다르면 쓰지 않음', async () => {
  const mk = async () => new VoiceEngine(Tensor as any, await open('contentvec.onnx') as any, await open('swift.onnx') as any, await open('voice.onnx') as any, { name: 't', sr: 40000 }, await open('index.onnx') as any);
  const a = testSound(225), b = a.map((v) => v * 0.7), plain = await mk(), e = await mk();
  const cpuVoice = e.cpu.voice;
  e.setDevices({ voice: { on: 'gpu', run: (f: any) => cpuVoice.run(f) } });
  for (const [next, key] of [[b, 0.8], [a, 0.8], [b, 0.3]] as [Float32Array, number][]) {
    await e.convert(a, { tailFrames: 85, indexRate: 0.8, whileVoice: () => e.prepareNext(next, { tailFrames: 85, indexRate: key }) });
    const got = await e.convert(b, { tailFrames: 85, indexRate: 0.8 });
    assert.equal(e.lastTiming.ahead !== undefined, next === b && key === 0.8);
    assert.deepEqual(got, await plain.convert(b, { tailFrames: 85, indexRate: 0.8 }));
  }
});

test('CPU용 모델: 기본은 늘 열려 있고, 쉬게 하면 닫혔다가 통화 중에는 열려 있고 끝나면 닫힘', async () => {
  let opened = 0, closed = 0;
  const mk = () => ({ run: async () => ({ x: { data: 1, dims: [] } }), close: () => { closed++; } });
  const s = new Standby(mk(), async () => { opened++; await wait(5); return mk(); }, 20);
  s.hold(true); s.hold(false); await s.run({});
  assert.deepEqual([opened, closed, s.open], [0, 0, true]);
  await s.rest(true);
  assert.deepEqual([closed, s.open], [1, false]);
  s.hold(true); await wait(15);
  assert.deepEqual([opened, s.open], [1, true]); // 쓰기 전에 미리 열림
  await s.run({}); await wait(40);
  assert.equal(s.open, true); // 통화 중에는 쉬지 않음
  s.hold(false);
  assert.equal(s.open, false);
  await Promise.all([s.run({}), s.run({})]); // 글 읽기처럼 한 번씩 쓸 때: 한 번만 열고, 잠시 뒤 닫음
  assert.deepEqual([opened, s.open], [2, true]);
  await wait(60);
  assert.equal(s.open, false);
  await s.rest(false);
  assert.equal(s.open, true);
  s.close();
  await assert.rejects(s.run({}));
});

test('비교용 말소리: 말이 많은 곳을 고르고, 조용한 녹음이면 고르지 않음', () => {
  const wav = new Float32Array(225 * 160 * 4);
  wav.set(testSound(225), 225 * 160 * 2);
  const w = speechWindows(wav, 225);
  assert.equal(w.length, 1);
  assert.deepEqual(w[0], testSound(225));
  assert.equal(speechWindows(new Float32Array(200000), 225).length, 0);
  assert.ok(Math.abs(likeness(w[0], w[0]) - 1) < 1e-9);
  assert.ok(Math.abs(likeness(Float32Array.from([1, 0, 1, 0]), Float32Array.from([1, 0, 0, 1]), 2) - 0.5) < 1e-6);
});
