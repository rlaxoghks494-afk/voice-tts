// 폰 안에서 내 목소리로 바꾸는 엔진. modules/ort-lite(폰)와 onnxruntime-node(테스트)에서 똑같이 돕니다.
import { isSinging, mapPitch, pitchStats } from './timbre';
import { retrieve, type MineFeats } from './mine';
import { alignF0, repairSubharmonics, f0ToCoarse, F0_MAX, F0_MIN, FRAME_HOP, repeatFrames, smoothF0, steadyF0, foldOctaves, SWIFT_HOP } from './dsp';

export type VoiceMeta = { name: string; sr: number; version?: string; embedder?: string; epoch?: number; format?: number };

// onnxruntime-common 의 필요한 부분만
type TensorLike = { data: unknown; dims: readonly number[] };
export interface SessionLike {
  run(feeds: Record<string, any>): Promise<Record<string, TensorLike>>;
  close?(): void;
  /** 마지막 계산의 [시작, 끝] 시각(ms). 정말 겹쳐서 돌았는지 기록하는 데 씀 */
  span?: readonly number[];
}

/** 두 계산이 실제로 겹친 시간(ms) */
const overlap = (a?: readonly number[], b?: readonly number[]) =>
  a && b && a.length > 1 && b.length > 1 ? Math.max(0, Math.round(Math.min(a[1], b[1]) - Math.max(a[0], b[0]))) : 0;

/** 긴 소리는 이 길이(20초)씩 나눠서 음높이를 읽습니다. 한 번에 몇 분짜리를 넣으면
 *  계산 메모리가 크게 늘고, 그 메모리를 앱이 계속 쥐고 있어 통화 중에 '메모리 부족'으로 꺼졌습니다. */
export const PITCH_PIECE = 20 * 16000;
/** CPU·GPU·NPU가 실제로 계산한 시간(ms, 앱 기록용) */
type Hw = { cpu: number; gpu: number; npu: number };
/** span: [시작, 끝, 앞부분(CPU)이 끝난 때]. 세 번째는 GPU·NPU에 나눠 맡긴 모델만 있음 */
function addHw(hw: Hw, span: readonly number[] | undefined, on = 'cpu') {
  if (!span || span.length < 2) return;
  const [from, to, mid = to] = span;
  hw.cpu += mid - from;
  hw[on.startsWith('gpu') ? 'gpu' : on.startsWith('npu') ? 'npu' : 'cpu'] += to - mid;
}
export type TensorCtor = new (type: any, data: any, dims: readonly number[]) => any;

export const DEFAULT_INDEX_RATE = 0.8; // 높을수록 누가 말해도 내 목소리 색에 가깝게

/** 실시간 조각 사이 음높이를 이어 줍니다. 짧은 조각에서는 음높이가 한 옥타브(또는 1/3) 낮게
 *  잡히는 일이 잦아서, 앞 조각들의 평균 높이와 비교해 그런 조각을 원래 높이로 되돌립니다. */
const HIST = 1000; // 10초 분량의 유성음 프레임

/** RVC 기본값과 같은 자음 보호 세기 */
export const DEFAULT_PROTECT = 0.33;

/** 높이 폭 제한: center(Hz)에서 위아래 st반음을 넘는 프레임만 고침. 넘으면 한 옥타브 접고(폭 안에 들어오면), 아니면 끝에 맞춤.
 *  폭 안의 프레임은 건드리지 않음 (12-30 하린님) */
