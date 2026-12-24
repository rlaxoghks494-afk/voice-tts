// 폰 안에서 내 목소리로 바꾸는 엔진. modules/ort-lite(폰)와 onnxruntime-node(테스트)에서 똑같이 돕니다.
import { mapPitch, pitchStats } from './timbre';
import { alignF0, repairSubharmonics, f0ToCoarse, F0_MAX, F0_MIN, FRAME_HOP, repeatFrames, smoothF0, SWIFT_HOP } from './dsp';

export type VoiceMeta = { name: string; sr: number; version?: string; embedder?: string; epoch?: number; format?: number };

// onnxruntime-common 의 필요한 부분만
type TensorLike = { data: unknown; dims: readonly number[] };
export interface SessionLike {
  run(feeds: Record<string, any>): Promise<Record<string, TensorLike>>;
}
export type TensorCtor = new (type: any, data: any, dims: readonly number[]) => any;

export const DEFAULT_INDEX_RATE = 0.8; // 높을수록 누가 말해도 내 목소리 색에 가깝게

/** 실시간 조각 사이 음높이를 이어 줍니다. 짧은 조각에서는 음높이가 한 옥타브(또는 1/3) 낮게
 *  잡히는 일이 잦아서, 앞 조각들의 평균 높이와 비교해 그런 조각을 원래 높이로 되돌립니다. */
const HIST = 1000; // 10초 분량의 유성음 프레임

/** RVC 기본값과 같은 자음 보호 세기 */
export const DEFAULT_PROTECT = 0.33;

export class PitchTracker {
  private ref = 0; // 최근 유성음 음높이 (로그2, 지수 평균)

  fix(f0: Float32Array, from = 0): void {
    const v: number[] = [];
    for (let i = from; i < f0.length; i++) if (f0[i] > 0) v.push(Math.log2(f0[i]));
    if (v.length < 5) return;
    v.sort((a, b) => a - b);
    let med = v[v.length >> 1];
    if (this.ref) {
      for (const k of [1, Math.log2(3)]) {        // 한 옥타브 / 1/3 아래로 떨어진 경우
        if (Math.abs(this.ref - med - k) < 1 / 6) {
          const m = Math.pow(2, k);
          for (let i = 0; i < f0.length; i++) f0[i] *= m;
          med += k;
          break;
        }
      }
      if (Math.abs(med - this.ref - 1) < 1 / 6) {  // 한 옥타브 위로 튄 경우
        for (let i = 0; i < f0.length; i++) f0[i] /= 2;
        med -= 1;
      }
    }
    this.ref = this.ref ? 0.8 * this.ref + 0.2 * med : med;
    // 말하는 사람의 평균 높이·억양 폭: 조각 하나(0.3~0.5초)로 재면 억양 폭이 너무 작게 나와서
    // 억양이 두 배로 과장됐습니다. 최근 10초의 유성음을 모아서 잽니다.
    for (let i = from; i < f0.length; i++) {
      if (f0[i] > 0) {
        this.hist[this.hn % HIST] = Math.log2(f0[i]);
        this.hn++;
      }
    }
    const n = Math.min(this.hn, HIST);
    if (n >= 30) {
      const st = pitchStats(Array.from(this.hist.subarray(0, n), (x) => Math.pow(2, x)));
      this.mu = st.mu;
      // 2초 이상 모이기 전에는 억양 폭을 건드리지 않음 (높이만 옮김)
      this.sd = n >= 200 ? st.sd : 0;
    }
  }

  private hist = new Float32Array(HIST);
  private hn = 0;
  mu = 0;
  sd = 0;

  /** 처음부터 '내 목소리' 기준으로 시작합니다. 통화·실시간은 보통 내가 말하므로, 말소리가
   *  모이기 전 첫 몇 초 동안 높이·억양을 잘못 옮겨 목소리가 뭉개지던 문제를 막습니다.
   *  실제 말소리가 들어오면 10초에 걸쳐 자연스럽게 바뀝니다. */
  seed(p: { mu: number; sd: number } | null | undefined) {
    if (!p || !(p.mu > 0)) return;
    const z = [-1.5, -1, -0.6, -0.3, 0, 0.3, 0.6, 1, 1.5, 0];
    const n = 200;
    for (let i = 0; i < n; i++) this.hist[i] = p.mu + (p.sd || 0) * z[i % z.length];
    this.hn = n;
    this.ref = p.mu;
    this.mu = p.mu;
    this.sd = p.sd || 0;
  }

