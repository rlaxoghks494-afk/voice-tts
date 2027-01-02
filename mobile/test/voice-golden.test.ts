// 목소리 고정 검사: 사용자가 괜찮다고 확인한 APK(e75508f)의 소리 처리(test/reference/voice)와
// 지금 코드의 통화 변환 결과가 똑같은지 비교합니다. 끊김·속도 개선이 목소리를 바꾸면 여기서 실패합니다.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as path from 'node:path';
import { InferenceSession, Tensor } from 'onnxruntime-node';

import { CallPipe, type CallSettings } from '../src/voice/callPipe';
import { VoiceEngine } from '../src/voice/engine';
import { DEFAULT_TONE } from '../src/voice/timbre';
import { measureProfile } from '../src/voice/profile';
import { CallPipe as RefPipe } from './reference/voice/callPipe';
import { VoiceEngine as RefEngine } from './reference/voice/engine';

const fx = path.join(__dirname, 'fixtures');
const swift = path.join(__dirname, '../assets/swift.onnx');

/** 말소리 비슷한 신호: 음높이가 180~260Hz로 오르내리는 배음 + 약한 잡음, 중간에 완전한 무음 */
function speech(seconds: number): Float32Array {
  const sr = 16000, n = seconds * sr, x = new Float32Array(n);
  let phase = 0, seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32) - 0.5;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    if (t % 2 > 1.6) continue; // 0.4초 무음
    const f0 = 220 + 40 * Math.sin(2 * Math.PI * 0.7 * t);
    phase += (2 * Math.PI * f0) / sr;
    let v = 0;
    for (let h = 1; h <= 12; h++) v += Math.sin(h * phase) / h;
    x[i] = 0.25 * v * (0.6 + 0.4 * Math.sin(2 * Math.PI * 3 * t) ** 2) + 0.004 * rnd();
  }
  return x;
}

function chunks(x: Float32Array): string[] {
  const out: string[] = [];
  for (let i = 0; i + 8000 <= x.length; i += 8000) {
    const pcm = new Int16Array(8000);
    for (let k = 0; k < 8000; k++) pcm[k] = Math.round(Math.max(-1, Math.min(1, x[i + k])) * 32767);
    out.push(Buffer.from(pcm.buffer).toString('base64'));
  }
  return out;
}

async function run(Pipe: typeof CallPipe, Engine: typeof VoiceEngine, settings: Omit<CallSettings, 'engine'>, input: string[], rate: number) {
  const open = (f: string) => InferenceSession.create(f);
  const engine = new Engine(Tensor as any, await open(path.join(fx, 'contentvec.onnx')), await open(swift),
    await open(path.join(fx, 'voice.onnx')), { name: 't', sr: 40000 }, await open(path.join(fx, 'index.onnx')));
  const outputs: string[] = [];
  const pipe = new Pipe((_k: string, _s: number, pcm: string | Uint8Array) => outputs.push(typeof pcm === 'string' ? pcm : Buffer.from(pcm).toString('base64')));
  pipe.reset('A');
  // 실제 통화처럼 한 조각씩 끝난 뒤 다음 조각 (밀림 없음)
  for (let seq = 0; seq < input.length; seq++) await pipe.push({ key: 'A', seq, pcm: input[seq], rate }, { ...settings, engine } as CallSettings);
  return outputs;
}

for (const rate of [48000, 16000]) {
  for (const withProfile of [false, true]) {
    test(`목소리 고정: 괜찮았던 APK와 통화 변환 결과가 같음 (${rate / 1000}kHz, 등록 ${withProfile ? '있음' : '없음'})`, async () => {
      const x = speech(6);
      let profile = null;
      if (withProfile) {
        const f0 = await InferenceSession.create(swift);
        const { PitchReader } = await import('../src/voice/engine');
        profile = await measureProfile(new PitchReader(Tensor as any, f0), x.subarray(0, 16000 * 4), null);
        assert.ok(profile, '등록 기준을 만들지 못함');
      }
      const settings = { tone: DEFAULT_TONE, profile, semitones: 0, indexRate: 0.5 };
      const input = chunks(x);
      const [now, ref] = [await run(CallPipe, VoiceEngine, settings, input, rate), await run(RefPipe as any, RefEngine as any, settings, input, rate)];
      assert.equal(now.length, ref.length);
      let maxDiff = 0, energy = 0;
      for (let i = 0; i < now.length; i++) {
        assert.ok(now[i] && ref[i], `조각 ${i} 비어 있음`);
        // Buffer가 공유하는 풀에서 이 패킷에 속한 0.5초만 비교한다.
        const pcm = (base64: string) => {
          const buf = Buffer.from(base64, 'base64');
          assert.equal(buf.byteLength, rate);
          return new Int16Array(buf.buffer, buf.byteOffset, buf.byteLength / 2);
        };
        const a = pcm(now[i]);
        const b = pcm(ref[i]);
        assert.equal(a.length, b.length);
        for (let k = 0; k < a.length; k++) { maxDiff = Math.max(maxDiff, Math.abs(a[k] - b[k])); energy += Math.abs(b[k]); }
      }
      assert.ok(energy > 0, '기준 출력이 무음');
      assert.ok(maxDiff <= 1, `괜찮았던 APK와 소리가 다름 (최대 차이 ${maxDiff})`);
    });
  }
}
