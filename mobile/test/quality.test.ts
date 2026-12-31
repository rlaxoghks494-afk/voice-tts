// 음질 확인(업데이트 뒤 한 번), 실시간 따라잡기, 기록 요약
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as path from 'node:path';
import { InferenceSession, Tensor } from 'onnxruntime-node';

import { startDevices, testSound, SHAPES, type Device, type PartLike } from '../src/voice/device';
import { VoiceEngine } from '../src/voice/engine';
import { likeness, QualityCheck, speechWindows, toneGap } from '../src/voice/quality';
import { catchUp, StreamProcessor } from '../src/voice/stream';
import { RunSummary } from '../src/voice/summary';
import { overlapLog } from '../src/voice/callPipe';

const open = (f: string) => InferenceSession.create(path.join(__dirname, 'fixtures', f));
type Spoil = (x: Float32Array, i: number) => number;
/** where에서 나온 결과를 spoil로 바꿔 망가진 NPU·GPU를 흉내 냄 */
async function setup(where = '', spoil: Spoil = (x, i) => x[i]) {
  const e = new VoiceEngine(Tensor as any, await open('contentvec.onnx') as any, await open('swift.onnx') as any, await open('voice.onnx') as any, { name: 't', sr: 40000 });
  let noise = 0; // 진짜 목소리 모델처럼, 따로 만들 때마다 크게 다른 잡음이 섞임
  const part = async (stage: 'vec' | 'voice', device: Device): Promise<PartLike> => {
    const s = await open(stage === 'vec' ? 'contentvec.onnx' : 'voice.onnx');
    const me: any = { span: [0, 50, 10], after: () => new Promise(() => {}), placement: async () => [1, 0], close() {}, async run(f: any) {
      const out: any = await s.run(f);
      if (where !== `${stage} ${device}`) return out;
      const k = stage === 'vec' ? 'feats' : 'audio', x = out[k].data as Float32Array;
      return { ...out, [k]: { dims: out[k].dims, data: Float32Array.from(x, (_, i) => spoil(x, i)) } };
    } };
    me.compare = async (f: any) => {
      const x = (await s.run(f) as any).audio.data as Float32Array, k = ++noise, y = Float32Array.from(x, (v, i) => v + 0.3 * Math.sin(i * i * k));
      return { cpu: y, there: where === `voice ${device}` ? y.map((_, i) => spoil(y, i)) : y };
    };
    return me;
  };
  const log: string[] = [];
  const q = new QualityCheck(e, { speech: async () => null, log: (l) => log.push(l) });
  return { e, q, log, go: () => startDevices(e, part, undefined, undefined, undefined, q.judge) };
}

test('음질이 같거나 조금만 다르면 기록만 하고 그대로 NPU + GPU', async () => {
  for (const [where, spoil] of [['', undefined], ['vec npu', (x, i) => x[i] * (1 + 0.02 * Math.sin(i))], ['voice gpu', (x, i) => x[i] * 0.97]] as [string, Spoil | undefined][]) {
    const { e, q, log, go } = await setup(where, spoil);
    assert.deepEqual(await go(), { voice: 'gpu', missing: null });
    assert.ok(q.complete);
    assert.deepEqual(log.map((l) => l.split(' ').slice(0, 4).join(' ')), ['C check vec npu', 'C check voice npu', 'C check voice gpu']);
    assert.ok(log.every((l) => l.endsWith('test ok')), log.join('\n'));
    await e.convert(testSound(275), { tailFrames: 85 });
    assert.equal(e.lastTiming.on, 'npu/gpu');
  }
});

test('소리가 망가졌으면 그곳만 빼고, 말 분석이 망가졌으면 CPU. 이유가 남음', async () => {
  const broken: Spoil = (_x, i) => 0.3 * Math.sin(i * i);
  const gpu = await (await setup('voice gpu', broken)).go();
  assert.equal(gpu!.voice, 'npu'); assert.match(gpu!.missing!.why, /음질이 크게 달라요/);
  const silent = await (await setup('voice gpu', () => 0)).go();
  assert.equal(silent!.voice, 'npu');
  const nan = await (await setup('voice gpu', () => NaN)).go();
  assert.equal(nan!.voice, 'npu');
  const npu = await (await setup('voice npu', broken)).go();
  assert.deepEqual([npu!.voice, npu!.missing!.device], ['gpu', 'npu']);
  await assert.rejects((await setup('vec npu', broken)).go(), /음질이 크게 달라요/);
});

