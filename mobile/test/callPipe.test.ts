import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CallPipe, type CallSettings } from '../src/voice/callPipe';
import type { VoiceEngine } from '../src/voice/engine';
import { DEFAULT_TONE } from '../src/voice/timbre';

const packet = { key: 'A', seq: 0, pcm: Buffer.alloc(16000, 4).toString('base64') };
function setup(convert: () => Promise<Float32Array>) {
  const outputs: Uint8Array[] = [];
  const pipe = new CallPipe((_, __, pcm) => outputs.push(pcm));
  const settings: CallSettings = {
    engine: { sr: 40000, outHop: 400, convert } as VoiceEngine,
    tone: DEFAULT_TONE, profile: null, semitones: 0, indexRate: 0.8,
  };
  pipe.reset('A');
  return { pipe, settings, outputs };
}

test('변환 결과만 전달하고 첫 조각과 다음 조각이 모두 0.5초', async () => {
  const { pipe, settings, outputs } = setup(async () => new Float32Array(21600));
  await pipe.push(packet, settings);
  await pipe.push({ ...packet, seq: 1 }, settings);
  assert.equal(outputs.length, 2);
  for (const pcm of outputs) assert.deepEqual(Buffer.from(pcm), Buffer.alloc(48000));
});

test('통화 종료 후 이전 처리 결과와 입력 폐기', async () => {
  let finish!: (x: Float32Array) => void;
  const { pipe, settings, outputs } = setup(() => new Promise(resolve => { finish = resolve; }));
  const job = pipe.push(packet, settings);
  await Promise.resolve();
  pipe.reset('B');
  finish(new Float32Array(20000));
  await job;
  await pipe.push(packet, settings);
  assert.equal(outputs.length, 0);
});

test('변환 실패시 원음을 반환하지 않고 재선택까지 중단', async () => {
  const { pipe, settings, outputs } = setup(async () => { throw new Error('실패'); });
  await pipe.push(packet, settings);
  await pipe.push({ ...packet, seq: 1 }, settings);
  assert.deepEqual(outputs, [new Uint8Array(0)]);
});

test('순서가 잘못된 조각 거부', async () => {
  const { pipe, settings, outputs } = setup(async () => new Float32Array(21600));
  await pipe.push({ ...packet, seq: 1 }, settings);
  assert.deepEqual(outputs, [new Uint8Array(0)]);
});

test('기본 전화의 16kHz 송신 형식으로 0.5초씩 변환하고 지원하지 않는 속도는 거부', async () => {
  const { pipe, settings, outputs } = setup(async () => new Float32Array(24000).fill(0.15));
  for (let seq = 0; seq < 3; seq++) await pipe.push({ ...packet, seq, rate: 16000 }, settings);
  for (const pcm of outputs) {
    const data = Buffer.from(pcm);
    assert.equal(data.length, 16000);
    assert.ok(data.readInt16LE(12000) > 0);
  }
  await pipe.push({ ...packet, seq: 3, rate: 22050 }, settings);
  assert.equal(outputs[3].length, 0);
});


test('계산이 밀리면 조각을 무음으로 건너뛰어 따라잡고, 변환기는 그대로 이어 감', async () => {
  let calls = 0;
  const { pipe, settings, outputs } = setup(async () => { calls++; await new Promise(r => setTimeout(r, 20)); return new Float32Array(21600); });
  const jobs = [0, 1, 2, 3, 4, 5, 6].map(seq => pipe.push({ ...packet, seq }, settings));
  await Promise.all(jobs);
  assert.equal(outputs.length, 7);
  for (const pcm of outputs) assert.equal(Buffer.from(pcm).length, 48000);
  assert.ok(calls < 7, `건너뛴 조각이 없음 (${calls})`);
  // 다음 조각은 새 변환기 없이 그대로 변환 (첫 조각처럼 다시 시작하지 않음)
  await pipe.push({ ...packet, seq: 7 }, settings);
  assert.equal(outputs.length, 8);
  assert.notEqual(outputs[7].length, 0);
});

