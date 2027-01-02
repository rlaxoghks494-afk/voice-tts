// 재학습 없이 더 닮게: 내 목소리의 "평균 음색"과 "억양 폭"을 재 두고 변환 결과를 거기에 맞춥니다.

export const BAND_EDGES: number[] = (() => {
  // 80Hz ~ 8kHz를 로그 간격 24칸으로
  const n = 24, lo = Math.log2(80), hi = Math.log2(8000);
  return Array.from({ length: n + 1 }, (_, i) => Math.pow(2, lo + ((hi - lo) * i) / n));
})();
const NB = BAND_EDGES.length - 1;

/** 제자리 radix-2 FFT (길이는 2의 거듭제곱) */
export function fft(re: Float64Array, im: Float64Array) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len, wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const ar = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci;
        const ai = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
        re[i + k + len / 2] = re[i + k] - ar; im[i + k + len / 2] = im[i + k] - ai;
        re[i + k] += ar; im[i + k] += ai;
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
      }
    }
  }
}

/** 말소리가 있는 프레임만 모아 띠별 평균 세기(파워)를 구합니다. 결과와 프레임 수를 돌려줍니다. */
export function bandPower(x: Float32Array, sr: number, nfft = 1024): { bands: Float64Array; frames: number } {
  const bands = new Float64Array(NB);
  const hop = nfft / 2;
  const win = Float64Array.from({ length: nfft }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / nfft));
  const frames: { e: number; p: Float64Array }[] = [];
  const re = new Float64Array(nfft), im = new Float64Array(nfft);
  for (let s = 0; s + nfft <= x.length; s += hop) {
    let e = 0;
    for (let i = 0; i < nfft; i++) { const v = x[s + i]; e += v * v; re[i] = v * win[i]; im[i] = 0; }
    fft(re, im);
    const p = new Float64Array(NB);
    const cnt = new Float64Array(NB);
    for (let k = 1; k < nfft / 2; k++) {
      const f = (k * sr) / nfft;
      if (f < BAND_EDGES[0] || f >= BAND_EDGES[NB]) continue;
      let b = 0;
      while (f >= BAND_EDGES[b + 1]) b++;
      p[b] += re[k] * re[k] + im[k] * im[k];
      cnt[b]++;
    }
    // 샘플레이트가 달라도 비교할 수 있게 띠 안의 칸당 평균으로
    for (let b = 0; b < NB; b++) p[b] = cnt[b] ? p[b] / cnt[b] : 0;
    frames.push({ e, p });
  }
  if (!frames.length) return { bands, frames: 0 };
  const emax = Math.max(...frames.map((f) => f.e));
  let n = 0;
  for (const f of frames) {
    if (f.e < emax * 0.01) continue; // 조용한 프레임(숨, 잡음)은 빼기
    for (let b = 0; b < NB; b++) bands[b] += f.p[b];
    n++;
  }
  if (n) for (let b = 0; b < NB; b++) bands[b] /= n;
  return { bands, frames: n };
}

function exactlySilent(x: Float32Array): boolean {
  for (let i = 0; i < x.length; i++) if (x[i] !== 0) return false;
  return true;
}

/** 음색 맞추기의 무거운 계산을 폰의 네이티브(modules/ort-lite의 VoiceEq.kt)에 맡깁니다. 식은 아래 자바스크립트와 같아서
 *  소리는 그대로고, 0.75초 조각마다 0.1~0.2초 걸리던 것만 줄어듭니다. 연결 전이거나 실패하면 자바스크립트로 계산 (12-30 하린님) */
