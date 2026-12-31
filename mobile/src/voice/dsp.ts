// 소리 계산 도우미. colab/rvc_onnx.py 와 똑같은 계산을 합니다.

export const SR_16K = 16000;
export const FRAME_HOP = 160; // RVC 프레임 간격: 16kHz에서 10ms
export const SWIFT_HOP = 256; // SWIFT 음높이 프레임 간격: 16ms
export const FCPE_HOP = 160; // FCPE 음높이 프레임 간격: 10ms
export const F0_MIN = 50;
export const F0_MAX = 1100;
const F0_MEL_MIN = 1127 * Math.log(1 + F0_MIN / 700);
const F0_MEL_MAX = 1127 * Math.log(1 + F0_MAX / 700);
export const VOICED_THRESHOLD = 0.5;

/** Hz 음높이 → RVC 1~255 단계 (int64 텐서용 BigInt64Array) */
export function f0ToCoarse(f0: Float32Array): BigInt64Array {
  const out = new BigInt64Array(f0.length);
  for (let i = 0; i < f0.length; i++) {
    let mel = 1127 * Math.log(1 + f0[i] / 700);
    if (mel > 0) mel = ((mel - F0_MEL_MIN) * 254) / (F0_MEL_MAX - F0_MEL_MIN) + 1;
    mel = Math.min(255, Math.max(1, mel));
    out[i] = BigInt(roundHalfEven(mel));
  }
  return out;
}

// numpy.rint 와 같은 반올림 (0.5는 짝수 쪽으로)
function roundHalfEven(x: number): number {
  const r = Math.round(x);
  return Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r;
}

/** np.interp 와 같은 1차 보간 (xs는 오름차순) */
export function interp(x: number, xs: ArrayLike<number>, ys: ArrayLike<number>, left: number, right: number): number {
  const n = xs.length;
  if (n === 0) return left;
  if (x < xs[0]) return left;
  if (x > xs[n - 1]) return right;
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (xs[mid] <= x) lo = mid; else hi = mid;
  }
  if (xs[hi] === xs[lo]) return ys[hi];
  const t = (x - xs[lo]) / (xs[hi] - xs[lo]);
  return ys[lo] + (ys[hi] - ys[lo]) * t;
}

/** 16ms 간격 SWIFT 음높이를 10ms 간격 nFrames개로 맞춥니다. 무성음은 0. */
const cents = (x: number) => Math.abs(1200 * Math.log2(x));

/** SWIFT가 가끔 한 옥타브(또는 1/3) 낮게 잡는 구간을 바로잡습니다. Applio Swift.py, colab/rvc_onnx.py와 같은 규칙. */
export function repairSubharmonics(pitchIn: ArrayLike<number>, confIn: ArrayLike<number>, framePeriod = SWIFT_HOP / SR_16K): { pitch: Float64Array; confidence: Float64Array } {
  const n = pitchIn.length;
  const pitch = Float64Array.from(pitchIn as ArrayLike<number>);
  const confidence = Float64Array.from(confIn as ArrayLike<number>);
  const corrected = Float64Array.from(pitch);
  const repaired = new Uint8Array(n);
  const ok = (v: number) => Number.isFinite(v) && v > 0;
  let i = 1;
  while (i < n - 1) {
    const a = pitch[i - 1], b = pitch[i];
    if (!ok(a) || !ok(b) || confidence[i - 1] < 0.5 || !(confidence[i] >= 0.3 && confidence[i] < 0.95)) { i++; continue; }
    const ratio = a / b;
    const factor = Math.abs(Math.log2(ratio / 2)) <= Math.abs(Math.log2(ratio / 3)) ? 2 : 3;
    if (cents(ratio / factor) > 100) { i++; continue; }
    let j = i;
    while (j < n && (j - i) * framePeriod < 1.0) {
      if (!ok(pitch[j]) || !(confidence[j] >= 0.3 && confidence[j] < 0.95)) break;
      const prev = j === i ? pitch[i - 1] : pitch[j - 1] * factor;
      if (cents((pitch[j] * factor) / prev) > 100) break;
      j++;
    }
    if (j > i && j < n && ok(pitch[j]) && confidence[j] >= 0.5) {
      const ret = cents(pitch[j] / (pitch[j - 1] * factor));
      const anc = cents(pitch[j] / pitch[i - 1]);
      if (ret <= 100 && anc <= 150) {
        for (let k = i; k < j; k++) { corrected[k] *= factor; repaired[k] = 1; }
        i = j + 1;
        continue;
      }
    }
    i++;
  }
  for (let k = 0; k < n; k++) {
    if (repaired[k] && corrected[k] >= F0_MIN && corrected[k] <= F0_MAX) {
      pitch[k] = corrected[k];
      confidence[k] = Math.max(confidence[k], VOICED_THRESHOLD);
    }
  }
  return { pitch, confidence };
}

