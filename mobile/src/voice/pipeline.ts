// 앱의 TTS·파일 변환과 가상 폰 자동 테스트가 똑같이 쓰는 변환 → 저장 경로.
import { File, Paths } from 'expo-file-system';

import { normalize } from './dsp';
import type { VoiceEngine } from './engine';
import { convertLong } from './stream';
import { bandPower, Brightness, DEFAULT_TONE, EqMatcher, pitchStats, type Tone, type VoiceProfile } from './timbre';
import { encodeWav } from './wav';

export function rms(x: Float32Array): number {
  let s = 0;
  for (let i = 0; i < x.length; i++) s += x[i] * x[i];
  return x.length ? Math.sqrt(s / x.length) : 0;
}

/** 숫자가 아닌 값(NaN, 무한대)을 0으로 바꿉니다. 하나라도 있으면 저장된 소리 전체가 무음이 됩니다. */
export function sanitize(x: Float32Array): Float32Array {
  for (let i = 0; i < x.length; i++) if (!Number.isFinite(x[i])) x[i] = 0;
  return x;
}

/** 학습 도구처럼 입력 크기를 맞춥니다 (아주 큰 0.1%를 빼고 가장 큰 값이 0.95가 되게) */
export function normalizeInput(x: Float32Array): Float32Array {
  const a = Float32Array.from(x, Math.abs).sort();
  const q = a[Math.min(a.length - 1, Math.floor(a.length * 0.999))];
  if (!(q > 1e-4)) return x;
  const g = 0.95 / q;
  return Float32Array.from(x, (v) => Math.max(-1, Math.min(1, v * g)));
}

/** 녹음에서 내 목소리 특징을 잽니다. 이전 값이 있으면 섞어서 점점 정확하게 */
export async function measureProfile(engine: VoiceEngine, wav16k: Float32Array, prev: VoiceProfile | null): Promise<VoiceProfile | null> {
  const x = normalizeInput(wav16k);
  const st = pitchStats(await engine.pitch(x, Math.floor(x.length / 160)));
  if (st.n < 50) return null; // 말소리가 너무 적음 (0.5초 미만)
  const { bands, frames } = bandPower(x, 16000);
  if (!frames) return null;
  const w = prev ? 0.5 : 1;
  const mix = (a: number, b: number) => (1 - w) * a + w * b;
  const mu = prev ? mix(prev.mu, st.mu) : st.mu;
  return {
    mu, sd: prev ? mix(prev.sd, st.sd) : st.sd, pitchHz: Math.round(Math.pow(2, mu)),
    bands: Array.from(bands, (v, i) => (prev?.bands?.[i] ? Math.pow(10, mix(Math.log10(prev.bands[i] + 1e-12), Math.log10(v + 1e-12))) : v)),
  };
}

export async function convertToFile(
  engine: VoiceEngine, wav16kIn: Float32Array, semitones: number, prefix: string,
  onProgress: (p: number) => void = () => {}, indexRate?: number, profile: VoiceProfile | null = null,
  tone: Tone = DEFAULT_TONE,
): Promise<{ uri: string; rms: number; samples: number }> {
  if (rms(wav16kIn) < 1e-4) throw new Error('입력 소리가 비어 있어요 (무음).');
  const wav16k = normalizeInput(wav16kIn);
  // 누가 말하든 내 높이·억양 폭으로: 파일 전체에서 말하는 사람의 높이를 한 번 잽니다
  let source: { mu: number; sd: number } | undefined;
  if (profile) {
    const st = pitchStats(await engine.pitch(wav16k, Math.floor(wav16k.length / 160)));
    if (st.n >= 20) source = st;
  }
  const target = profile && source ? profile : undefined;
  let y = sanitize(await convertLong((w, t) => engine.convert(w, { semitones, indexRate, tailFrames: t, source, target, expression: tone.expression }), engine.outHop, wav16k, onProgress));
  if (profile?.bands?.length) {
    const eq = new EqMatcher(profile.bands, engine.sr);
    eq.observe(y);
    y = sanitize(eq.process(y));
  }
  if (tone.brightness) y = sanitize(new Brightness(engine.sr).process(y, tone.brightness));
  const level = rms(y);
  if (level < 1e-4) throw new Error('변환 결과가 무음으로 나왔어요. 모델 파일을 다시 확인해 주세요.');
  const file = new File(Paths.document, `${prefix}-${Date.now()}.wav`);
  file.create({ overwrite: true });
  file.write(encodeWav(normalize(y), engine.sr));
  return { uri: file.uri, rms: level, samples: y.length };
}

/** 유성음 구간의 음높이 중앙값 (Hz). 목소리가 거의 없으면 0 */
export async function medianPitch(engine: VoiceEngine, wav16k: Float32Array): Promise<number> {
  const f0 = await engine.pitch(wav16k, Math.floor(wav16k.length / 160));
  const v = [...f0].filter((a) => a > 0).sort((a, b) => a - b);
  return v.length >= 20 ? v[v.length >> 1] : 0;
}

export { pitchMatchSemitones } from './pitchmatch';
