import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EqMatcher, BAND_EDGES, bandPower, setEqNative } from '../src/voice/timbre';

test('완전 무음에서 계산 생략, 직전 필터 꼬리와 미세 신호는 유지', () => {
  const target = BAND_EDGES.slice(1).map((_, i) => i + 1);
  const eq = new EqMatcher(target, 40000);
  eq.fix(target.map(() => 1));
  let bands = 0, calls = 0;
  setEqNative({
    eqBands(x, sr, nfft, edges, output) {
      bands++;
      const v = bandPower(x, sr, nfft);
      output.set(v.bands);
      return v.frames;
    },
    eqFilter(h, x, out) {
      calls++;
      for (let i = 0; i < out.length; i++) {
        let s = 0;
        for (let j = 0; j < h.length; j++) s += h[j] * x[i + h.length - 1 - j];
        out[i] = s;
      }
    },
  });
  try {
    const quiet = new Float32Array(30000);
    const impulse = quiet.slice();
    impulse[impulse.length - 1] = 0.2;
    assert.deepEqual(eq.process(quiet), quiet);
    assert.equal(calls, 0);
    eq.process(impulse);
    const tail = eq.process(quiet);
    assert.ok(tail.slice(0, 128).some(v => v !== 0));
    assert.ok(tail.slice(128).every(v => v === 0));
    assert.deepEqual(eq.process(quiet), quiet);
    assert.equal(calls, 2);
    const adaptive = new EqMatcher(target, 40000);
    adaptive.observe(quiet);
    assert.equal(bands, 0);
    const tiny = quiet.slice();
    tiny[100] = 1e-9;
    assert.ok(eq.process(tiny).some(v => v !== 0));
    adaptive.observe(tiny);
    assert.equal(bands, 1);
    assert.equal(calls, 3);
  } finally { setEqNative(null); }
});