export function alignF0(pitch: ArrayLike<number>, confidence: ArrayLike<number>, nFrames: number, threshold = VOICED_THRESHOLD, hop = SWIFT_HOP): Float32Array {
  const out = new Float32Array(Math.max(0, nFrames));
  const srcT: number[] = [];
  const conf: number[] = [];
  const vT: number[] = [];
  const vLog: number[] = [];
  for (let i = 0; i < pitch.length; i++) {
    const t = (i * hop) / SR_16K;
    srcT.push(t);
    conf.push(confidence[i]);
    const p = pitch[i];
    if (confidence[i] >= threshold && Number.isFinite(p) && p > 0) {
      vT.push(t);
      vLog.push(Math.log2(p));
    }
  }
  if (vT.length === 0) return out;
  for (let i = 0; i < out.length; i++) {
    const t = (i * FRAME_HOP) / SR_16K;
    const c = interp(t, srcT, conf, 0, 0);
    out[i] = c < threshold ? 0 : Math.pow(2, interp(t, vT, vLog, vLog[0], vLog[vLog.length - 1]));
  }
  return out;
}

/** [T, C] 특징을 시간축 2배로 (50fps → 100fps) */
export function repeatFrames(feats: Float32Array, t: number, c: number): Float32Array {
  const out = new Float32Array(t * 2 * c);
  for (let i = 0; i < t; i++) {
    const row = feats.subarray(i * c, (i + 1) * c);
    out.set(row, 2 * i * c);
    out.set(row, (2 * i + 1) * c);
  }
  return out;
}

/** 샘플레이트 변환. 낮출 때는 먼저 저역 통과 필터로 찢어지는 소리(에일리어싱)를 막습니다. */
export function resample(x: Float32Array, from: number, to: number): Float32Array {
  if (from === to) return x;
  const src = to < from ? lowpass(x, (0.45 * to) / from) : x;
  const n = Math.floor((x.length * to) / from);
  const out = new Float32Array(n);
  const step = from / to;
  for (let i = 0; i < n; i++) {
    const t = i * step;
    const j = Math.floor(t);
    const f = t - j;
    const a = src[j] ?? 0;
    const b = src[j + 1] ?? a;
    out[i] = a + (b - a) * f;
  }
  return out;
}

// 윈도우드 싱크 FIR 저역 통과 (cutoff는 샘플레이트 대비 비율, 0~0.5)
function lowpass(x: Float32Array, cutoff: number, taps = 63): Float32Array {
  const h = new Float32Array(taps);
  const m = (taps - 1) / 2;
  let sum = 0;
  for (let i = 0; i < taps; i++) {
    const k = i - m;
    const sinc = k === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * k) / (Math.PI * k);
    const win = 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (taps - 1));
    h[i] = sinc * win;
    sum += h[i];
  }
  for (let i = 0; i < taps; i++) h[i] /= sum;
  const out = new Float32Array(x.length);
  for (let n = 0; n < x.length; n++) {
    let acc = 0;
    for (let i = 0; i < taps; i++) {
      const j = n + i - m;
      if (j >= 0 && j < x.length) acc += x[j] * h[i];
    }
    out[n] = acc;
  }
  return out;
}

export function rms(x: Float32Array): number {
  let s = 0;
  for (let i = 0; i < x.length; i++) s += x[i] * x[i];
  return x.length ? Math.sqrt(s / x.length) : 0;
}

export function normalize(x: Float32Array, peak = 0.95): Float32Array {
  let m = 0;
  for (let i = 0; i < x.length; i++) if (Number.isFinite(x[i])) m = Math.max(m, Math.abs(x[i]));
  if (m < 1e-6) return x;
  const g = peak / m;
  const out = new Float32Array(x.length);
  for (let i = 0; i < x.length; i++) out[i] = x[i] * g;
  return out;
}

