import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CallPipe, type CallSettings } from '../src/voice/callPipe';
import type { VoiceEngine } from '../src/voice/engine';
import { DEFAULT_TONE } from '../src/voice/timbre';

const packet = { key: 'A', seq: 0, pcm: Buffer.alloc(16000, 4).toString('base64') };
function setup(convert: () => Promise<Float32Array>) {
  const outputs: string[] = [];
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
  for (const pcm of outputs) assert.deepEqual(Buffer.from(pcm, 'base64'), Buffer.alloc(48000));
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
  assert.deepEqual(outputs, ['']);
});

test('순서가 잘못된 조각 거부', async () => {
  const { pipe, settings, outputs } = setup(async () => new Float32Array(21600));
  await pipe.push({ ...packet, seq: 1 }, settings);
  assert.deepEqual(outputs, ['']);
});
