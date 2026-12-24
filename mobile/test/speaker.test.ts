import { test } from 'node:test';
import assert from 'node:assert/strict';

import { concat } from '../src/voice/dsp';
import { SpeakerPlayback, ECHO_GUARD_MS, SpeakerTurn } from '../src/voice/speaker';
import { StreamProcessor } from '../src/voice/stream';

const frame = (value = 0) => new Float32Array(1600).fill(value);

test('스피커에서 10초 연속 발화와 0.5초 미만의 마지막 음절을 모두 보존', async () => {
  for (const count of [1, 3, 10, 100, 103, 600]) {
    const turn = new SpeakerTurn();
    const proc = new StreamProcessor(async (x, tail) => x.slice(-tail * 160), 160,
      { blockFrames: 50, contextFrames: 50, silenceRms: 0, stableJoin: true });
    const output: Float32Array[] = [];
    for (let i = 0; i < count + 12; i++) {
      const packet = turn.push(frame(i < count ? 0.1 : 0));
      assert.equal(!!packet?.finish, i === count + 11);
      if (!packet) continue;
      output.push(...await proc.feed(packet.audio));
      if (packet.finish) output.push(...await proc.flush());
    }
    const audio = concat(output);
    assert.equal(audio.length, (count + 2) * 1600);
    assert.ok(audio.subarray(0, count * 1600).every(x => Math.abs(x - 0.1) < 1e-5));
    assert.ok(audio.subarray(count * 1600).every(x => x === 0));
    assert.equal(turn.active, false);
  }
});

test('약한 첫소리와 말끝, 1.1초 숨 고르기를 보존하고 대기 중에는 재생하지 않음', () => {
  const turn = new SpeakerTurn();
  for (let i = 0; i < 60; i++) assert.equal(turn.push(frame()), null);
  assert.equal(turn.push(frame(0.002)), null);
  const start = turn.push(frame(0.04))!;
  assert.ok(start.audio[1600] > 0);
  for (let i = 0; i < 11; i++) assert.equal(turn.push(frame()), null);
  assert.equal(turn.push(frame(0.02))!.audio.length, 12 * 1600);
  for (let i = 0; i < 11; i++) assert.equal(turn.push(frame(0.001)), null);
  const end = turn.push(frame())!;
  assert.equal(end.finish, true);
  assert.ok(end.audio[0] > 0 && end.audio.length === 3200);
  assert.equal(turn.push(frame(0.1))!.audio.length, 1600);
});

test('재생 전에 녹음을 멈추고 마지막 버퍼가 끝난 뒤에만 다시 연다', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const gate = new SpeakerPlayback();
  let paused = false;
  const recorder = {
    async pause() { paused = true; }, async resume() { paused = false; },
    isPaused: () => paused, isRecording: () => !paused,
  };
  const job = gate.play(recorder, () => {
    assert.ok(paused);
    return { last: '2', duration: 10 };
  });
  await Promise.resolve();
  gate.ended('1', true);
  gate.ended('2', false);
  t.mock.timers.tick(12000);
  assert.ok(paused && gate.blocked);
  gate.ended('2', true);
  t.mock.timers.tick(799);
  assert.ok(paused && gate.blocked);
  t.mock.timers.tick(1);
  for (let i = 0; i < 10; i++) await Promise.resolve();
  // 녹음은 다시 켰지만, 잔향을 버리는 동안은 입력을 막아 둔다
  assert.ok(!paused && gate.blocked);
  t.mock.timers.tick(ECHO_GUARD_MS);
  await job;
  assert.ok(!paused && !gate.blocked);
  const lost = gate.play(recorder, () => ({ last: '3', duration: 1 }));
  await Promise.resolve();
  t.mock.timers.tick(5001);
  await assert.rejects(lost, /종료/);
  assert.ok(paused);
  gate.stop();
});

test('재생 도중 정지하면 늦은 종료 알림이 와도 녹음을 재개하지 않는다', async () => {
  const gate = new SpeakerPlayback();
  const job = gate.play({
    async pause() {}, async resume() { assert.fail(); },
    isPaused: () => true, isRecording: () => false,
  }, () => ({ last: '1', duration: 5 }));
  await Promise.resolve();
  gate.stop();
  gate.ended('1', true);
  await job;
});

test('실시간 변환 경계에서 위상이 반대인 음과 끝의 무성음 오류를 보정한다', async () => {
  let sign = 1;
  const proc = new StreamProcessor(async (input, tail) => {
    const out = input.slice(-tail * 160).map(x => sign * x);
    out.fill(0, out.length - 800);
    sign *= -1;
    return out;
  }, 160, { blockFrames: 50, contextFrames: 50, stableJoin: true });
  const x = Float32Array.from({length: 48000}, (_,i) => Math.sin(i * Math.PI / 80));
  const y = concat([...await proc.feed(x), ...await proc.flush()]);
  assert.equal(x.length, y.length);
  for (let i = 480; i < y.length - 1600; i += 160) {
    const power = y.subarray(i, i+160).reduce((a, v) => a+v*v, 0)/160;
    assert.ok(power > 0.47 && power < 0.53);
  }
});

test('큰 발화 뒤 작은 배경음이 이어져도 끝을 감지하고 다음 발화를 받는다', () => {
  const turn = new SpeakerTurn();
  turn.push(frame(0.1));
  for (let i = 0; i < 11; i++) assert.equal(turn.push(frame(0.006)), null);
  assert.equal(turn.push(frame(0.006))?.finish, true);
  assert.equal(turn.push(frame(0.006)), null);
  assert.ok(turn.push(frame(0.02)));
});