export function concat(parts: Float32Array[]): Float32Array {
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/** 실시간 마이크 소리 크기 맞추기. 글 읽기·파일 변환은 소리를 0.95까지 키운 뒤 변환하는데,
 *  실시간은 마이크 소리가 작은 채로 들어가 말 분석이 흐려지고 발음이 뭉개졌습니다.
 *  최근 몇 초의 최대 크기를 따라가며 천천히 키웁니다 (조용할 때 잡음은 키우지 않음).
 *  실시간·통화 모두 0.6초 단위 (12-31 하린님): 소리를 더 기다리지 않고, 온 조각 안에서 바로 시작해 0.6초에 걸쳐 키웁니다.
 *  짧은 단위로 키우면 쉬었다 말할 때 첫소리(ㄱ)가 뒤 모음보다 작아졌음. 줄일 때는 소리가 찌그러지지 않게 조각 안에서 끝냄 */
const LEVEL_UNIT = 0.6 * SR_16K;
export class InputLevel {
  private env = 0;
  private gain = 1;
  private applied = 1;
  private rise = 0;
  // 최대 5배 (실시간·통화, 이어폰·스피커 모두, 12-30 하린님). 0.1초 평균이 0.004보다 작은 소리(손가락 스치는 소리 같은 아주 작은 소리)는 안 키움.
  // 말 안 할 때 키우기 제한은 1.0.18로 되돌림 (12-30 하린님)
  constructor(private target = 0.9, private maxGain = 5, private noise = 0.01, private quietRms = 0.004) {}

  /** 기록용: 지금 키우는 배수, 마지막 조각의 원래 크기(peak) */
  get lastGain() { return this.applied; }
  lastPeak = 0;

  process(x: Float32Array): Float32Array {
    let peak = 0;
    for (let i = 0; i < x.length; i++) peak = Math.max(peak, Math.abs(x[i]));
    const decay = Math.pow(0.5, x.length / (16000 * 2)); // 2초마다 절반으로 줄어듦
    this.env = Math.max(peak, this.env * decay);
    const want = this.env > this.noise ? Math.max(1, Math.min(this.maxGain, this.target / this.env)) : this.gain;
    this.gain = want;
    // 말이 없는 조각(잡음뿐)은 키우지 않음: 키우면 무음 판정을 넘어가 잡음까지 변환됩니다
    let e = 0;
    for (let i = 0; i < x.length; i++) e += x[i] * x[i];
    const quiet = Math.sqrt(e / Math.max(1, x.length)) < this.quietRms;
    const target = quiet ? 1 : want;
    const y = new Float32Array(x.length);
    const g0 = this.applied;
    // 키우는 중이면 다음 조각에서도 같은 빠르기로 이어서, 시작한 지 0.6초 안에 끝남
    this.rise = target > g0 ? Math.max(this.rise, (target - g0) / LEVEL_UNIT) : 0;
    const ramp = target > g0 ? (target - g0) / this.rise : Math.min(LEVEL_UNIT, x.length);
    for (let i = 0; i < x.length; i++) {
      const g = g0 + (target - g0) * Math.min(1, (i + 1) / ramp);
      y[i] = Math.max(-1, Math.min(1, x[i] * g));
    }
    this.applied = g0 + (target - g0) * Math.min(1, x.length / ramp);
    if (this.applied === target) this.rise = 0;
    this.lastPeak = peak;
    return y;
  }
}

/** 실시간 음높이 다듬기: 짧은 조각에서 잰 음높이는 프레임마다 흔들려 목소리가 울렁거립니다.
 *  1~2프레임짜리 끊김은 메우고, 유성음 구간 안에서 5프레임 중앙값으로 흔들림을 없앱니다. */
export function smoothF0(f0: Float32Array): Float32Array {
  const n = f0.length;
  const x = Float32Array.from(f0);
  // 짧은 무성 틈(≤2프레임) 메우기
  for (let i = 1; i < n - 1; i++) {
    if (x[i] > 0) continue;
    let j = i;
    while (j < n && x[j] <= 0) j++;
    if (j < n && j - i <= 2 && x[i - 1] > 0) {
      for (let k = i; k < j; k++) x[k] = x[i - 1] + ((x[j] - x[i - 1]) * (k - i + 1)) / (j - i + 1);
    }
    i = j;
  }
  const y = Float32Array.from(x);
  const w: number[] = [];
  for (let i = 0; i < n; i++) {
    if (x[i] <= 0) continue;
    w.length = 0;
    for (let k = Math.max(0, i - 2); k <= Math.min(n - 1, i + 2); k++) if (x[k] > 0) w.push(x[k]);
    w.sort((a, b) => a - b);
    y[i] = w[w.length >> 1];
  }
  return y;
}

/** 떨림 줄이기 (옵션): 염소 소리처럼 빠르게 떨리는 음높이(초당 5~10번 흔들림)를,
 *  유성음 구간 안에서 90ms(9프레임) 평균(로그 음높이)으로 고르게 합니다. 억양처럼 느린 오르내림은 남습니다. */
/** 프레임 단위 옥타브 튐 되돌리기: FCPE·SWIFT 모두 쉰 소리·말끝 꺾임·작은 소리에서 몇 프레임만 한 옥타브
 *  위나 아래로 튀어요. 그러면 변환 목소리가 변성기처럼 순간 갈라집니다 (12-29 하린님).
 *  앞뒤 0.15초(유성음만)의 가운데 값보다 한 옥타브 가까이 떨어진 프레임만 그 옥타브로 되돌립니다.
 *  말끝 올림처럼 서서히 바뀌는 억양이나, 노래에서 오래 유지하는 옥타브 도약은 가운데 값이 따라가서 그대로 둡니다. */
export function foldOctaves(f0: Float32Array, half = 15): Float32Array {
  const n = f0.length;
  const lg = new Float32Array(n);
  for (let i = 0; i < n; i++) lg[i] = f0[i] > 0 ? Math.log2(f0[i]) : 0;
  const y = Float32Array.from(f0);
  const win: number[] = [];
  for (let i = 0; i < n; i++) {
    if (f0[i] <= 0) continue;
    win.length = 0;
    for (let k = Math.max(0, i - half); k <= Math.min(n - 1, i + half); k++) if (f0[k] > 0) win.push(lg[k]);
    if (win.length < 7) continue;
    win.sort((a, b) => a - b);
    const d = lg[i] - win[win.length >> 1];
    if (d > 0.7 && d < 1.3) y[i] = f0[i] / 2;
    else if (d < -0.7 && d > -1.3) y[i] = f0[i] * 2;
  }
  return y;
}

export function steadyF0(f0: Float32Array, half = 4): Float32Array {
  const n = f0.length;
  const y = Float32Array.from(f0);
  for (let i = 0; i < n; i++) {
    if (f0[i] <= 0) continue;
    let s = 0, m = 0;
    for (let k = Math.max(0, i - half); k <= Math.min(n - 1, i + half); k++) if (f0[k] > 0) { s += Math.log2(f0[k]); m++; }
    y[i] = Math.pow(2, s / m);
  }
  return y;
}

/** 잡음 문턱(노이즈 게이트): 말이 없는 동안의 숨소리·배경 잡음은 변환하면 '말처럼' 들리고,
 *  닮은 정도(인덱스)가 내 녹음 조각을 끼워 넣어 말이 반복되는 것처럼 들립니다.
 *  20ms마다 배경 잡음 수준을 따라가며, 그보다 충분히 크지 않은 소리는 부드럽게 0으로 줄입니다. */
export class NoiseGate {
  private floor = 0.003;
  private g = 0;
  private hold = 0;
  /** closed: 닫혔을 때 남길 소리 비율. 0이면 숨소리까지 지움, 0.3이면 작게 남김 */
  constructor(private ratio = 3, private minOpen = 0.006, private closed = 0.2) {}

  process(x: Float32Array, next?: Float32Array): Float32Array {
    const y = new Float32Array(x.length);
    const W = 320;
    // 20ms 앞을 미리 봅니다: 'ㅉ·ㄱ' 같은 짧은 자음 시작이 문턱이 열리기 전에 깎이면 '쪼금'이 '또뜸'처럼 들립니다.
    const levels: number[] = [];
    for (let i = 0; i < x.length; i += W) levels.push(rms(x.subarray(i, Math.min(x.length, i + W))));
    for (let i = 0, w = 0; i < x.length; i += W, w++) {
      const seg = x.subarray(i, Math.min(x.length, i + W));
      const level = Math.max(levels[w], levels[w + 1] ?? (next?.length ? rms(next.subarray(0, W)) : 0));
      // 잡음 수준: 내려갈 땐 빨리, 올라갈 땐 아주 천천히 (말소리를 잡음으로 착각하지 않게)
      this.floor = level < this.floor ? 0.7 * this.floor + 0.3 * level : Math.min(0.02, this.floor * 1.002);
      const open = level > Math.max(this.minOpen, this.floor * this.ratio);
      // 말 사이 짧은 틈(음절 사이 등)에서 닫혔다 열리면 말이 뚝뚝 끊겨 들립니다. 소리가 작아져도 0.25초는 열어 둡니다.
      if (open) this.hold = 12; else if (this.hold > 0) this.hold--;
      const target = open || this.hold > 0 ? 1 : 0;
      const step = target > this.g ? 0.5 : 0.03; // 빨리 열고(말 시작 보존), 천천히 닫음(말끝 보존)
      for (let k = 0; k < seg.length; k++) {
        this.g += (target - this.g) * step / W * 8;
        if (this.g < 0) this.g = 0; else if (this.g > 1) this.g = 1;
        y[i + k] = seg[k] * (this.closed + (1 - this.closed) * this.g);
      }
    }
    return y;
  }
}
