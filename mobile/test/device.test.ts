// 계산 방식 고르기(CPU·GPU·NPU): 고른 곳에서만 계산하는지, CPU로 넘어가면 숨기지 않는지, 끄면 원래대로인지
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as path from 'node:path';
import { InferenceSession, Tensor } from 'onnxruntime-node';

import { applyDevices, DEFAULT_CHOICE, SHAPES, startDevices, testSound, type PartLike } from '../src/voice/device';
import { VoiceEngine } from '../src/voice/engine';

const dir = path.join(__dirname, 'fixtures');
const open = (f: string) => InferenceSession.create(path.join(dir, f));

async function setup() {
  const n = { cpu: 0, part: 0, closed: 0, fail: false };
  const count = (s: InferenceSession, k: 'cpu' | 'part') => ({ run: async (f: any) => { if (k === 'part' && n.fail) throw new Error('멈춤'); n[k]++; return s.run(f); } });
  const e = new VoiceEngine(Tensor as any, count(await open('contentvec.onnx'), 'cpu') as any, await open('swift.onnx') as any, count(await open('voice.onnx'), 'cpu') as any, { name: 't', sr: 40000 });
  const part = (there: number) => async (stage: 'vec' | 'voice'): Promise<PartLike> => ({
    ...count(await open(stage === 'vec' ? 'contentvec.onnx' : 'voice.onnx'), 'part') as any,
    compare: async () => ({ there: new Float32Array(16).fill(0.5), cpu: new Float32Array(16).fill(0.5) }), placement: async () => [there, 3], close: () => { n.closed++; },
  });
  return { e, n, part };
}
const call = (e: VoiceEngine, s = SHAPES[0]) => e.convert(testSound(s.window), { tailFrames: s.tail });

test('둘 다 켜면 통화·실시간 길이는 고른 곳에서만 계산하고, 결과와 기록이 맞음', async () => {
  const { e, n, part } = await setup();
  const before = await call(e);
  assert.equal(e.lastTiming.on, undefined); // CPU만이면 기록도 예전 그대로
  const m = await applyDevices(e, { vec: 'npu', voice: 'gpu' }, part(5));
  assert.deepEqual([m.parts.vec!.there, m.parts.vec!.cpu, m.source], [5, 3, 'test']);
  assert.ok(m.parts.vec!.match > 0.9999);
  n.cpu = n.part = 0;
  for (const s of SHAPES) { await call(e, s); assert.equal(e.lastTiming.on, 'npu/gpu'); }
  assert.deepEqual([n.cpu, n.part], [0, 4]);
  assert.deepEqual(await call(e), before);
});

test('하나만 켜면 나머지는 CPU', async () => {
  const { e, n, part } = await setup();
  await applyDevices(e, { vec: 'cpu', voice: 'gpu' }, part(5));
  n.cpu = n.part = 0;
  await call(e);
  assert.equal(e.lastTiming.on, 'cpu/gpu');
  assert.deepEqual([n.cpu, n.part], [1, 1]);
});

test('NPU에 준비하지 않은 길이는 CPU로 계산하고 그렇게 기록함, GPU는 길이가 달라도 됨', async () => {
  const { e, part } = await setup();
  await applyDevices(e, { vec: 'npu', voice: 'gpu' }, part(5));
  await call(e, { window: 100, tail: 60 });
  assert.equal(e.lastTiming.on, 'cpu/gpu');
  await call(e);
  assert.equal(e.lastTiming.on, 'npu/gpu');
});

test('도중에 오류가 나면 소리는 CPU로 이어 가고 cpu!로 알림', async () => {
  const { e, n, part } = await setup();
  const why: string[] = [];
  await applyDevices(e, { vec: 'npu', voice: 'cpu' }, part(5), (s, w) => why.push(`${s} ${w}`));
  n.fail = true;
  assert.ok((await call(e)).length > 0);
  await call(e);
  assert.equal(e.lastTiming.on, 'cpu!/cpu');
  assert.deepEqual(why, ['vec 멈춤']);
});

test('실제로는 CPU에서 계산됐으면 켜진 척하지 않고 되돌림', async () => {
  const { e, n, part } = await setup();
  await assert.rejects(applyDevices(e, { vec: 'gpu', voice: 'gpu' }, part(0)), /CPU에서 계산/);
  assert.equal(n.closed, 2);
  await call(e);
  assert.equal(e.lastTiming.on, undefined);
});

test('끄면 켜 둔 것을 닫고 원래 CPU 계산으로', async () => {
  const { e, n, part } = await setup();
  await applyDevices(e, { vec: 'npu', voice: 'npu' }, part(5));
  await applyDevices(e, { vec: 'cpu', voice: 'cpu' }, part(5));
  assert.equal(n.closed, 2);
  n.cpu = n.part = 0;
  await call(e);
  assert.deepEqual([n.cpu, n.part, e.lastTiming.on], [2, 0, undefined]);
});

test('앱을 켤 때: 준비하는 동안에도 엔진은 CPU로 그대로 쓰이고, 다 되면 바뀜. 글 읽기처럼 긴 소리는 CPU', async () => {
  const { e, n, part } = await setup();
  const before = await call(e);
  const job = startDevices(e, DEFAULT_CHOICE, part(5));
  assert.deepEqual(await call(e), before);
  assert.equal(e.lastTiming.on, undefined);
  assert.equal(await job, true);
  assert.deepEqual(await call(e), before);
  assert.equal(e.lastTiming.on, 'npu/gpu');
  n.part = 0;
  await call(e, { window: 900, tail: 800 });
  assert.deepEqual([e.lastTiming.on, n.part], ['cpu/cpu', 0]);
});

test('앱을 켤 때: 켜지지 않거나 그사이 모델을 바꾸면 CPU 그대로, 연 것은 닫음', async () => {
  const { e, n, part } = await setup();
  await assert.rejects(startDevices(e, DEFAULT_CHOICE, part(0)), /CPU에서 계산/);
  assert.equal(n.closed, 2);
  assert.equal(await startDevices(e, DEFAULT_CHOICE, part(5), undefined, () => false), false);
  assert.equal(n.closed, 4);
  await assert.rejects(startDevices(e, DEFAULT_CHOICE, async () => { throw new Error('NPU 없음'); }), /NPU 없음/);
  await call(e);
  assert.equal(e.lastTiming.on, undefined);
});