  /** 지금까지 들은 말소리의 평소 높이 (Hz). 아직 모르면 0 */
  get level() { return this.ref ? Math.pow(2, this.ref) : 0; }
}

export type ConvertOptions = {
  /** 글 읽기 전용. 파일 전체에서 이미 말끝과 억양 폭을 조절한 음높이. */
  reading?: { pitch: Float32Array; start: number };
  semitones?: number;
  /** 뒤쪽 이 개수의 프레임(10ms)만 만들어 계산을 줄입니다 (실시간용) */
  tailFrames?: number;
  /** 0~1: 내 녹음에서 찾은 소리 조각을 얼마나 섞을지 (index.onnx가 있을 때) */
  indexRate?: number;
  /** 실시간: 조각 사이 음높이 이어 주기 */
  pitchTracker?: PitchTracker;
  /** 내 목소리의 높이·억양 폭. 누가 말하든 여기에 맞춥니다 */
  target?: { mu: number; sd: number };
  /** 파일 전체에서 잰 말하는 사람의 높이·억양 폭 (없으면 pitchTracker 값을 씀) */
  source?: { mu: number; sd: number };
  /** 억양 크기 배율 (1 = 그대로, 0.5 = 밋밋하게, 1.5 = 크게) */
  expression?: number;
  /** 자음 보호 (0~0.5, 낮을수록 무성 자음을 원래대로). 0.5 = 끔 */
  protect?: number;
};

export function stylePitch(f0: Float32Array, opts: ConvertOptions) {
  const src = opts.source ?? (opts.pitchTracker?.mu ? { mu: opts.pitchTracker.mu, sd: opts.pitchTracker.sd } : null);
  if (opts.target && src) mapPitch(f0, src, opts.target);
  const ex = opts.expression ?? 1;
  if (ex !== 1) {
    // 억양 크기: 평소 높이를 중심으로 오르내림을 키우거나 줄입니다
    const center = opts.target && src ? opts.target.mu : src?.mu ?? pitchStats(f0).mu;
    if (center) for (let i = 0; i < f0.length; i++) if (f0[i] > 0) f0[i] = Math.pow(2, center + (Math.log2(f0[i]) - center) * ex);
  }
}

/** 녹음 파일을 등록할 때는 음성 변환 모델 없이 음높이만 분석할 수 있습니다. */
export class PitchReader {
  /** f0Hop: 음높이 모델의 프레임 간격 (SWIFT 256, FCPE 160) */
  constructor(protected Tensor: TensorCtor, private f0: SessionLike, readonly f0Hop = SWIFT_HOP) {}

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
      const end = Math.min(wav16k.length, (i + 1) * this.f0Hop);
      for (let j = i * this.f0Hop; j < end; j++) peak = Math.max(peak, Math.abs(wav16k[j]));
      if (peak < 1e-3) conf[i] = 0;
    }
    // 반 옥타브 내려가는 실수 고치기는 SWIFT에만 필요합니다 (FCPE는 그런 실수가 거의 없음)
    const fixed = this.f0Hop === SWIFT_HOP ? repairSubharmonics(pitch, conf) : { pitch, confidence: conf };
    const f0 = alignF0(fixed.pitch, fixed.confidence, nFrames, undefined, this.f0Hop);
    if (semitones) {
      const k = Math.pow(2, semitones / 12);
      for (let i = 0; i < f0.length; i++) f0[i] *= k;
    }
    return f0;
  }
}

export class VoiceEngine extends PitchReader {
  /** 출력 1프레임(10ms)당 샘플 수 */
  readonly outHop: number;

  constructor(
    Tensor: TensorCtor,
    private vec: SessionLike,
    f0: SessionLike,
    private voice: SessionLike,
    readonly meta: VoiceMeta,
    private index: SessionLike | null = null,
    f0Hop = SWIFT_HOP,
  ) {
    super(Tensor, f0, f0Hop);
    this.outHop = meta.sr / 100;
  }

  get sr() { return this.meta.sr; }

  get hasIndex() { return !!this.index; }

