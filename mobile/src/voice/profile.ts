import { FRAME_HOP, SR_16K } from './dsp';
import type { PitchReader, VoiceEngine } from './engine';
import { bandPower, pitchStats, type VoiceProfile } from './timbre';

/** 학습 도구처럼 입력 크기를 맞춥니다 (아주 큰 0.1%를 빼고 가장 큰 값이 0.95가 되게) */
export function normalizeInput(x: Float32Array): Float32Array {
  const a = Float32Array.from(x, Math.abs).sort();
  const q = a[Math.min(a.length - 1, Math.floor(a.length * 0.999))];
  if (!(q > 1e-4)) return x;
  const g = 0.95 / q;
  return Float32Array.from(x, (v) => Math.max(-1, Math.min(1, v * g)));
}

/** 녹음에서 내 목소리 특징을 잽니다. 이전 값이 있으면 섞어서 점점 정확하게 */
export async function measureProfile(engine: Pick<PitchReader, 'pitch'>, wav16k: Float32Array, prev: VoiceProfile | null): Promise<VoiceProfile | null> {
  const x = normalizeInput(wav16k);
  const st = pitchStats(await engine.pitch(x, Math.floor(x.length / FRAME_HOP)));
  if (st.n < 50) return null; // 말소리가 너무 적음 (0.5초 미만)
  const { bands, frames } = bandPower(x, SR_16K);
  if (!frames) return null;
  const w = prev ? 0.5 : 1;
  const mix = (a: number, b: number) => (1 - w) * a + w * b;
  const mu = prev ? mix(prev.mu, st.mu) : st.mu;
  return {
    mu, sd: prev ? mix(prev.sd, st.sd) : st.sd, pitchHz: Math.round(Math.pow(2, mu)),
    bands: Array.from(bands, (v, i) => (prev?.bands?.[i] ? Math.pow(10, mix(Math.log10(prev.bands[i] + 1e-12), Math.log10(v + 1e-12))) : v)),
  };
}

/** 긴 녹음 파일 전체(최대 5분)를 20초씩 나눠 재고, 말소리가 있는 구간을 모두 고르게 평균합니다.
 *  예전엔 첫 구간 하나만 봐서, 녹음하기로 여러 번 쌓은 것보다 덜 자연스러웠습니다. */
export async function profileFromFile(reader: Pick<PitchReader, 'pitch'>, samples: Float32Array): Promise<VoiceProfile | null> {
  const windowSize = 20 * SR_16K;
  const found: VoiceProfile[] = [];
  // 경계에서 짧은 발화가 잘리지 않도록 1초씩 겹쳐 봅니다.
  for (let start = 0; start < samples.length && found.length < 15; start += windowSize - SR_16K) {
    const part = samples.subarray(start, start + windowSize);
    if (part.length < SR_16K / 2) break;
    let peak = 0;
    for (const sample of part) {
      if (!Number.isFinite(sample)) throw new Error('녹음 파일에 손상된 소리 데이터가 있어요.');
      peak = Math.max(peak, Math.abs(sample));
    }
    if (peak > 1e-4) {
      // 등록은 선택한 파일만 기준으로 합니다. 기존 프로필과 자동으로 섞지 않습니다.
      const p = await measureProfile(reader, part, null);
      if (p && Number.isFinite(p.pitchHz) && Number.isFinite(p.sd) &&
          p.bands.every(Number.isFinite) && p.bands.some((v) => v > 0)) found.push(p);
    }
    if (start + windowSize >= samples.length) break;
  }
  if (!found.length) return null;
  if (found.length === 1) return found[0];
  const k = found.length;
  const mu = found.reduce((a, p) => a + p.mu, 0) / k;
  return {
    mu, sd: found.reduce((a, p) => a + p.sd, 0) / k, pitchHz: Math.round(Math.pow(2, mu)),
    bands: found[0].bands.map((_, i) => Math.pow(10, found.reduce((a, p) => a + Math.log10(p.bands[i] + 1e-12), 0) / k)),
  };
}

/** 등록 녹음(앞 8초)을 이 모델로 한 번에 변환해서 결과 음색을 잽니다.
 *  실시간·통화는 이 값으로 음색 맞추기를 고정합니다 (조각마다 다시 맞추면 앞에 한 말 때문에 다음 말 음색이 바뀜, 12-30) */
export async function measureOutBands(engine: Pick<VoiceEngine, 'convert' | 'sr'>, samples: Float32Array, profile: VoiceProfile): Promise<number[] | null> {
  const x = normalizeInput(samples.subarray(0, Math.min(samples.length, 8 * SR_16K)));
  if (x.length < SR_16K) return null;
  const y = await engine.convert(x, { target: profile });
  const { bands, frames } = bandPower(y, engine.sr);
  if (!frames || !bands.some((v) => v > 0)) return null;
  return Array.from(bands);
}
