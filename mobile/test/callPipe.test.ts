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

test('기본 전화의 16kHz 송신 형식으로 0.5초씩 변환하고 지원하지 않는 속도는 거부', async () => {
  const { pipe, settings, outputs } = setup(async () => new Float32Array(24000).fill(0.15));
  for (let seq = 0; seq < 3; seq++) await pipe.push({ ...packet, seq, rate: 16000 }, settings);
  for (const pcm of outputs) {
    const data = Buffer.from(pcm, 'base64');
    assert.equal(data.length, 16000);
    assert.ok(data.readInt16LE(12000) > 0);
  }
  await pipe.push({ ...packet, seq: 3, rate: 22050 }, settings);
  assert.equal(outputs[3], '');
});

test('밀려서 건너뛴 뒤에도 변환기를 새로 만들지 않고 같은 길이로 이어 감', async () => {
  let calls = 0;
  let release!: () => void;
  let hold = true;
  const { pipe, settings, outputs } = setup(async () => {
    calls++;
    if (hold) { hold = false; await new Promise<void>((r) => { release = r; }); }
    return new Float32Array(21600).fill(0.1);
  });
  const p0 = pipe.push(packet, settings);
  await new Promise((r) => setTimeout(r, 5));
  const rest = [1, 2, 3].map((seq) => pipe.push({ ...packet, seq }, settings)); // 셋이 밀림
  release();
  await p0; await Promise.all(rest);
  await pipe.push({ ...packet, seq: 4 }, settings);
  await pipe.push({ ...packet, seq: 5 }, settings);
  assert.equal(outputs.length, 6);
  for (const pcm of outputs) assert.equal(Buffer.from(pcm, 'base64').length, 48000);
  assert.ok(!outputs.includes(''), '끊기지 않음');
  assert.ok(calls >= 3 && calls < 6, `변환 ${calls}번 (밀린 조각은 건너뜀)`);
});