export function capPitch(f0: Float32Array, center: number, st = 8): Float32Array {
  const out = Float32Array.from(f0);
  const hi = center * Math.pow(2, st / 12), lo = center / Math.pow(2, st / 12);
  for (let i = 0; i < out.length; i++) {
    const f = out[i];
    if (f <= 0) continue;
    if (f > hi) { const h = f / 2; out[i] = h >= lo && h <= hi ? h : hi; }
    else if (f < lo) { const d = f * 2; out[i] = d >= lo && d <= hi ? d : lo; }
  }
  return out;
}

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
  /** 음높이가 없는 구간(숨소리 등)은 변환하지 않고 무음 (실시간·통화) */
  skipUnvoiced?: boolean;
  /** 가볍게: 무거운 index.onnx(1만 묶음) 대신 내 녹음 조각(128묶음)만 찾기 */
  lite?: boolean;
  /** 내 녹음 말소리 조각 섞기를 하지 않음 (통화: 조각마다 0.06초 더 들어서 뺌, 12-29) */
  noMine?: boolean;
  /** 변환 목소리 높이 폭 제한 (실시간·통화): 등록 목소리 평소 높이에서 위아래 8반음을 넘는 튐만 고침. 먼저 한 옥타브 접고, 그래도 넘으면 끝에 맞춤.
   *  폭 안의 높이(물음표·감탄 포함)는 그대로 (12-30 하린님) */
  pitchCap?: number; // 등록 목소리 평소 높이(Hz)
  /** 메아리 막기 (실시간 스피커): 들어온 음높이(Hz 중앙값)·유성음 수를 보고 true면 변환하지 않고 무음 */
  isEcho?: (inHz: number, voiced: number, f0: Float32Array, from: number, wav: Float32Array) => boolean;
  /** 내보낼 곳 가운데 일부만 스피커 메아리면 그 [시작, 끝) 프레임. 그곳만 무음으로 내보냄 (src/voice/echo.ts) */
  echoParts?: (f0: Float32Array, from: number, wav: Float32Array) => [number, number][];
  /** 실시간: 조각 사이 음높이 이어 주기 */
  pitchTracker?: PitchTracker;
  /** 내 목소리의 높이·억양 폭. 누가 말하든 여기에 맞춥니다 */
  target?: { mu: number; sd: number };
  /** 파일 전체에서 잰 말하는 사람의 높이·억양 폭 (없으면 pitchTracker 값을 씀) */
  source?: { mu: number; sd: number };
  /** 억양 크기 배율 (1 = 그대로, 0.5 = 밋밋하게, 1.5 = 크게) */
  expression?: number;
  /** 떨림 줄이기 (옵션, 기본 꺼짐) */
  steady?: boolean;
  /** 자음 보호 (0~0.5, 낮을수록 무성 자음을 원래대로). 0.5 = 끔 */
  protect?: number;
  /** 목소리 만들기를 시작하자마자 부름: 다음 조각의 말 분석을 미리 시작할 때 (prepareNext) */
  whileVoice?: () => void;
};

/** 말 분석 단계(말 분석, 닮은 정도, 음높이 읽기)의 결과. 소리와 설정만으로 정해지고 앞 조각의 영향을 받지 않음 */
type Analysis = {
  feats50: Float32Array; orig50: Float32Array; t50: number; c: number;
  raw: ReturnType<PitchReader['readRaw']> | null;
  tm: { vec: number; index: number; mine: number; pitch: number; par: number; hw: Hw };
  /** 말 분석을 실제로 계산한 곳과 시각 */
  on: string; span?: readonly number[];
};

export function stylePitch(f0: Float32Array, opts: ConvertOptions) {
  const src = opts.source ?? (opts.pitchTracker?.mu ? { mu: opts.pitchTracker.mu, sd: opts.pitchTracker.sd } : null);
  if (opts.target && src) mapPitch(f0, src, opts.target);
  // 노래면 억양 크기 조절도 하지 않습니다 (멜로디가 틀어짐)
  const ex = opts.target && src && isSinging(src, opts.target) ? 1 : opts.expression ?? 1;
  if (ex !== 1) {
    // 억양 크기: 평소 높이를 중심으로 오르내림을 키우거나 줄입니다
    const center = opts.target && src ? opts.target.mu : src?.mu ?? pitchStats(f0).mu;
    if (center) for (let i = 0; i < f0.length; i++) if (f0[i] > 0) f0[i] = Math.pow(2, center + (Math.log2(f0[i]) - center) * ex);
  }
}