export type EqNative = {
  /** bandPower와 같은 계산. bands에 결과를 쓰고 프레임 수를 돌려줌 */
  eqBands(x: Float32Array, sr: number, nfft: number, edges: Float64Array, bands: Float64Array): number;
  /** input(앞 조각 끝 + 이번 조각)에 필터를 적용해 output에 씀 */
  eqFilter(taps: Float32Array, input: Float32Array, output: Float32Array): void;
};
let eqNative: EqNative | null = null;
export function setEqNative(n: EqNative | null) { eqNative = n; }
/** 네이티브로 계산했으면 결과, 못 했으면 null (한 번 실패하면 그 뒤로는 자바스크립트로) */
function tryNative<T>(f: (n: EqNative) => T): T | null {
  if (!eqNative) return null;
  try { return f(eqNative); } catch (e) {
    console.log(`EQ native off ${(e as Error)?.message ?? e}`);
    eqNative = null;
    return null;
  }
}
/** 변환 결과(32~48kHz)의 음색을 재는 창 길이. 1024로 재면 칸이 39Hz라 가장 낮은 띠들에 들어갈 칸이 없어 비었음 (01-01 유인나님 "따뜻한 느낌이 좀 부족") */
export const OUT_NFFT = 2048;
const EDGES64 = Float64Array.from(BAND_EDGES);

export type VoiceProfile = {
  pitchHz: number;   // 평소 높이
  mu: number;        // log2(음높이) 평균
  sd: number;        // log2(음높이) 퍼짐 (억양 폭)
  bands: number[];   // 평균 음색 (띠별 파워)
  /** 어떤 음높이 읽기·앱 버전으로 쟀는지. 지금 엔진과 다르면 저장해 둔 등록 녹음으로 다시 잼 */
  by?: string;
  /** 새로 등록했는데 모델이 안 열려 있어 말소리 조각을 아직 못 만듦: 다음에 모델을 열 때 보관한 녹음으로 만듦 */
  mineLater?: boolean;
  /** 등록 녹음을 이 모델로 한 번 변환해서 잰 결과 음색 (실시간·통화 음색 맞추기를 이 값으로 고정, 12-30 하린님) */
  outBands?: number[];
};

export function pitchStats(f0: ArrayLike<number>): { mu: number; sd: number; n: number } {
  const v: number[] = [];
  for (let i = 0; i < f0.length; i++) if (f0[i] > 0) v.push(Math.log2(f0[i]));
  if (v.length < 2) return { mu: 0, sd: 0, n: v.length };
  const mu = v.reduce((a, b) => a + b, 0) / v.length;
  const sd = Math.sqrt(v.reduce((a, b) => a + (b - mu) * (b - mu), 0) / v.length);
  return { mu, sd, n: v.length };
}

/** 노래처럼 음 폭이 내 말할 때보다 훨씬 넓으면(1.5배 이상) 노래로 봅니다 */
export function isSinging(from: { sd: number }, to: { sd: number }) {
  return to.sd > 0.01 && from.sd > to.sd * 1.5;
}

/** 음높이를 말하는 사람의 높이·억양 폭(from)에서 내 높이·억양 폭(to)으로 옮깁니다.
 *  노래는 멜로디(음 폭)를 그대로 두고 키(평균 높이)만 옮깁니다. 말 폭에 맞추면 멜로디가 눌려 음이 틀어졌어요. */
export function mapPitch(f0: Float32Array, from: { mu: number; sd: number }, to: { mu: number; sd: number }) {
  if (!from.mu || !to.mu) return;
  const r = isSinging(from, to) ? 1 : from.sd > 0.01 && to.sd > 0.01 ? Math.max(0.7, Math.min(1.4, to.sd / from.sd)) : 1;
  for (let i = 0; i < f0.length; i++) {
    if (f0[i] > 0) f0[i] = Math.pow(2, to.mu + (Math.log2(f0[i]) - from.mu) * r);
  }
}

/** 음색 맞추기 필터: 결과의 평균 음색을 내 평균 음색에 가깝게 (최대 ±6dB, 전체 크기는 그대로).
 *  짧은 FIR이라 실시간 조각에도 이어서 쓸 수 있습니다. */
export class EqMatcher {
  private out = new Float64Array(NB);
  private outFrames = 0;
  private taps: Float32Array | null = null;
  private state: Float32Array;

  constructor(private target: ArrayLike<number>, private sr: number, private nTaps = 129) {
    this.state = new Float32Array(nTaps - 1);
  }

  private fixed = false;
  /** 기록용: 띠마다 올리고 내리는 양(dB) */
  lastDb: number[] = [];

