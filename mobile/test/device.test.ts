// 계산 방식 고르기(CPU·GPU·NPU): 고른 곳에서만 계산하는지, CPU로 넘어가면 숨기지 않는지, 끄면 원래대로인지
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as path from 'node:path';
import { InferenceSession, Tensor } from 'onnxruntime-node';

import { applyDevices, DEFAULT_CHOICE, NPU_ONLY, SHAPES, startDevices, testSound, type Device, type PartLike } from '../src/voice/device';
import { VoiceEngine } from '../src/voice/engine';

const dir = path.join(__dirname, 'fixtures');
const open = (f: string) => InferenceSession.create(path.join(dir, f));

type Where = 'cpu' | 'vec' | 'gpu' | 'npu';
async function setup() {
  /** 곳마다 계산한 횟수, 연 것과 닫은 것, 오류를 낼 곳 */
  const n = { cpu: 0, vec: 0, gpu: 0, npu: 0, opened: 0, closed: 0, fail: new Set<Where>() };
  const count = (s: InferenceSession, k: Where) => ({ run: async (f: any) => { if (n.fail.has(k)) throw new Error('멈춤'); n[k]++; return s.run(f); } });
  const e = new VoiceEngine(Tensor as any, count(await open('contentvec.onnx'), 'cpu') as any, await open('swift.onnx') as any, count(await open('voice.onnx'), 'cpu') as any, { name: 't', sr: 40000 });
  const part = (cpuOnly?: Where) => async (stage: 'vec' | 'voice', device: Device): Promise<PartLike> => {
    n.opened++;
    const k = stage === 'vec' ? 'vec' : device;
    return {
      ...count(await open(stage === 'vec' ? 'contentvec.onnx' : 'voice.onnx'), k) as any,
      compare: async () => ({ there: new Float32Array(16).fill(0.5), cpu: new Float32Array(16).fill(0.5) }), placement: async () => [k === cpuOnly ? 0 : 5, 3], close: () => { n.closed++; },
    };
  };
  const reset = () => { n.cpu = n.vec = n.gpu = n.npu = 0; };
  const used = () => [n.cpu, n.vec, n.gpu, n.npu];
  return { e, n, part, reset, used };
}
const call = (e: VoiceEngine, s = SHAPES[0]) => e.convert(testSound(s.window), { tailFrames: s.tail });

test('준비하는 길이는 앞 문맥 2초 + 통화 0.75초·실시간 0.7초', () => {
  assert.deepEqual(SHAPES, [{ window: 275, tail: 85 }, { window: 270, tail: 80 }]);
});

test('NPU + GPU: 통화·실시간 길이는 고른 곳에서만 계산하고, 결과와 기록이 맞음', async () => {
  const { e, part, reset, used } = await setup();
  const before = await call(e);
  assert.equal(e.lastTiming.on, undefined);
  const m = await applyDevices(e, DEFAULT_CHOICE, part());
  assert.deepEqual([m.choice, m.missing, m.parts.vec!.there, m.parts.voice!.cpu, m.source], [DEFAULT_CHOICE, null, 5, 3, 'test']);
  assert.ok(m.parts.voice!.match > 0.9999);
  reset();
  for (const s of SHAPES) { await call(e, s); assert.equal(e.lastTiming.on, 'npu/gpu'); }
  assert.deepEqual(used(), [0, 2, 2, 0]);
  assert.deepEqual(await call(e), before);
});

test('NPU + NPU: GPU는 열지 않고, 준비하지 않은 길이만 CPU', async () => {
  const { e, n, part, reset, used } = await setup();
  await applyDevices(e, NPU_ONLY, part());
  assert.equal(n.opened, 2);
  reset();
  await call(e);
  assert.equal(e.lastTiming.on, 'npu/npu');
  await call(e, { window: 100, tail: 60 });
  assert.equal(e.lastTiming.on, 'cpu/cpu');
  assert.deepEqual(used(), [2, 1, 0, 1]);
});