/** 녹음 파일을 등록할 때는 음성 변환 모델 없이 음높이만 분석할 수 있습니다. */
export class PitchReader {
  /** f0Hop: 음높이 모델의 프레임 간격 (SWIFT 256, FCPE 160) */
  constructor(protected Tensor: TensorCtor, protected f0: SessionLike, readonly f0Hop = SWIFT_HOP) {}

  /** 등록값을 잰 방식 표시 (음높이 읽기 종류 + 앱 버전) */
  get measureTag() { return `${this.f0Hop === SWIFT_HOP ? 'swift' : 'fcpe'}:${process.env.EXPO_PUBLIC_BUILD ?? 'dev'}`; }

  protected async readRaw(wav: Float32Array) {
    const T = this.Tensor;
    const res = await this.f0.run({
      audio: new T('float32', wav, [1, wav.length]),
      fmin: new T('float32', new Float32Array([F0_MIN]), []),
      fmax: new T('float32', new Float32Array([F0_MAX]), []),
    });
    return { pitch: res.pitch.data as Float32Array, conf: res.confidence.data as Float32Array };
  }

  /** early: 말 분석과 동시에 미리 읽기 시작한 음높이 (20초 이하일 때) */
  async pitch(wav16k: Float32Array, nFrames: number, semitones = 0, early?: ReturnType<PitchReader['readRaw']> | null): Promise<Float32Array> {
    let pitch: Float32Array, conf: Float32Array;
    if (wav16k.length <= PITCH_PIECE) {
      // 실시간·통화 조각은 예전과 똑같이 한 번에 (목소리 그대로)
      const r = await (early ?? this.readRaw(wav16k));
      pitch = r.pitch; conf = Float32Array.from(r.conf);
    } else {
      // 조각마다 정확히 (조각 길이 ÷ 간격) 프레임씩 이어 붙여 시간이 어긋나지 않게 합니다
      const per = PITCH_PIECE / this.f0Hop;
      const ps: Float32Array[] = [], cs: Float32Array[] = [];
      for (let s = 0; s < wav16k.length; s += PITCH_PIECE) {
        const last = s + PITCH_PIECE >= wav16k.length;
        const r = await this.readRaw(wav16k.subarray(s, s + PITCH_PIECE));
        const n = last ? r.pitch.length : Math.min(per, r.pitch.length);
        ps.push(r.pitch.slice(0, n)); cs.push(r.conf.slice(0, n));
      }
      const total = ps.reduce((a, p) => a + p.length, 0);
      pitch = new Float32Array(total); conf = new Float32Array(total);
      let o = 0;
      for (let i = 0; i < ps.length; i++) { pitch.set(ps[i], o); conf.set(cs[i], o); o += ps[i].length; }
    }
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
    this.cpu = { vec, voice };
  }

  get sr() { return this.meta.sr; }

  /** 모델을 바꾸거나 다시 열 때 예전 모델의 메모리를 돌려줍니다 */
  close() {
    this.setDevices({});
    for (const s of [this.vec, this.f0, this.voice, this.index]) { try { s?.close?.(); } catch { /* 이미 닫힘 */ } }
  }