  /** 결과 음색을 미리 잰 값으로 고정: 이후 observe()는 무시 (조각마다 보정이 출렁이지 않게) */
  fix(outBands: ArrayLike<number>) {
    for (let b = 0; b < NB; b++) this.out[b] = outBands[b] ?? 0;
    this.outFrames = 1;
    this.taps = this.design();
    this.fixed = true;
  }

  /** 결과 소리를 보고 결과 쪽 평균 음색을 갱신합니다 (실시간은 조각마다 조금씩) */
  observe(y: Float32Array) {
    if (this.fixed) return;
    // 완전 무음도 원래 bandPower처럼 프레임 수를 누적해 이후 음색 가중치를 유지한다.
    const { bands, frames } = exactlySilent(y)
      ? { bands: new Float64Array(NB), frames: Math.max(0, Math.floor((y.length - OUT_NFFT) / (OUT_NFFT / 2)) + 1) }
      : tryNative((n) => {
      const b = new Float64Array(NB);
      return { bands: b, frames: n.eqBands(y, this.sr, OUT_NFFT, EDGES64, b) };
    }) ?? bandPower(y, this.sr, OUT_NFFT);
    if (!frames) return;
    const w = this.outFrames === 0 ? 1 : Math.min(0.3, frames / (this.outFrames + frames));
    for (let b = 0; b < NB; b++) this.out[b] = (1 - w) * this.out[b] + w * bands[b];
    this.outFrames += frames;
    this.taps = this.design();
  }

  /** 띠별 이득(dB)을 정하고, 그걸 짧은 선형 위상 FIR로 만듭니다 */
  private design(): Float32Array | null {
    const db = new Float64Array(NB);
    const has = new Uint8Array(NB);
    let ok = 0;
    for (let b = 0; b < NB; b++) {
      if (this.out[b] > 0 && this.target[b] > 0) { db[b] = 10 * Math.log10(this.target[b] / this.out[b]); has[b] = 1; ok++; }
    }
    if (ok < NB / 2) return null;
    // 전체 크기는 바꾸지 않도록 평균을 빼고, 이웃 띠끼리 부드럽게, ±6dB로 제한.
    // 잴 수 없던 띠는 평균에서도 빼고 이웃 띠를 따름: 0으로 치면 결과 소리가 작을수록 낮은 울림을 깎았음 (01-01 유인나님)
    const mean = db.reduce((a, b) => a + b, 0) / ok;
    const sm = new Float64Array(NB);
    for (let b = 0; b < NB; b++) {
      let s = 0, n = 0;
      for (let k = Math.max(0, b - 1); k <= Math.min(NB - 1, b + 1); k++) if (has[k]) { s += db[k] - mean; n++; }
      sm[b] = Math.max(-6, Math.min(6, n ? s / n : 0));
    }
    this.lastDb = Array.from(sm, (v) => Math.round(v * 10) / 10);
    // 3.5kHz 위(ㅅ·ㅊ·파열음 소리)는 키우지 않고 줄이기만: 키우면 치찰음이 쏘게 됩니다
    for (let b = 0; b < NB; b++) if (Math.sqrt(BAND_EDGES[b] * BAND_EDGES[b + 1]) > 3500) sm[b] = Math.min(0, sm[b]);
    const N = 512;
    const re = new Float64Array(N), im = new Float64Array(N);
    const centers = BAND_EDGES.slice(0, NB).map((e, i) => Math.sqrt(e * BAND_EDGES[i + 1]));
    for (let k = 0; k <= N / 2; k++) {
      const f = (k * this.sr) / N;
      let g: number;
      if (f <= centers[0]) g = sm[0];
      else if (f >= centers[NB - 1]) g = f > 9000 ? 0 : sm[NB - 1] * Math.max(0, (9000 - f) / (9000 - centers[NB - 1]));
      else {
        let b = 0;
        while (f > centers[b + 1]) b++;
        const t = (Math.log2(f) - Math.log2(centers[b])) / (Math.log2(centers[b + 1]) - Math.log2(centers[b]));
        g = sm[b] * (1 - t) + sm[b + 1] * t;
      }
      re[k] = Math.pow(10, g / 20);
      if (k > 0 && k < N / 2) re[N - k] = re[k];
    }
    // 실수·대칭 스펙트럼의 역변환 = 켤레 FFT / N
    fft(re, im);
    const h = new Float32Array(this.nTaps);
    const half = (this.nTaps - 1) / 2;
    for (let i = 0; i < this.nTaps; i++) {
      const idx = (i - half + N) % N;
      const win = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (this.nTaps - 1));
      h[i] = (re[idx] / N) * win;
    }
    return h;
  }

  /** 필터 적용 (조각 사이 상태를 이어 감). 아직 준비 전이면 그대로 돌려줍니다. */
  process(y: Float32Array): Float32Array {
    const h = this.taps;
    if (!h) return y;
    // 이전 필터의 꼬리까지 완전히 0일 때만 생략한다.
    if (exactlySilent(y) && exactlySilent(this.state)) return new Float32Array(y.length);
    const M = h.length;
    const buf = new Float32Array(M - 1 + y.length);
    buf.set(this.state, 0);
    buf.set(y, M - 1);
    const out = new Float32Array(y.length);
    if (!tryNative((n) => { n.eqFilter(h, buf, out); return true; })) {
      for (let n = 0; n < y.length; n++) {
        let s = 0;
        for (let k = 0; k < M; k++) s += h[k] * buf[n + M - 1 - k];
        out[n] = s;
      }
    }
    this.state = buf.slice(buf.length - (M - 1));
    return out;
  }
}

