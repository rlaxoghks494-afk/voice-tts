// 앱의 TTS·파일 변환과 가상 폰 자동 테스트가 똑같이 쓰는 변환 → 저장 경로.
import { File, Paths } from 'expo-file-system';

import { normalize } from './dsp';
import type { VoiceEngine } from './engine';
import { convertLong } from './stream';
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

export async function convertToFile(
  engine: VoiceEngine, wav16k: Float32Array, semitones: number, prefix: string,
  onProgress: (p: number) => void = () => {}, indexRate?: number,
): Promise<{ uri: string; rms: number; samples: number }> {
  if (rms(wav16k) < 1e-4) throw new Error('입력 소리가 비어 있어요 (무음).');
  const y = sanitize(await convertLong((w, t) => engine.convert(w, { semitones, indexRate, tailFrames: t }), engine.outHop, wav16k, onProgress));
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