  /** 모델을 연 그대로의 CPU 계산. 계산 방식이 준비되기 전이나 다른 곳이 안 될 때 씀 */
  readonly cpu: { vec: SessionLike; voice: SessionLike };
  private devices: { vec?: SessionLike & { on: string; keepOnly?(i: number): void }; voice?: SessionLike & { on: string; watch?(ms: number, blockMs: number): string; restart?(): void; covered?: boolean; both?: boolean; keepOnly?(i: number): void } } = {};
  /** 통화·실시간 동안 true: 오류가 나도 끊기지 않게 CPU용 모델을 열어 둠 (GPU·NPU를 골랐을 때만 뜻이 있음, src/voice/standby.ts) */
  hold(on: boolean, use: 'call' | 'realtime' = 'call') {
    this.held = on;
    if (on) { this.devices.voice?.restart?.(); this.use = use; if (this.trimmed) this.keepOnly(); }
    (this.cpu.vec as { hold?(on: boolean): void }).hold?.(on);
    (this.cpu.voice as { hold?(on: boolean): void }).hold?.(on && !this.devices.voice?.covered);
    if (!on) this.onRelease?.();
  }
  private use: 'call' | 'realtime' = 'call';
  /** GPU·NPU 준비가 끝나 쓸 길이만 열어 두는 중 (준비하는 동안에는 두 길이를 다 써서 건드리지 않음) */
  private trimmed = false;
  /** NPU 모델을 마지막으로 시작한 것(통화·실시간)의 길이만 열어 둠 (src/voice/device.ts SHAPES 순서) */
  keepOnly() {
    this.trimmed = true;
    for (const s of [this.devices.vec, this.devices.voice]) s?.keepOnly?.(this.use === 'call' ? 0 : 1);
  }
  /** 통화나 실시간에 쓰는 중 */
  held = false;
  /** 통화나 실시간이 끝났을 때 (src/voice/power.ts) */
  onRelease?: () => void;
  private standbys() { return [this.cpu.vec, this.f0, this.cpu.voice, this.index] as ({ rest?(on: boolean): Promise<void> } | null)[]; }
  /** 모델을 모두 메모리에서 내림. 그래도 변환을 부르면 그때 CPU용을 다시 열어 계산함 */
  sleep() { this.setDevices({}); for (const s of this.standbys()) void s?.rest?.(true); }
  /** 내린 모델을 다시 올림 (CPU용). GPU·NPU는 startDevices로 따로 켬 */
  async wake() { for (const s of this.standbys()) await s?.rest?.(false); }
  /** 목소리 만드는 곳만 바꿈. 쓰던 것은 voice가 이어받을 곳으로 갖고 있으므로 닫지 않음 */
  setVoice(voice: NonNullable<VoiceEngine['devices']['voice']>) { this.devices = { ...this.devices, voice }; this.voice = voice; }
  /** 통화·실시간 조각 하나를 만든 전체 시간. GPU가 느려서 NPU로 바꿨으면 그 이유 (src/voice/device.ts) */
  watch(ms: number, blockMs: number) { return this.devices.voice?.watch?.(ms, blockMs) ?? ''; }
  /** 계산 방식 고르기 (src/voice/device.ts). 빈 값이면 전부 CPU로 돌아가고, 켜 두었던 것은 닫음 */
  setDevices(d: VoiceEngine['devices']) {
    for (const s of [this.devices.vec, this.devices.voice]) { try { s?.close?.(); } catch { /* 이미 닫힘 */ } }
    this.devices = d;
    this.trimmed = false;
    this.vec = d.vec ?? this.cpu.vec;
    this.voice = d.voice ?? this.cpu.voice;
  }

  tensor(type: 'float32', data: Float32Array, dims: readonly number[]) { return new this.Tensor(type, data, dims); }

  /** 같은 모델을 쓰는 준비용 엔진. 이 엔진의 변환(통화 등)을 건드리지 않고 d를 미리 돌려 볼 때 씀. 따로 닫지 않음 */
  twin(d: VoiceEngine['devices']) {
    const e = new VoiceEngine(this.Tensor, this.cpu.vec, this.f0, this.cpu.voice, this.meta, null, this.f0Hop);
    e.setDevices(d);
    return e;
  }

  get hasIndex() { return !!this.index; }

  /** 녹음 파일로 등록한 내 말소리 조각 (있으면 닮은 정도 계산에 같이 섞음) */
  private mine: MineFeats | null = null;
  setMine(m: MineFeats | null) { this.mine = m; }
  get hasMine() { return !!this.mine; }

  /** 내 녹음 조각이 모델 index에 이미 있는 것과 거의 같은지 (같은 녹음으로 학습·등록한 경우). 평균 코사인 유사도 */
  async indexSimilarity(m: MineFeats): Promise<number | null> {
    if (!this.index) return null;
    const T = this.Tensor;
    const got = (await this.index.run({ feats: new T('float32', m.centers, [1, m.k, m.c]), rate: new T('float32', new Float32Array([1]), [1]) })).mixed.data as Float32Array;
    let sum = 0;
    for (let j = 0; j < m.k; j++) {
      let ab = 0, aa = 0, bb = 0;
      for (let e = 0; e < m.c; e++) { const a = m.centers[j * m.c + e], b = got[j * m.c + e]; ab += a * b; aa += a * a; bb += b * b; }
      sum += ab / Math.sqrt(aa * bb + 1e-12);
    }
    return sum / m.k;
  }

