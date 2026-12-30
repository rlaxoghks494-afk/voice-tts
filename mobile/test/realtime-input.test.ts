import { test } from 'node:test';
import assert from 'node:assert/strict';
import { InputLevel, NoiseGate, concat, rms } from '../src/voice/dsp';
import { RealtimeInput } from '../src/voice/realtimeInput';
import { StreamProcessor } from '../src/voice/stream';

function signal(at: number) {
  const x = new Float32Array(11200);
  for (let i = at - 320; i < at + 1600; i++) {
    const weak = i < at;
    x[i] = (weak ? 0.005 : 0.2) * Math.sin(i * 2 * Math.PI * (weak ? 3700 : 200) / 16000);
  }
  return x;
}

test('실시간 내부 경계 6곳에서 약한 20ms 시작음 보호, 합성 시점 및 음량 조절 주기 유지', async () => {
  for (let at = 1600; at < 11200; at += 1600) {
    const x = signal(at);
    const before = new NoiseGate(3, 0.006, 0.05);
    const full = new NoiseGate(3, 0.006, 0.05).process(x);
    const level = new InputLevel(), ref = new InputLevel();
    const input = new RealtimeInput(11200);
    const expected: Float32Array[] = [], old: Float32Array[] = [];
    const actual: Float32Array[] = [];
    const stream = new StreamProcessor(async (w) => { actual.push(w); return w; }, 160, { blockFrames: 70 });
    for (let i = 0; i < x.length; i += 1600) {
      const part = x.slice(i, i + 1600);
      old.push(before.process(part));
      expected.push(ref.process(full.slice(i, i + 1600)));
      const ready = input.push(part, true, level);
      if (ready) await stream.feed(ready);
      assert.equal(actual.length, i === 9600 ? 1 : 0);
    }
    assert.deepEqual(actual[0], concat(expected));
    const onset = (y: Float32Array) => rms(y.subarray(at - 320, at));
    assert.ok(onset(full) > 15 * onset(concat(old)));
    if (at === 1600) {
      const call = new NoiseGate(3, 0.006, 0.05).process(x.slice(0, 8000));
      assert.equal(onset(full), onset(call));
      console.log('20ms RMS', { raw: onset(x), old: onset(concat(old)), call: onset(call), review: onset(actual[0]) });
    }
  }
});

test('차단 해제 시 원래 음량 처리와 동일, 전환 및 불규칙 크기에도 샘플 보존', () => {
  const input = new RealtimeInput(11200), level = new InputLevel(), ref = new InputLevel();
  const x = signal(1600);
  for (let i = 0; i < x.length; i += 1600) {
    const part = x.slice(i, i + 1600);
    assert.deepEqual(input.push(part, false, level), ref.process(part));
  }
  const parts: Float32Array[] = [];
  for (const [i, n] of [500, 1100, 0, 3700, 1500, 4400].entries()) {
    const y = input.push(new Float32Array(n), i !== 3, i < 4 ? level : ref);
    if (y) parts.push(y);
  }
  assert.deepEqual(concat(parts), new Float32Array(11200));
});
