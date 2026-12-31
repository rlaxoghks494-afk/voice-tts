// 계산 방식 고르기(CPU·GPU·NPU): 고른 곳에서만 계산하는지, CPU로 넘어가면 숨기지 않는지, 끄면 원래대로인지
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as path from 'node:path';
import { InferenceSession, Tensor } from 'onnxruntime-node';

import { SHAPES, startDevices, testSound, type Device, type PartLike } from '../src/voice/device';
import { VoiceEngine } from '../src/voice/engine';

const dir = path.join(__dirname, 'fixtures');
const open = (f: string) => InferenceSession.create(path.join(dir, f));

type Where = 'cpu' | 'vec' | 'gpu' | 'npu';
async function setup() {
  /** 곳마다 계산한 횟수, 연 것과 닫은 것, 오류를 낼 곳 */
  const n = { cpu: 0, vec: 0, gpu: 0, npu: 0, opened: 0, closed: 0, fail: new Set<Where>(), slow: new Set<Where>(), limits: [] as number[] };
  const count = (s: InferenceSession, k: Where) => ({ run: async (f: any) => { if (n.fail.has(k)) throw new Error('멈춤'); n[k]++; if (n.slow.has(k)) await new Promise((r) => setTimeout(r, 300)); return s.run(f); } });
  const e = new VoiceEngine(Tensor as any, count(await open('contentvec.onnx'), 'cpu') as any, await open('swift.onnx') as any, count(await open('voice.onnx'), 'cpu') as any, { name: 't', sr: 40000 });
  const part = (cpuOnly?: Where) => async (stage: 'vec' | 'voice', device: Device): Promise<PartLike> => {
    n.opened++;
    const k = stage === 'vec' ? 'vec' : device;
    return {
      ...count(await open(stage === 'vec' ? 'contentvec.onnx' : 'voice.onnx'), k) as any,
      after: (ms: number) => { n.limits.push(ms); return n.slow.has('gpu') ? Promise.resolve() : new Promise(() => {}); }, placement: async () => [k === cpuOnly ? 0 : 5, 3], close: () => { n.closed++; },
    };
  };
  const reset = () => { n.cpu = n.vec = n.gpu = n.npu = 0; };
  const used = () => [n.cpu, n.vec, n.gpu, n.npu];
  return { e, n, part, reset, used };
}
const call = (e: VoiceEngine, s = SHAPES[0]) => e.convert(testSound(s.window), { tailFrames: s.tail });

test('준비하는 길이는 앞 문맥 2초 + 통화 0.75초·실시간 1초', () => {
  assert.deepEqual(SHAPES, [{ window: 275, tail: 85 }, { window: 300, tail: 110 }]);
});

test('NPU + GPU: 통화·실시간 길이는 GPU와 NPU에서만 계산하고, 결과와 기록이 맞음', async () => {
  const { e, n, part, reset, used } = await setup();
  const before = await call(e);
  assert.equal(e.lastTiming.on, undefined);
  assert.deepEqual(await startDevices(e, part()), { voice: 'gpu', missing: null });
  reset();
  for (const s of SHAPES) { await call(e, s); assert.equal(e.lastTiming.on, 'npu/gpu'); }
  assert.deepEqual(used(), [0, 2, 2, 0]);
  assert.deepEqual(n.limits, [375, 500]); // 조각 0.75초·1초의 절반
  assert.deepEqual(await call(e), before);
});

test('GPU가 제때 못 끝내면 그 조각부터 NPU가 만들고, 통화가 끝날 때까지 NPU. 첫 조각은 원래 느려서 바꾸지 않음', async () => {
  const { e, n, part } = await setup();
  const before = await call(e);
  await startDevices(e, part());
  e.hold(true);
  n.slow.add('gpu');
  const t0 = Date.now();
  assert.deepEqual(await call(e), before); // 첫 조각: 기다리지 않고 NPU 것을 쓰지만 GPU로 계속함
  assert.deepEqual([e.lastTiming.on, e.watch(300, 750)], ['npu/npu~', '']);
  n.slow.clear();
  await call(e);
  assert.equal(e.lastTiming.on, 'npu/gpu');
  n.slow.add('gpu');
  assert.deepEqual(await call(e), before);
  assert.deepEqual([e.lastTiming.on, e.watch(500, 750), e.watch(200, 750)], ['npu/npu~', 'voice>375', '']);
  n.slow.clear(); n.gpu = 0;
  for (let i = 0; i < 3; i++) { await call(e); assert.equal(e.lastTiming.on, 'npu/npu~'); }
  assert.equal(n.gpu, 0);
  e.hold(false); e.hold(true);
  await call(e);
  assert.equal(e.lastTiming.on, 'npu/gpu');
  assert.ok(Date.now() - t0 < 5000);
});

test('이어받은 뒤에 GPU 오류가 늦게 나도 소리는 그대로, 다음부터 NPU', async () => {
  const { e, n, part } = await setup();
  const before = await call(e), why: string[] = [];
  await startDevices(e, async (stage, device) => {
    const p = await part()(stage, device);
    if (stage !== 'voice' || device !== 'gpu') return p;
    let runs = 0;
    return { ...p, after: async () => {}, run: async (f) => { if (++runs <= SHAPES.length) return p.run(f); await new Promise((r) => setTimeout(r, 200)); throw new Error('늦은 오류'); } };
  }, (s, d, w, next) => why.push(`${s} ${d} ${w} ${next}`));
  assert.deepEqual(await call(e), before);
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual([why, n.closed], [['voice gpu 늦은 오류 npu'], 1]);
  assert.deepEqual(await call(e), before);
  assert.equal(e.lastTiming.on, 'npu/npu!');
});