  /** 녹음에서 말소리가 있는 프레임의 말 분석 특징만 모읍니다 (10초씩, 최대 3분).*/
  async speechFeatures(wav16k: Float32Array): Promise<{ data: Float32Array; n: number; c: number }> {
    const T = this.Tensor;
    const step = 10 * 16000;
    const parts: Float32Array[] = [];
    let c = 0, n = 0;
    let peak = 0;
    for (let i = 0; i + FRAME_HOP <= wav16k.length; i += FRAME_HOP * 2) {
      let e = 0;
      for (let k = 0; k < FRAME_HOP * 2 && i + k < wav16k.length; k++) e += wav16k[i + k] * wav16k[i + k];
      peak = Math.max(peak, Math.sqrt(e / (FRAME_HOP * 2)));
    }
    for (let s = 0; s < Math.min(wav16k.length, 180 * 16000); s += step) {
      const x = wav16k.subarray(s, Math.min(wav16k.length, s + step));
      if (x.length < FRAME_HOP * 8) break;
      const out = (await this.cpu.vec.run({ audio: new T('float32', Float32Array.from(x), [1, x.length]) })).feats;
      const [, t50, cc] = out.dims;
      c = cc;
      const d = out.data as Float32Array;
      for (let f = 0; f < t50; f++) {
        // 말소리 프레임만 (가장 큰 소리의 1/10 넘는 곳)
        let e = 0;
        const a = f * FRAME_HOP * 2;
        for (let k = 0; k < FRAME_HOP * 2 && a + k < x.length; k++) e += x[a + k] * x[a + k];
        if (Math.sqrt(e / (FRAME_HOP * 2)) < peak * 0.1) continue;
        parts.push(d.slice(f * c, f * c + c));
        n++;
      }
    }
    const data = new Float32Array(n * c);
    parts.forEach((p, i) => data.set(p, i * c));
    return { data, n, c };
  }

    /** 16kHz 모노 → 내 목소리 (this.sr). tailFrames를 주면 뒤쪽 그만큼만 돌려줍니다. */
  /** 마지막 변환의 단계별 시간(ms): 말 분석, 닮은 정도(인덱스), 내 녹음 조각, 음높이, 목소리 만들기. 통화 기록용 */
  /** par: 말 분석과 음높이가 실제로 겹친 시간, ahead: 이 조각의 말 분석이 앞 조각의 목소리 만들기와 겹친 시간 */
  lastTiming: { vec: number; index: number; mine: number; pitch: number; voice: number; on?: string; par?: number; ahead?: number; /** 기기별 실제 계산 시간 */ hw?: Hw; /** GPU와 NPU가 같은 조각을 함께 만들었음 */ both?: boolean } = { vec: 0, index: 0, mine: 0, pitch: 0, voice: 0 };
  /** 마지막 변환의 음높이 (실시간 기록용): 들어온 높이·내보낸 높이(Hz, 내보낼 구간 중앙값), 유성음 프레임 수, 숨소리라 건너뜀 */
  lastPitch = { inHz: 0, outHz: 0, outLo: 0, outHi: 0, voiced: 0, skipped: false, echo: false, echoParts: [] as [number, number][] };
  /** 마지막으로 변환한 창의 길이 (샘플) */
  lastWindow = 0;
  /** 변환한 횟수 (무음 조각은 안 셈) */
  converts = 0;

  /** 미리 시작해 둔 다음 조각의 말 분석 */
  private next: { wav: Float32Array; key: string; mine: MineFeats | null; job: Promise<Analysis> } | null = null;
  private voicing = false;
  private voiceSpan?: readonly number[];
  private analysisKey = (o: ConvertOptions) => [o.tailFrames, o.indexRate, !!o.lite, !!o.noMine].join();