test('긴 조각(0.75초·1초): 통화 쪽에는 계속 0.5초씩 보내고, 처음 0.5초 무음 뒤로 변환 소리가 이어짐', async () => {
  for (const chunk of [75, 100]) {
    let calls = 0;
    // 엔진 출력: 요청한 길이(tail)만큼 0.5 값으로 채움 (40kHz, 10ms = 400샘플)
    const { pipe, settings, outputs } = setup(async () => new Float32Array(0));
    settings.engine = { sr: 40000, outHop: 400, convert: async (_w: Float32Array, o: { tailFrames: number }) => { calls++; return new Float32Array(o.tailFrames * 400).fill(0.5); } } as unknown as VoiceEngine;
    settings.chunk = chunk;
    const loud = Buffer.from(new Int16Array(8000).fill(8000).buffer).toString('base64');
    for (let seq = 0; seq < 12; seq++) await pipe.push({ key: 'A', seq, pcm: loud }, settings);
    assert.equal(outputs.length, 12);
    for (const pcm of outputs) assert.equal(Buffer.from(pcm).length, 48000);
    const level = (pcm: Uint8Array) => { const a = new Int16Array(Buffer.from(pcm).buffer.slice(0)); return Math.max(...a.map(Math.abs)); };
    assert.equal(level(outputs[0]), 0, '처음 0.5초는 무음');
    for (let i = 3; i < 12; i++) assert.ok(level(outputs[i]) > 1000, `${chunk}: ${i}번째 조각에 소리`);
    assert.ok(calls <= Math.ceil(12 * 50 / chunk), `${chunk}: 계산 횟수 ${calls}`);
  }
});

test('계산이 느려져도 닮은 정도 설정을 그대로 씀', async () => {
  const realNow = Date.now;
  let clock = 1e6;
  Date.now = () => clock;
  try {
    for (const chunk of [50, 75]) {
      const rates: (number | undefined)[] = [];
      const pipe = new CallPipe(() => {});
      const engine = {
        sr: 40000, outHop: 400,
        convert: async (_: Float32Array, o: { tailFrames: number; indexRate?: number }) => {
          rates.push(o.indexRate);
          clock += rates.length === 3 ? 1200 : 700;
          return new Float32Array(o.tailFrames * 400);
        },
      } as unknown as VoiceEngine;
      pipe.reset('A');
      const pcm = Buffer.from(new Int16Array(8000).fill(3000).buffer).toString('base64');
      for (let seq = 0; seq < 12; seq++) await pipe.push({ key: 'A', seq, pcm }, { engine, tone: DEFAULT_TONE, profile: null, semitones: 0, indexRate: 0.8, chunk });
      assert.ok(rates.length >= 8);
      assert.ok(rates.every((r) => r === 0.8), `${chunk}: ${rates}`);
    }
  } finally { Date.now = realNow; }
});

test('성능 힌트: 실제로 변환한 조각만 알리고, 상태를 기록에 남기며, 실패해도 소리는 그대로 나감', async () => {
  const { callLogText, setPerfHint } = await import('../src/voice/callLog');
  const loud = Buffer.from(new Int16Array(8000).fill(8000).buffer).toString('base64');
  const go = async () => {
    const { pipe, settings, outputs } = setup(async () => new Float32Array(0));
    let converts = 0;
    const engine: any = { sr: 40000, outHop: 400, lastTiming: { vec: 0, index: 0, mine: 0, pitch: 0, voice: 0 } };
    engine.convert = async (_: Float32Array, o: { tailFrames: number }) => { converts++; engine.lastTiming = { vec: 5, index: 0, mine: 0, pitch: 0, voice: 0 }; return new Float32Array(o.tailFrames * 400); };
    settings.engine = engine; settings.chunk = 75;
    for (let seq = 0; seq < 9; seq++) await pipe.push({ key: 'A', seq, pcm: loud }, settings);
    assert.ok(outputs.every((o) => o.length === 48000));
    return converts;
  };
  try {
    const blocks: number[] = [];
    setPerfHint((block) => { blocks.push(block); return 'on3'; });
    const converts = await go();
    assert.ok(converts > 0 && converts < 9);
    assert.deepEqual(blocks, new Array(converts).fill(750));
    assert.match(callLogText(), / hint=on3$/m);
    setPerfHint(() => { throw new Error('x'); });
    await go();
    assert.match(callLogText(), / hint=err$/m);
  } finally { setPerfHint(null); }
});