test('통화 중이면 비교하지 않고 다음으로 미룸, 확인하다 난 오류로 CPU로 바꾸지 않음', async () => {
  const a = await setup(); a.e.hold(true);
  assert.equal((await a.go())!.voice, 'gpu');
  assert.deepEqual([a.q.complete, a.log.length], [false, 0]);
  const b = await setup(); (b.e.cpu.vec as any).run = async () => { throw new Error('CPU 모델 없음'); };
  assert.equal((await b.go())!.voice, 'gpu');
  assert.equal(b.q.complete, false);
});

test('비교 도구: 말소리가 있는 곳만 고르고, 같은 소리는 차이 0', () => {
  const wav = new Float32Array(16000 * 12); wav.set(testSound(300), 16000 * 6);
  // 만들어질 뒤쪽에 말소리가 있는 곳만: 앞에만 말이 있고 끝이 조용한 곳은 고르지 않음
  const w = speechWindows(wav, 300, 110, 9);
  assert.ok(w.length >= 2);
  for (const x of w) assert.ok(x.slice(-110 * 160).filter((v) => v !== 0).length > 55 * 160);
  const front = new Float32Array(48000); front.set(testSound(180));
  assert.deepEqual(speechWindows(front, 300, 110, 2), []);
  assert.deepEqual(speechWindows(new Float32Array(48000 * 4), 300, 110, 2), []);
  const x = testSound(300);
  assert.ok(likeness(x, x, 160) > 0.999999); assert.equal(toneGap(x, x, 16000), 0);
});

test('실시간 따라잡기: 완전한 무음만 늦어진 만큼 줄이고, 소리와 이어지는 곳은 그대로', async () => {
  const sr = 40000, q = new Float32Array(sr); for (let i = 0; i < 4000; i++) q[i] = 0.2; q[9000] = 1e-6;
  assert.equal(catchUp(q, sr, 0.9), q); assert.equal(catchUp(q, sr, 1.15), q);
  assert.equal(catchUp(q, sr, 1.5).length, sr - 0.5 * sr);
  assert.equal(catchUp(q, sr, 9).length, 9001); // 아주 작은 소리라도 있으면 거기까지 남김
  // 실제 조각 잇기: 말, 무음, 말. 줄인 것과 안 줄인 것은 0이 아닌 소리가 완전히 같음
  const run = async (late: number) => {
    let n = 0; const p = new StreamProcessor(async (_w, t) => { n++; return Float32Array.from({ length: t * 400 }, (_, i) => 0.1 + 0.01 * Math.sin(i * 0.03 + n)); }, 400, { blockFrames: 100, contextFrames: 200, stableJoin: true });
    const out: number[] = [];
    for (const loud of [1, 0, 0, 1, 1]) { const c = n; for (const b of await p.feed(new Float32Array(16000).fill(loud * 0.1))) out.push(...(n === c ? catchUp(b, sr, late) : b)); }
    return out;
  };
  const a = await run(0), b = await run(5);
  assert.ok(a.length - b.length > 1.8 * sr);
  assert.deepEqual(b.filter((v) => v !== 0), a.filter((v) => v !== 0));
});

test('기록: 기기별 실제 시간과 온도별 요약', async () => {
  const { e, go } = await setup(); await go();
  await e.convert(testSound(SHAPES[0].window), { tailFrames: SHAPES[0].tail });
  assert.deepEqual(e.lastTiming.hw, { cpu: 20, gpu: 40, npu: 40 });
  assert.match(overlapLog(e.lastTiming), / hw=20\/40\/40$/);
  const s = new RunSummary(); assert.equal(s.text(), '');
  s.waited(3, 2500); s.skipped('quiet', 900);
  s.add(300, { hw: { cpu: 100, gpu: 150, npu: 50 } }, 'mem=1 th=0 hr=0.8'); s.add(500, { both: true }, 'win=x'); s.add(600, {}, 'th=2');
  assert.equal(s.text(), 'sum wait=3 late=2500 quiet=1 cut=900 speech=0 both=1 | th0 n=2 ms=400/500 cpu=50 gpu=75 npu=25 | th2 n=1 ms=600/600 cpu=0 gpu=0 npu=0');
});