  /** 목소리를 GPU·NPU가 만들고 있는 동안만 다음 조각의 말 분석을 미리 할 수 있음.
   *  CPU가 목소리를 만들 때 겹치면 같은 코어를 다퉈 지금 조각이 늦어짐 (2026-12-24에 폰에서 확인) */
  get canPrepare() { return this.voicing && !this.next && !!this.devices.voice && !this.devices.voice.on.startsWith('cpu'); }

  /** 다음에 변환할 소리를 알면 말 분석을 미리 시작합니다. 실제로 다른 소리가 오면 버리고 새로 계산하므로 결과는 늘 같음 */
  prepareNext(wav16k: Float32Array, opts: ConvertOptions) {
    if (!this.canPrepare || opts.reading || wav16k.length < FRAME_HOP * 4) return;
    const job = this.analyze(wav16k, opts);
    job.catch(() => {}); // 쓰지 않게 되면 오류도 무시, 쓰게 되면 convert에서 그대로 드러남
    this.next = { wav: wav16k, key: this.analysisKey(opts), mine: this.mine, job };
  }

  private takeNext(wav: Float32Array, opts: ConvertOptions): Promise<Analysis> | null {
    const n = this.next;
    this.next = null;
    if (!n || opts.reading || n.key !== this.analysisKey(opts) || n.mine !== this.mine || n.wav.length !== wav.length) return null;
    for (let i = 0; i < wav.length; i++) if (n.wav[i] !== wav[i]) return null;
    return n.job;
  }

  /** 말 분석과 음높이 읽기를 동시에 하고, 닮은 정도까지 계산합니다 */
  private async analyze(wav16k: Float32Array, opts: ConvertOptions): Promise<Analysis> {
    const T = this.Tensor;
    const tm = { vec: 0, index: 0, mine: 0, pitch: 0, par: 0, hw: { cpu: 0, gpu: 0, npu: 0 } };
    const start = Date.now();
    const vecJob = this.vec.run({ audio: new T('float32', wav16k, [1, wav16k.length]) });
    let f0Span: readonly number[] | undefined;
    const raw = opts.reading || wav16k.length > PITCH_PIECE ? null : this.readRaw(wav16k).then((r) => { tm.pitch = Date.now() - start; f0Span = this.f0.span; return r; });
    raw?.catch(() => {}); // 오류는 convert에서 음높이를 쓸 때 드러남
    const vecOut = (await vecJob).feats;
    const on = this.devices.vec?.on ?? 'cpu', span = this.vec.span;
    addHw(tm.hw, span, on);
    tm.vec = Date.now() - start;
    let t0 = start;
    const [, t50, c] = vecOut.dims;
    let feats50 = vecOut.data as Float32Array;
    const orig50 = feats50;
    const indexRate = opts.indexRate ?? DEFAULT_INDEX_RATE;
    const lite = !!opts.lite && !!this.mine;
    if (this.index && indexRate > 0 && !lite) {
      // 내 녹음에서 가장 가까운 소리 조각을 섞어 더 닮게 (Applio index_rate와 같음)
      // 실시간은 뒤쪽(새로 내보낼 부분)만 섞습니다. 인덱스 계산(프레임 × 1만 묶음)이 무거워서
      // 앞쪽 문맥까지 섞으면 폰이 0.5초 안에 못 끝내 끊겼습니다.
      const tail50 = opts.tailFrames ? Math.min(t50, Math.ceil(opts.tailFrames / 2) + 3) : t50;
      const from = t50 - tail50;
      t0 = Date.now();
      const mixed = await this.index.run({
        feats: new T('float32', feats50.slice(from * c), [1, tail50, c]),
        rate: new T('float32', new Float32Array([indexRate]), [1]),
      });
      tm.index = Date.now() - t0;
      addHw(tm.hw, this.index.span);
      const out = from ? feats50.slice() : new Float32Array(t50 * c);
      out.set(mixed.mixed.data as Float32Array, from * c);
      // 등록한 내 녹음의 말소리 조각도 반반 섞기: 모델이 찾은 조각(idx)과 내 녹음에서 찾은 조각(mine)을 같은 비율로
      if (this.mine && this.mine.c === c && !this.mine.same && !opts.noMine) {
        t0 = Date.now();
        const mine = retrieve(orig50, from, t50, this.mine);
        tm.mine = Date.now() - t0;
        for (let i = 0; i < mine.length; i++) {
          const o = from * c + i;
          const idx = (out[o] - (1 - indexRate) * orig50[o]) / indexRate;
          out[o] += 0.5 * indexRate * (mine[i] - idx);
        }
      }
      feats50 = out;
    } else if (this.mine && this.mine.c === c && indexRate > 0 && (lite || !this.index) && !opts.noMine) {
      // 모델에 index.onnx가 없으면 내 녹음 조각만 섞기
      const tail50 = opts.tailFrames ? Math.min(t50, Math.ceil(opts.tailFrames / 2) + 3) : t50;
      const from = t50 - tail50;
      t0 = Date.now();
      const mine = retrieve(orig50, from, t50, this.mine);
      tm.mine = Date.now() - t0;
      const out = Float32Array.from(feats50);
      for (let i = 0; i < mine.length; i++) out[from * c + i] = (1 - indexRate) * orig50[from * c + i] + indexRate * mine[i];
      feats50 = out;
    }
    if (raw) { await raw.catch(() => {}); tm.par = overlap(span, f0Span); addHw(tm.hw, f0Span); }
    return { feats50, orig50, t50, c, raw, tm, on, span };
  }