/** 목소리 밝기: 약 1.5kHz 위 소리를 dB만큼 올리거나 내립니다 (실시간 조각에도 이어서 씀) */
export class Brightness {
  private lp = 0;
  private a: number;
  constructor(sr: number, cutoff = 1500) {
    this.a = 1 - Math.exp((-2 * Math.PI * cutoff) / sr);
  }
  process(x: Float32Array, db: number): Float32Array {
    const g = Math.pow(10, db / 20) - 1;
    const y = new Float32Array(x.length);
    let lp = this.lp;
    for (let i = 0; i < x.length; i++) {
      lp += this.a * (x[i] - lp);
      y[i] = x[i] + g * (x[i] - lp);
    }
    this.lp = lp;
    return y;
  }
}

export type Tone = { expression: number; brightness: number; /** 떨림 줄이기 */ steady?: boolean };
export const DEFAULT_TONE: Tone = { expression: 1, brightness: 0 };

/** 치찰음 줄이기(디에서): ㅅ·ㅊ·ㅆ, 파열음처럼 4.5kHz 위 소리가 낮은 소리보다 훨씬 셀 때
 *  그 순간의 소리를 최대 6dB까지 줄입니다. 모음(낮은 소리가 센 곳)은 건드리지 않습니다.
 *  실시간 조각에도 이어서 씁니다. */
export class DeEsser {
  private lp = 0;
  private lp2 = 0;
  private envHi = 0;
  private envLo = 0;
  private g = 1;
  private a: number;
  private atk: number;
  private rel: number;
  constructor(sr: number, cutoff = 4500, private ratio = 1.5, private floor = 0.5) {
    this.a = 1 - Math.exp((-2 * Math.PI * cutoff) / sr);
    this.atk = 1 - Math.exp(-1 / (0.002 * sr));
    this.rel = 1 - Math.exp(-1 / (0.05 * sr));
  }
  process(x: Float32Array): Float32Array {
    const y = new Float32Array(x.length);
    let { lp, lp2, envHi, envLo, g } = this;
    for (let i = 0; i < x.length; i++) {
      lp += this.a * (x[i] - lp);
      lp2 += this.a * (lp - lp2); // 2단으로 걸러 높은 소리와 낮은 소리를 더 확실히 나눔
      const ah = Math.abs(x[i] - lp2), al = Math.abs(lp2);
      envHi += (ah > envHi ? this.atk : this.rel) * (ah - envHi);
      envLo += (al > envLo ? this.atk : this.rel) * (al - envLo);
      const limit = this.ratio * envLo + 1e-3;
      const want = envHi > limit ? Math.max(this.floor, limit / envHi) : 1;
      g += (want < g ? this.atk : this.rel) * (want - g);
      y[i] = x[i] * g;
    }
    Object.assign(this, { lp, lp2, envHi, envLo, g });
    return y;
  }
}