test('NPU + GPU에서 GPU가 멈추면 NPU가, NPU도 멈추면 CPU가 같은 소리로 이어 감', async () => {
  const { e, n, part } = await setup();
  const before = await call(e), why: string[] = [];
  await startDevices(e, part(), (s, d, w, next) => why.push(`${s} ${d} ${w} ${next}`));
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

test('조각 전체가 한 번 크게 늦거나 점점 느려지면 다음 조각부터 NPU. 폰 기록의 평소 값으로는 바뀌지 않음', async () => {
  const { e, n, part } = await setup();
  await startDevices(e, part());
  // 폴드8 1.0.26 통화 기록 (첫 조각 735ms, 뜨거울 때 588·572·512ms)
  for (const times of [[735, 342, 324, 393, 366, 376], [588, 359, 417, 466, 387, 400, 572, 512]]) {
    e.hold(false); e.hold(true);
    await call(e);
    for (const ms of times) assert.equal(e.watch(ms, 750), '');
  }
  assert.equal(e.watch(640, 750), 'one');
  await call(e); assert.equal(e.lastTiming.on, 'npu/npu~');
  e.hold(false); e.hold(true);
  await call(e);
  assert.deepEqual([600, 480, 560, 590].map((ms) => e.watch(ms, 750)), ['', '', '', 'avg3=543'].map((x) => x));
  n.fail.add('npu'); // 바꾼 NPU가 멈추면 다시 GPU
  await call(e); await call(e);
  assert.equal(e.lastTiming.on, 'npu/gpu');
});

test('GPU가 켜지지 않으면 NPU + NPU, 이어받을 NPU가 없으면 GPU만, 말 분석이 안 되면 CPU', async () => {
  for (const [bad, on] of [['gpu', 'npu/npu'], ['npu', 'npu/gpu']] as const) {
    const { e, n, part } = await setup();
    const r = await startDevices(e, part(bad));
    assert.equal(r!.missing!.device, bad);
    assert.match(r!.missing!.why, /CPU에서 계산/);
    assert.equal(n.closed, 1);
    await call(e);
    assert.equal(e.lastTiming.on, on);
  }
  {
    const { e, n, part } = await setup();
    await assert.rejects(startDevices(e, part('vec')), /CPU에서 계산/);
    assert.equal(n.closed, n.opened);
    await call(e);
    assert.equal(e.lastTiming.on, undefined);
  }
});

test('앱을 켤 때: 준비하는 동안에도 엔진은 CPU로 그대로 쓰이고, 다 되면 바뀜. 글 읽기처럼 긴 소리는 CPU', async () => {
  const { e, part, reset, used } = await setup();
  const before = await call(e);
  const job = startDevices(e, part());
  assert.deepEqual(await call(e), before);
  assert.equal(e.lastTiming.on, undefined);
  assert.deepEqual(await job, { voice: 'gpu', missing: null });
  assert.deepEqual(await call(e), before);
  assert.equal(e.lastTiming.on, 'npu/gpu');
  reset();
  await call(e, { window: 900, tail: 800 });
  assert.deepEqual([e.lastTiming.on, used()], ['cpu/cpu', [2, 0, 0, 0]]);
});

test('앱을 켤 때: 그사이 모델을 바꾸면 연 것을 모두 닫고 버림', async () => {
  const { e, n, part } = await setup();
  assert.equal(await startDevices(e, part(), undefined, () => false), null);
  assert.deepEqual([n.closed, n.opened > 0], [n.opened, true]);
  await assert.rejects(startDevices(e, async () => { throw new Error('NPU 없음'); }), /NPU 없음/);
});

test('시작한 뒤 앞 문맥이 차기 전에도 둘째 조각부터 NPU가 목소리를 만들 수 있고, 소리는 CPU와 같음', async () => {
  const { e, n, part, reset, used } = await setup();
  const starts = [[150, 85], [225, 85], [200, 110]].map(([window, tail]) => ({ window, tail }));
  const before = []; for (const s of starts) before.push(await call(e, s));
  await startDevices(e, part());
  e.hold(true);
  n.fail.add('gpu'); reset();
  for (let i = 0; i < starts.length; i++) {
    assert.deepEqual(await call(e, starts[i]), before[i]);
    assert.equal(e.lastTiming.on, 'cpu/npu!');
  }
  assert.deepEqual(used(), [3, 0, 0, 3]); // CPU는 말 분석만
  await call(e, { window: 75, tail: 75 }); // 준비하지 않은 길이(맨 첫 조각)는 CPU
  assert.equal(e.lastTiming.on, 'cpu/cpu!');
});

test('준비가 끝나면 쓸 길이의 NPU 모델만 열어 둠: 평소와 통화는 통화 길이, 실시간은 실시간 길이', async () => {
  const { e, part } = await setup();
  const kept: string[] = [];
  let ready = 0;
  const open = async (stage: 'vec' | 'voice', device: Device) => ({ ...await part()(stage, device), keepOnly: async (i: number) => { kept.push(`${stage} ${device} ${i}`); if (stage === 'vec') throw new Error('못 엶'); } });
  await startDevices(e, open, undefined, undefined, () => { ready = kept.length; e.hold(true, 'realtime'); e.hold(false); });
  assert.equal(ready, 0);
  assert.deepEqual(kept.splice(0), ['vec npu 1', 'voice npu 1']); // 준비하는 동안에는 바꾸지 않고, 다 된 뒤 한 번
  e.hold(true); e.hold(false);
  assert.deepEqual(kept.splice(0), ['vec npu 0', 'voice npu 0']);
  await call(e, SHAPES[1]); // 다시 못 열어도 변환은 이어짐
  assert.equal(e.lastTiming.on, 'npu/gpu');
  e.sleep(); e.hold(true, 'realtime');
  assert.deepEqual(kept, []);
});