    /** 16kHz 모노 → 내 목소리 (this.sr). tailFrames를 주면 뒤쪽 그만큼만 돌려줍니다. */
  async convert(wav16k: Float32Array, opts: ConvertOptions = {}): Promise<Float32Array> {
    const T = this.Tensor;
    if (wav16k.length < FRAME_HOP * 4) return new Float32Array(0);
    // 말 분석(contentvec)과 음높이 재기(SWIFT)는 서로 상관없어서 동시에 돌립니다 (블록 처리 시간 단축)
    // 음높이는 시간 기준(10ms)으로 맞추므로 넉넉히 재 두고, 말 분석 길이에 맞춰 자릅니다
    const t2 = Math.ceil(wav16k.length / FRAME_HOP) + 2;
    const pitchJob = opts.reading ? null : this.pitch(wav16k, t2, 0);
    pitchJob?.catch(() => {}); // 말 분석이 먼저 실패해도 처리 안 된 거부가 남지 않게
    const vecOut = (await this.vec.run({ audio: new T('float32', wav16k, [1, wav16k.length]) })).feats;
    const [, t50, c] = vecOut.dims;
    let feats50 = vecOut.data as Float32Array;
    const orig50 = feats50;
    const indexRate = opts.indexRate ?? DEFAULT_INDEX_RATE;
    if (this.index && indexRate > 0) {
      // 내 녹음에서 가장 가까운 소리 조각을 섞어 더 닮게 (Applio index_rate와 같음)
      // 실시간은 뒤쪽(새로 내보낼 부분)만 섞습니다. 인덱스 계산(프레임 × 1만 묶음)이 무거워서
      // 앞쪽 문맥까지 섞으면 폰이 0.5초 안에 못 끝내 끊겼습니다.
      const tail50 = opts.tailFrames ? Math.min(t50, Math.ceil(opts.tailFrames / 2) + 3) : t50;
      const from = t50 - tail50;
      const mixed = await this.index.run({
        feats: new T('float32', feats50.slice(from * c), [1, tail50, c]),
        rate: new T('float32', new Float32Array([indexRate]), [1]),
      });
      const out = from ? Float32Array.from(feats50) : new Float32Array(t50 * c);
      out.set(mixed.mixed.data as Float32Array, from * c);
      feats50 = out;
    }
    const feats = repeatFrames(feats50, t50, c);
    const t = t50 * 2;
    const f0 = opts.reading ? new Float32Array(t) : fitLength(await pitchJob!, t);
    if (opts.reading) {
      const { pitch, start } = opts.reading;
      f0.set(pitch.subarray(start, start + t));
    }
    const tail = Math.min(t, opts.tailFrames ?? t);
    if (opts.pitchTracker) f0.set(smoothF0(f0)); // 실시간: 프레임마다 흔들리는 음높이 다듬기
    opts.pitchTracker?.fix(f0, t - tail);
    if (!opts.reading) stylePitch(f0, opts);
    if (opts.semitones) {
      const k = Math.pow(2, opts.semitones / 12);
      for (let i = 0; i < f0.length; i++) f0[i] *= k;
    }
    // 자음 보호 (Applio/RVC의 protect): 인덱스로 섞은 소리 조각은 ㅅ·ㅊ·ㅎ 같은 무성 자음을
    // 뭉개뜨립니다. 음높이가 없는(무성) 프레임은 원래 말 분석 결과를 더 많이 씁니다.
    const protect = opts.protect ?? DEFAULT_PROTECT;
    if (feats50 !== orig50 && protect < 0.5) {
      for (let i = 0; i < t; i++) {
        if (f0[i] > 0) continue;
        const src = (i >> 1) * c, dst = i * c;
        for (let k = 0; k < c; k++) feats[dst + k] = feats[dst + k] * protect + orig50[src + k] * (1 - protect);
      }
    }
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

/** 음높이 배열을 정확히 n 프레임으로 맞춥니다 (말 분석 결과 길이와 1~2프레임 다를 수 있음) */
export function fitLength(x: Float32Array, n: number): Float32Array {
  if (x.length === n) return x;
  const y = new Float32Array(n);
  y.set(x.subarray(0, n));
  if (x.length && x.length < n) y.fill(x[x.length - 1], x.length);
  return y;
}