test('NPU + GPU에서 GPU가 멈추면 NPU가, NPU도 멈추면 CPU가 같은 소리로 이어 감', async () => {
  const { e, n, part } = await setup();
  const before = await call(e), why: string[] = [];
  await startDevices(e, DEFAULT_CHOICE, part(), (s, d, w, next) => why.push(`${s} ${d} ${w} ${next}`));
  n.fail.add('gpu');
  assert.deepEqual(await call(e), before);
  assert.equal(e.lastTiming.on, 'npu/npu!');
  assert.equal(n.closed, 1);
  n.fail.add('npu');
  assert.deepEqual(await call(e), before);
  assert.equal(e.lastTiming.on, 'npu/cpu!');
  n.fail.add('vec');
  assert.deepEqual(await call(e), before);
  assert.equal(e.lastTiming.on, 'cpu!/cpu!');
  assert.deepEqual(why, ['voice gpu 멈춤 npu', 'voice npu 멈춤 cpu', 'vec npu 멈춤 cpu']);
  e.setDevices({});
  assert.equal(n.closed, 3);
});

test('GPU가 연달아 느릴 때만 NPU로 바뀌고, 통화가 끝날 때까지 그대로, 다음 통화는 다시 GPU', async () => {
  const { e, n, part } = await setup();
  await startDevices(e, DEFAULT_CHOICE, part());
  e.hold(true);
  await call(e);
  // 폴드8 기록에서 본 값: 첫 조각 735ms, 뜨거울 때 최대 588ms → 바뀌지 않음
  for (const ms of [735, 342, 588, 572, 700, 500]) assert.equal(e.watch(ms, 750), false);
  assert.equal(e.watch(700, 750), false);
  assert.equal(e.watch(650, 750), true);
  for (let i = 0; i < 3; i++) { await call(e); assert.equal(e.lastTiming.on, 'npu/npu~'); assert.equal(e.watch(200, 750), false); }
  n.fail.add('npu'); // 바꾼 NPU가 멈추면 CPU가 아니라 다시 GPU
  await call(e);
  await call(e);
  assert.equal(e.lastTiming.on, 'npu/gpu');
  n.fail.clear();
  const b = await setup();
  await startDevices(b.e, DEFAULT_CHOICE, b.part());
  await call(b.e); b.e.watch(700, 750); b.e.watch(700, 750);
  await call(b.e); assert.equal(b.e.lastTiming.on, 'npu/npu~');
  b.e.hold(false); b.e.hold(true);
  await call(b.e); assert.equal(b.e.lastTiming.on, 'npu/gpu');
});

test('GPU가 켜지지 않으면 NPU + NPU, 이어받을 NPU가 없으면 GPU만, 말 분석이 안 되면 CPU', async () => {
  for (const [bad, on] of [['gpu', 'npu/npu'], ['npu', 'npu/gpu']] as const) {
    const { e, n, part } = await setup();
    const r = await startDevices(e, DEFAULT_CHOICE, part(bad));
    assert.equal(r!.missing!.device, bad);
    assert.match(r!.missing!.why, /CPU에서 계산/);
    assert.equal(n.closed, 1);
    await call(e);
    assert.equal(e.lastTiming.on, on);
  }
  for (const start of [startDevices, applyDevices]) {
    const { e, n, part } = await setup();
    await assert.rejects(start(e, DEFAULT_CHOICE, part('vec')), /CPU에서 계산/);
    assert.equal(n.closed, n.opened);
    await call(e);
    assert.equal(e.lastTiming.on, undefined);
  }
});

test('앱을 켤 때: 준비하는 동안에도 엔진은 CPU로 그대로 쓰이고, 다 되면 바뀜. 글 읽기처럼 긴 소리는 CPU', async () => {
  const { e, part, reset, used } = await setup();
  const before = await call(e);
  const job = startDevices(e, DEFAULT_CHOICE, part());
  assert.deepEqual(await call(e), before);
  assert.equal(e.lastTiming.on, undefined);
  assert.deepEqual(await job, { choice: DEFAULT_CHOICE, missing: null });
  assert.deepEqual(await call(e), before);
  assert.equal(e.lastTiming.on, 'npu/gpu');
  reset();
  await call(e, { window: 900, tail: 800 });
  assert.deepEqual([e.lastTiming.on, used()], ['cpu/cpu', [2, 0, 0, 0]]);
});

test('앱을 켤 때: 그사이 모델을 바꾸면 연 것을 모두 닫고 버림', async () => {
  const { e, n, part } = await setup();
  assert.equal(await startDevices(e, DEFAULT_CHOICE, part(), undefined, () => false), null);
  assert.deepEqual([n.closed, n.opened > 0], [n.opened, true]);
  await assert.rejects(startDevices(e, DEFAULT_CHOICE, async () => { throw new Error('NPU 없음'); }), /NPU 없음/);
});
