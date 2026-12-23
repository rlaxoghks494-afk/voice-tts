import { test } from 'node:test';
import assert from 'node:assert/strict';

import { concat } from '../src/voice/dsp';
import { SpeakerPlayback, SpeakerTurn } from '../src/voice/speaker';
import { StreamProcessor } from '../src/voice/stream';

const frame = (value = 0) => new Float32Array(1600).fill(value);

test('스피커에서 10초 연속 발화와 0.5초 미만의 마지막 음절을 모두 보존', async () => {
  for (const count of [1, 3, 10, 100, 103, 600]) {
    const turn = new SpeakerTurn();
    const proc = new StreamProcessor(async (x, tail) => x.slice(-tail * 160), 160,
      { blockFrames: 50, contextFrames: 50, silenceRms: 0 });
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

test('스피커 재생 종료와 방 울림 동안만 입력을 막고, 오래된 종료 알림은 무시', () => {
  const gate = new SpeakerPlayback();
  assert.equal(gate.blocked(0), false);
  gate.begin('2', 12);
  gate.ended('1', 2);
  assert.ok(gate.blocked(11.8));
  gate.ended('2', 12);
  assert.ok(gate.blocked(12.2));
  assert.ok(!gate.blocked(12.31));
  gate.begin('3', 15);
  assert.ok(!gate.blocked(15.7));
  gate.ended('3', 15.8);
  assert.ok(!gate.blocked(15.9));
});

test('큰 발화 뒤 작은 배경음이 이어져도 끝을 감지하고 다음 발화를 받는다', () => {
  const turn = new SpeakerTurn();
  turn.push(frame(0.1));
  for (let i = 0; i < 11; i++) assert.equal(turn.push(frame(0.006)), null);
  assert.equal(turn.push(frame(0.006))?.finish, true);
  assert.equal(turn.push(frame(0.006)), null);
  assert.ok(turn.push(frame(0.02)));
});