  async convert(wav16k: Float32Array, opts: ConvertOptions = {}): Promise<Float32Array> {
    const T = this.Tensor;
    if (wav16k.length < FRAME_HOP * 4) return new Float32Array(0);
    const tm: VoiceEngine['lastTiming'] = { vec: 0, index: 0, mine: 0, pitch: 0, voice: 0 };
    this.lastTiming = tm;
    const early = this.takeNext(wav16k, opts);
    const { feats50, orig50, t50, c, raw, on, span, tm: at } = await (early ?? this.analyze(wav16k, opts));
    Object.assign(tm, at);
    if (early) tm.ahead = overlap(span, this.voiceSpan);
    const feats = repeatFrames(feats50, t50, c);
    const t = t50 * 2;
    const f0 = opts.reading ? new Float32Array(t) : await this.pitch(wav16k, t, 0, raw);
    if (opts.reading) {
      const { pitch, start } = opts.reading;
      f0.set(pitch.subarray(start, start + t));
    }
    const tail = Math.min(t, opts.tailFrames ?? t);
    this.converts++;
    this.lastWindow = wav16k.length;
    const med = (from: number) => { const v: number[] = []; for (let i = from; i < t; i++) if (f0[i] > 0) v.push(f0[i]); v.sort((a, b) => a - b); const at = (q: number) => (v.length ? Math.round(v[Math.floor(q * (v.length - 1))]) : 0); return { hz: v.length ? Math.round(v[v.length >> 1]) : 0, n: v.length, lo: at(0.1), hi: at(0.9) }; };
    const inP = med(t - tail);
    this.lastPitch = { inHz: inP.hz, outHz: 0, outLo: 0, outHi: 0, voiced: inP.n, skipped: false, echo: false, echoParts: [] };
    // 숨소리·바람 소리 막기 (실시간·통화): 내보낼 구간과 그 앞 0.3초에 음높이가 하나도 없으면(말소리가 아님) 변환하지 않고 무음.
    // 앞 0.3초를 같이 보는 건 말끝 무성음(ㅅ·ㅎ)을 지키려고. 구간 끝 0.1초는 다음 조각이 다시 만들어서 말 시작 자음도 안 잘림 (12-30 하린님)
    if (opts.isEcho && inP.hz > 0 && opts.isEcho(inP.hz, inP.n, f0, t - tail, wav16k)) { this.lastPitch.skipped = true; this.lastPitch.echo = true; return new Float32Array(tail * this.outHop); }
    const echoes = opts.echoParts?.(f0, t - tail, wav16k) ?? [];
    this.lastPitch.echoParts = echoes;
    if (opts.skipUnvoiced) {
      let voiced = 0;
      for (let i = Math.max(0, t - tail - 30); i < t; i++) if (f0[i] > 0) voiced++;
      // 소리가 큰 조각은 건너뛰지 않음: 말 시작(ㄱ 같은 자음 + 모음 첫머리)이 조각 끝에 걸리면 음높이가 아직 거의 안 잡혀서
      // 말 첫머리가 통째로 지워졌습니다 ('기'→'지', 12-30 하린님). 숨소리는 키운 뒤에도 20ms 평균 0.1보다 훨씬 작음
      let loud = 0;
      for (let s = Math.max(0, wav16k.length - (tail + 30) * 160); s + 320 <= wav16k.length; s += 320) {
        let e = 0; for (let i = s; i < s + 320; i++) e += wav16k[i] * wav16k[i];
        loud = Math.max(loud, Math.sqrt(e / 320));
      }
      if (voiced < 3 && loud < 0.1) { this.lastPitch.skipped = true; return new Float32Array(tail * this.outHop); }
    }
    if (opts.pitchTracker) f0.set(smoothF0(f0)); // 실시간: 프레임마다 흔들리는 음높이 다듬기
    f0.set(foldOctaves(f0)); // 몇 프레임만 한 옥타브 튄 것 되돌리기 (떨림 줄이기보다 먼저: 튄 곳이 중간 높이로 섞이지 않게)
    if (opts.steady) f0.set(steadyF0(f0)); // 떨림 줄이기 (켜짐 고정)
    opts.pitchTracker?.fix(f0, t - tail);
    if (!opts.reading) stylePitch(f0, opts);
    if (opts.semitones) {
      const k = Math.pow(2, opts.semitones / 12);
      for (let i = 0; i < f0.length; i++) f0[i] *= k;
    }
    if (opts.pitchCap) f0.set(capPitch(f0, opts.pitchCap * Math.pow(2, (opts.semitones ?? 0) / 12)));
    const outP = med(t - tail);
    this.lastPitch.outHz = outP.hz; this.lastPitch.outLo = outP.lo; this.lastPitch.outHi = outP.hi;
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
    const t0 = Date.now();
    this.voicing = true;
    const job = this.voice.run({
      phone: new T('float32', feats, [1, t, c]),
      phone_lengths: new T('int64', BigInt64Array.from([BigInt(t)]), [1]),
      sid: new T('int64', BigInt64Array.from([0n]), [1]),
      rate: new T('float32', new Float32Array([rate]), [1]),
      pitch: new T('int64', f0ToCoarse(f0), [1, t]),
      nsff0: new T('float32', f0, [1, t]),
    });
    opts.whileVoice?.();
    const out = await job.finally(() => { this.voicing = false; });
    this.voiceSpan = this.voice.span;
    addHw(at.hw, this.voiceSpan, this.devices.voice?.on);
    tm.both = !!this.devices.voice?.both;
    tm.voice = Date.now() - t0;
    // 계산 방식을 바꿨을 때만: 이 조각의 말 분석/목소리를 실제로 계산한 곳 (앱 기록용)
    if (this.devices.vec || this.devices.voice) tm.on = `${on}/${this.devices.voice?.on ?? 'cpu'}`;
    const audio = out.audio.data as Float32Array;
    const want = tail * this.outHop;
    const y = audio.length > want ? audio.slice(audio.length - want) : Float32Array.from(audio);
    for (const [a, b] of echoes) mute(y, (a - (t - tail)) * this.outHop, (b - (t - tail)) * this.outHop, this.outHop);
    return y;
  }
}

/** [a, b)를 무음으로. 앞뒤 fade만큼은 서서히 줄이고 키워 딱 소리가 나지 않게 */
function mute(y: Float32Array, a: number, b: number, fade: number) {
  for (let i = Math.max(0, a); i < Math.min(y.length, b); i++) {
    const edge = Math.min(a <= 0 ? 1 : (i - a) / fade, b >= y.length ? 1 : (b - 1 - i) / fade);
    y[i] *= Math.max(0, 1 - edge);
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
