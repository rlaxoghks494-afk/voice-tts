// 앱의 TTS·파일 변환과 가상 폰 자동 테스트가 똑같이 쓰는 변환 → 저장 경로.
import { Directory, File, Paths } from 'expo-file-system';

import { normalize } from './dsp';
import { stylePitch, type VoiceEngine } from './engine';
import { readingPitch, shapeEndings, applyAccents, type Accent, type Ending } from './reading';
import { convertLong } from './stream';
import { normalizeInput } from './profile';
import { Brightness, DEFAULT_TONE, EqMatcher, pitchStats, type Tone, type VoiceProfile } from './timbre';
import { encodeWav } from './wav';

export { measureProfile, normalizeInput } from './profile';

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
  engine: VoiceEngine, wav16kIn: Float32Array, semitones: number, prefix: string,
  onProgress: (p: number) => void = () => {}, indexRate?: number, profile: VoiceProfile | null = null,
  tone: Tone = DEFAULT_TONE, endings: Ending[] = [],
): Promise<{ uri: string; rms: number; samples: number }> {
  if (rms(wav16kIn) < 1e-4) throw new Error('입력 소리가 비어 있어요 (무음).');
  const wav16k = normalizeInput(wav16kIn);
  // 누가 말하든 내 높이·억양 폭으로: 파일 전체에서 말하는 사람의 높이를 한 번 잽니다
  const pitch = endings.length ? await readingPitch(engine, wav16k) : null;
  let source: { mu: number; sd: number } | undefined;
  if (profile) {
    const st = pitchStats(pitch ?? await engine.pitch(wav16k, Math.floor(wav16k.length / 160)));
    if (st.n >= 20) source = st;
  }
  const target = profile && source ? profile : undefined;
  const options = { semitones, indexRate, source, target, expression: tone.expression, steady: false }; // TTS에선 떨림 줄이기 안 씀: 폰 TTS 목소리는 원래 안 떨리고 억양만 밋밋해짐 (12-30 하린님)
  let accents: Accent[] = [];
  if (pitch) {
    stylePitch(pitch, options);
    accents = shapeEndings(pitch, endings, tone.expression);
  }
  let y = sanitize(await convertLong((w, t, start) => engine.convert(w, {
    ...options, tailFrames: t, reading: pitch ? { pitch, start } : undefined,
  }), engine.outHop, wav16k, onProgress));
  if (profile?.bands?.length) {
    const eq = new EqMatcher(profile.bands, engine.sr);
    eq.observe(y);
    y = sanitize(eq.process(y));
  }
  if (tone.brightness) y = sanitize(new Brightness(engine.sr).process(y, tone.brightness));
  if (accents.length) applyAccents(y, accents, engine.sr);
  const level = rms(y);
  if (level < 1e-4) throw new Error('변환 결과가 무음으로 나왔어요. 모델 파일을 다시 확인해 주세요.');
  const file = new File(Paths.document, `${prefix}-${Date.now()}.wav`);
  file.create({ overwrite: true });
  file.write(encodeWav(normalize(y), engine.sr));
  // 앱 안 듣기용 파일은 마지막 것 하나만 (쌓이지 않게). 같은 이름을 다시 쓰면 플레이어가 새 소리를 못 읽어서 새 이름 + 예전 것 지우기
  try {
    const re = new RegExp(`^${prefix.replace(/[^\w-]/g, '')}-\\d+\\.wav$`);
    for (const item of new Directory(Paths.document).list()) {
      if (item instanceof File && re.test(item.name) && item.uri !== file.uri) { try { item.delete(); } catch {} }
    }
  } catch { /* 못 지워도 듣기에는 문제없음 */ }
  return { uri: file.uri, rms: level, samples: y.length };
}

/** 유성음 구간의 음높이 중앙값 (Hz). 목소리가 거의 없으면 0 */
export async function medianPitch(engine: VoiceEngine, wav16k: Float32Array): Promise<number> {
  const f0 = await engine.pitch(wav16k, Math.floor(wav16k.length / 160));
  const v = [...f0].filter((a) => a > 0).sort((a, b) => a - b);
  return v.length >= 20 ? v[v.length >> 1] : 0;
}

export { pitchMatchSemitones } from './pitchmatch';
