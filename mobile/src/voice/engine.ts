// 폰 안에서 내 목소리로 바꾸는 엔진. modules/ort-lite(폰)와 onnxruntime-node(테스트)에서 똑같이 돕니다.
import { alignF0, repairSubharmonics, f0ToCoarse, F0_MAX, F0_MIN, FRAME_HOP, repeatFrames, SWIFT_HOP } from './dsp';

export type VoiceMeta = { name: string; sr: number; version?: string; embedder?: string; epoch?: number; format?: number };

// onnxruntime-common 의 필요한 부분만
type TensorLike = { data: unknown; dims: readonly number[] };
export interface SessionLike {
  run(feeds: Record<string, any>): Promise<Record<string, TensorLike>>;
}
export type TensorCtor = new (type: any, data: any, dims: readonly number[]) => any;

export const DEFAULT_INDEX_RATE = 0.5;

export type ConvertOptions = {
  semitones?: number;
  /** 뒤쪽 이 개수의 프레임(10ms)만 만들어 계산을 줄입니다 (실시간용) */
  tailFrames?: number;
  /** 0~1: 내 녹음에서 찾은 소리 조각을 얼마나 섞을지 (index.onnx가 있을 때) */
  indexRate?: number;
};

export class VoiceEngine {
  /** 출력 1프레임(10ms)당 샘플 수 */
  readonly outHop: number;

  constructor(
    private Tensor: TensorCtor,
    private vec: SessionLike,
    private f0: SessionLike,
    private voice: SessionLike,
    readonly meta: VoiceMeta,
    private index: SessionLike | null = null,
  ) {
    this.outHop = meta.sr / 100;
  }

  get sr() { return this.meta.sr; }

  get hasIndex() { return !!this.index; }

  async pitch(wav16k: Float32Array, nFrames: number, semitones = 0): Promise<Float32Array> {
    const T = this.Tensor;
    const res = await this.f0.run({
      audio: new T('float32', wav16k, [1, wav16k.length]),
      fmin: new T('float32', new Float32Array([F0_MIN]), []),
      fmax: new T('float32', new Float32Array([F0_MAX]), []),
    });
    const pitch = res.pitch.data as Float32Array;
    const conf = Float32Array.from(res.confidence.data as Float32Array);
    // 거의 무음인 프레임은 무성음 처리
    for (let i = 0; i < conf.length; i++) {
      let peak = 0;
      const end = Math.min(wav16k.length, (i + 1) * SWIFT_HOP);
      for (let j = i * SWIFT_HOP; j < end; j++) peak = Math.max(peak, Math.abs(wav16k[j]));
      if (peak < 1e-3) conf[i] = 0;
    }
    const fixed = repairSubharmonics(pitch, conf);
    const f0 = alignF0(fixed.pitch, fixed.confidence, nFrames);
    if (semitones) {
      const k = Math.pow(2, semitones / 12);
      for (let i = 0; i < f0.length; i++) f0[i] *= k;
    }
    return f0;
  }

  /** 16kHz 모노 → 내 목소리 (this.sr). tailFrames를 주면 뒤쪽 그만큼만 돌려줍니다. */
  async convert(wav16k: Float32Array, opts: ConvertOptions = {}): Promise<Float32Array> {
    const T = this.Tensor;
    if (wav16k.length < FRAME_HOP * 4) return new Float32Array(0);
    const vecOut = (await this.vec.run({ audio: new T('float32', wav16k, [1, wav16k.length]) })).feats;
    const [, t50, c] = vecOut.dims;
    let feats50 = vecOut.data as Float32Array;
    const indexRate = opts.indexRate ?? DEFAULT_INDEX_RATE;
    if (this.index && indexRate > 0) {
      // 내 녹음에서 가장 가까운 소리 조각을 섞어 더 닮게 (Applio index_rate와 같음)
      const mixed = await this.index.run({
        feats: new T('float32', feats50, [1, t50, c]),
        rate: new T('float32', new Float32Array([indexRate]), [1]),
      });
      feats50 = mixed.mixed.data as Float32Array;
    }
    const feats = repeatFrames(feats50, t50, c);
    const t = t50 * 2;
    const f0 = await this.pitch(wav16k, t, opts.semitones ?? 0);
    const tail = Math.min(t, opts.tailFrames ?? t);
    // voice.onnx는 뒤쪽 rate 비율만 만듭니다: head = floor(t * (1 - rate))
    const rate = Math.min(1, (tail + 0.5) / t);
    const out = await this.voice.run({
      phone: new T('float32', feats, [1, t, c]),
      phone_lengths: new T('int64', BigInt64Array.from([BigInt(t)]), [1]),
      sid: new T('int64', BigInt64Array.from([0n]), [1]),
      rate: new T('float32', new Float32Array([rate]), [1]),
      pitch: new T('int64', f0ToCoarse(f0), [1, t]),
      nsff0: new T('float32', f0, [1, t]),
    });
    const audio = out.audio.data as Float32Array;
    const want = tail * this.outHop;
    return audio.length > want ? audio.slice(audio.length - want) : Float32Array.from(audio);
  }
}
