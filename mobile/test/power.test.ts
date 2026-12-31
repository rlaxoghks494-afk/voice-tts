// 쓰지 않을 때 모델 내리기: 언제 내리고 올리는지, 내렸다 올려도 소리가 같은지
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as path from 'node:path';
import { InferenceSession, Tensor } from 'onnxruntime-node';

import { SHAPES, startDevices, testSound, type PartLike } from '../src/voice/device';
import { VoiceEngine, type SessionLike } from '../src/voice/engine';
import { Power } from '../src/voice/power';
import { Standby } from '../src/voice/standby';

const dir = path.join(__dirname, 'fixtures');
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

async function setup() {
  let open = 0;
  const load = async (f: string): Promise<SessionLike> => {
    const s = await InferenceSession.create(path.join(dir, f));
    open++;
    let closed = false;
    return { run: (x: any) => { if (closed) throw new Error('닫힌 모델'); return s.run(x) as any; }, close() { if (!closed) { closed = true; open--; } } };
  };
  const standby = async (f: string) => new Standby(await load(f), () => load(f));
  const make = async () => new VoiceEngine(Tensor as any, await standby('contentvec.onnx'), await standby('swift.onnx'), await standby('voice.onnx'), { name: 't', sr: 40000 });
  const part = async (stage: 'vec' | 'voice'): Promise<PartLike> => {
    const s = await load(stage === 'vec' ? 'contentvec.onnx' : 'voice.onnx');
    return { run: (f) => s.run(f) as any, close: () => s.close!(), placement: async () => [1, 0], after: () => new Promise(() => {}) };
  };
  const timers: { ms: number; go: () => void }[] = [], log: string[] = [];
  let gate: Promise<unknown> = Promise.resolve();
  const power = new Power({
    start: async (e, alive) => { await gate; const r = await startDevices(e, part, () => {}, alive); log.push(r ? `on ${r.voice}` : 'stopped'); },
    after: (ms) => new Promise<void>((go) => timers.push({ ms, go })), log: (l) => log.push(l),
  });
  const pass = async () => { for (const t of timers.splice(0)) t.go(); await tick(5); };
  const settled = async (n: number) => { for (let i = 0; i < 300 && log.filter((l) => /^(on|stopped)/.test(l)).length < n; i++) await tick(10); };
  const s = SHAPES[0];
  return { make, power, timers, log, pass, settled, hold: (p: Promise<unknown>) => { gate = p; }, count: () => open, call: (e: VoiceEngine) => e.convert(testSound(s.window), { tailFrames: s.tail }) };
}

test('뒤에 있고 아무것도 안 하면 모두 내리고, 통화가 잡히면 다시 올림. 소리는 그대로', async () => {
  const { make, power, timers, log, pass, settled, count, call } = await setup();
  const e = await make(), before = await call(e);
  power.attach(e); await settled(1);
  assert.equal(count(), 4); // 말 분석 NPU, 목소리 GPU와 NPU, 음높이. CPU용은 닫힘
  power.set({ front: false });
  assert.ok(timers[0].ms > 4900 && timers[0].ms <= 5000);
  await pass();
  assert.equal(count(), 0);
  power.set({ call: true });
  assert.deepEqual(await call(e), before); // 켜지는 동안에도 바로 변환됨
  await settled(2);
  assert.deepEqual([await call(e), e.lastTiming.on], [before, 'npu/gpu']);
  assert.equal(count(), 4);
  power.set({ call: false });
  assert.ok(timers[0].ms > 29000);
  power.set({ front: false });
  assert.ok(timers[1].ms > 29000); // 다른 신호가 와도 30초를 줄이지 않음
  await pass();
  assert.equal(count(), 0);
  assert.deepEqual(await call(e), before); // 내린 뒤에 불려도 다시 열어서 계산
  assert.deepEqual(log, ['on gpu', 'models down', 'models up', 'on gpu', 'models down']);
});

test('기다리는 사이 앱을 다시 열거나, 통화·실시간·글 읽기 중이면 내리지 않음', async () => {
  const { make, power, pass, settled, count } = await setup();
  const e = await make();
  power.attach(e); await settled(1);
  power.set({ front: false }); power.set({ front: true }); await pass();
  assert.equal(count(), 4);
  power.set({ front: false, work: true }); await pass();
  assert.equal(count(), 4);
  e.hold(true); power.set({ work: false }); await pass();
  assert.ok(count() >= 4);
  e.hold(false); await pass();
  assert.equal(count(), 0);
});

test('켜는 도중 내리면 연 것을 남기지 않고, 곧바로 다시 올려도 제대로 켜짐', async () => {
  const { make, power, log, pass, settled, hold, count, call } = await setup();
  const e = await make(), before = await call(e);
  let go!: () => void;
  hold(new Promise<void>((r) => { go = r; }));
  power.attach(e); await tick(5);
  power.set({ front: false }); await pass();
  power.set({ front: true });
  go(); await settled(2);
  assert.deepEqual(log, ['models down', 'models up', 'stopped', 'on gpu']);
  assert.deepEqual([await call(e), e.lastTiming.on, count()], [before, 'npu/gpu', 4]);
  power.set({ front: false }); await pass();
  assert.equal(count(), 0);
});

test('새 엔진을 열면 남아 있던 예전 엔진은 내림. 통화 중인 것은 통화가 끝날 때까지 그대로', async () => {
  const { make, power, settled, count } = await setup();
  const a = await make(), b = await make();
  power.attach(a); await settled(1);
  power.attach(b); await settled(2);
  assert.equal(count(), 4);
  b.hold(true);
  const c = await make(), n = count();
  power.attach(c); await settled(3);
  assert.ok(count() >= n);
  b.hold(false); await tick(5);
  assert.equal(count(), 4);
});

test('켜는 도중에 앱을 떠나도 모두 내림: 끝나 가던 계산이 CPU용 모델을 다시 열어 둔 채 남지 않음', async () => {
  // 폰에서는 앱이 뒤에 있으면 JS 타이머가 멈춰서, 30초 뒤 닫기에 기대면 계속 열려 있음
  for (let wait = 0; wait < 60; wait += 3) {
    const { make, power, pass, settled, count } = await setup();
    power.attach(await make());
    power.set({ front: false });
    await tick(wait);
    await pass(); await settled(1); await tick(20);
    assert.equal(count(), 0, `켜기 시작하고 ${wait}ms 뒤`);
  }
});
