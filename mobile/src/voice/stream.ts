// 실시간·긴 파일 변환: 16kHz 입력을 블록 단위로 (앞 문맥과 함께) 변환하고, 경계는 크로스페이드로 잇습니다.
import { concat, FRAME_HOP, rms } from './dsp';

/** 16kHz window를 받아, 뒤쪽 tailFrames(10ms 단위) 만큼의 출력(outHop*tailFrames 샘플)을 돌려줍니다. */
export type ConvertTail = (window: Float32Array, tailFrames: number) => Promise<Float32Array>;

// 마지막 100ms는 다음 창에서 문맥을 확보한 뒤 쓴다. 첫 20ms만 겹친다.
export const JOIN_FRAMES = 10;
export type StreamOptions = {
  stableJoin?: boolean;
  /** 방금 변환한 창에서 다음 조각의 앞 문맥에 남기지 않을 [시작, 끝) 샘플 (스피커 메아리) */
  forget?: () => [number, number][];
  blockFrames?: number;   // 한 번에 변환할 길이 (10ms 단위). 100 = 1초
  contextFrames?: number; // 앞쪽 문맥 길이. 길수록 자연스럽지만 느림
  fadeFrames?: number;    // 크로스페이드 길이
  silenceRms?: number;    // 이보다 조용하면 변환하지 않고 무음
};

/** 실시간과 통화가 같이 쓰는 앞 문맥 2초 (12-31 하린님). 바꾸면 GPU·NPU를 준비하는 길이(device.ts SHAPES)도 따라 바뀜 */
export const CONTEXT_FRAMES = 200;
/** 한 번에 변환할 길이 (10ms 단위): 통화 0.75초, 실시간 1초 (12-31 하린님). GPU·NPU는 이 길이로 준비함 */
export const CALL_BLOCK = 75;
export const REALTIME_BLOCK = 100;

/** 이만큼(초)까지는 보통 늦기라 그대로 둠: 계산 0.3~0.6초 + 재생 여유 0.3초 */
const NORMAL_DELAY = 1;
/** 실시간이 밀렸을 때 따라잡기 (12-31 유인나님): 말이 없어 변환하지 않은 조각에서, 늦어진 만큼만 뒤쪽의 완전한 무음을 잘라 냅니다.
 *  값이 정확히 0인 곳만 자르므로 작은 자음·받침·숨소리나 앞말의 끝은 남습니다. late: 이 조각이 나갈 때까지 늦어진 시간(초) */
export function catchUp(quiet: Float32Array, sr: number, late: number): Float32Array {
  const extra = Math.round((late - NORMAL_DELAY) * sr);
  if (extra < 0.2 * sr) return quiet;
  let end = quiet.length;
  while (end > 0 && end > quiet.length - extra && quiet[end - 1] === 0) end--;
  return quiet.subarray(0, end);
}

export class StreamProcessor {
  private pending: Float32Array = new Float32Array(0);
  private history: Float32Array = new Float32Array(0);
  private tail: Float32Array | null = null;
  private block: number;
  private context: number;
  private fadeIn: number;
  private fadeOut: number;
  private silence: number;
  private stable: boolean;
  private forget?: () => [number, number][];

  constructor(private convert: ConvertTail, private outHop: number, opts: StreamOptions = {}) {
    this.block = (opts.blockFrames ?? 40) * FRAME_HOP;
    this.context = (opts.contextFrames ?? 100) * FRAME_HOP;
    this.stable = !!opts.stableJoin;
    this.forget = opts.forget;
    const frames = this.stable ? JOIN_FRAMES : opts.fadeFrames ?? 4;
    this.fadeIn = frames * FRAME_HOP;
    this.fadeOut = frames * outHop;
    this.silence = opts.silenceRms ?? 0.005;
  }

  /** 새 입력을 넣고, 완성된 출력 블록들을 돌려줍니다. */
  async feed(chunk: Float32Array): Promise<Float32Array[]> {
    this.pending = concat([this.pending, chunk]);
    const out: Float32Array[] = [];
    while (this.pending.length >= this.block) {
      const block = this.pending.slice(0, this.block);
      this.pending = this.pending.slice(this.block);
      out.push(await this.process(block, true));
    }
    return out;
  }

  /** 밀렸을 때: 이 입력은 변환하지 않고 다음 블록의 앞 문맥으로만 씁니다 (상태는 그대로 이어 감) */
  /** 다음 블록을 채우려고 모아 둔 소리가 없는지 (건너뛰어도 말이 사라지지 않는 때) */
  get idle() { return this.pending.length === 0; }

  /** 이 입력들이 이어서 들어오면 다음에 변환할 창 (상태는 바꾸지 않음). 아직 모자라거나 조용해서 변환하지 않을 블록이면 null */
  peek(chunks: Float32Array[]): { window: Float32Array; tailFrames: number } | null {
    const block = concat([this.pending, ...chunks]).slice(0, this.block);
    if (block.length < this.block || peakRms(block) < this.silence) return null;
    const window = concat([this.history, block]);
    return { window, tailFrames: this.tailOf(window, block) };
  }

  private tailOf(window: Float32Array, block: Float32Array) {
    return (block.length + (window.length - block.length >= this.fadeIn ? this.fadeIn : 0)) / FRAME_HOP;
  }

  skip(chunk: Float32Array) {
    const window = concat([this.history, this.pending, chunk]);
    this.pending = new Float32Array(0);
    this.history = window.slice(Math.max(0, window.length - this.context));
    // 건너뛴 자리는 무음이므로, 다음 블록은 무음에서 이어지게 해서 길이를 그대로 맞춥니다
    if (this.tail) this.tail = new Float32Array(this.tail.length);
  }

  async flush(): Promise<Float32Array[]> {
    const out: Float32Array[] = [];
    if (this.pending.length) {
      const n = this.pending.length;
      const padded = new Float32Array(this.block);
      padded.set(this.pending);
      this.pending = new Float32Array(0);
      const hadTail = this.tail !== null;
      const res = await this.process(padded, false);
      // 덧붙인 무음 부분은 잘라내고 실제 소리 끝까지만
      const full = concat([res, this.tail ?? new Float32Array(0)]);
      const keep = (hadTail ? this.fadeOut : 0) + Math.round((n / FRAME_HOP) * this.outHop);
      out.push(full.slice(0, Math.min(keep, full.length)));
      this.tail = null;
    } else if (this.tail) {
      out.push(this.tail);
      this.tail = null;
    }
    return out;
  }

  private async process(block: Float32Array, gate: boolean): Promise<Float32Array> {
    const window = concat([this.history, block]);
    this.history = window.slice(Math.max(0, window.length - this.context));
    const blockOut = (block.length / FRAME_HOP) * this.outHop;
    let converted: Float32Array;
    // 블록 전체 평균이 아니라 20ms 단위의 가장 큰 소리로 판단합니다. 평균으로 보면 말끝의 작은
    // 음절('~습니다')이 뒤의 무음에 묻혀 통째로 지워졌습니다.
    if (gate && peakRms(block) < this.silence) {
      converted = new Float32Array(this.fadeOut + blockOut);
      if (this.tail) converted.set(this.tail); // 이전 소리 끝은 그대로 이어 줌
    } else {
      const haveFade = window.length - block.length >= this.fadeIn;
      const tailFrames = this.tailOf(window, block);
      converted = await this.convert(window, tailFrames);
      const cut = window.length - this.history.length;
      for (const [a, b] of this.forget?.() ?? []) this.history.fill(0, Math.max(0, a - cut), Math.max(0, b - cut));
      converted = fit(converted, tailFrames * this.outHop);
      if (!haveFade) converted = concat([new Float32Array(this.fadeOut), converted]);
    }
    const head = converted.subarray(0, this.fadeOut);
    const body = converted.subarray(this.fadeOut);
    let result: Float32Array;
    if (this.tail && this.stable) {
      // 새 창에서 파형이 가장 잘 맞는 지점을 찾는다. 위치 보정량은 블록마다 새로
      // 정하고, 이번 블록에서 쓴 만큼 다음 꼬리의 시작을 옮겨 중복 재생을 막는다.
      const n = 2 * this.outHop;
      const lag = matchPhase(this.tail, head, n);
      result = converted.slice(lag, lag + blockOut);
      for (let i = 0; i < n; i++) {
        const w = 0.5 - 0.5 * Math.cos(Math.PI * i / (n - 1));
        result[i] = this.tail[i] * (1 - w) + result[i] * w;
      }
      this.tail = new Float32Array(this.fadeOut);
      this.tail.set(converted.subarray(lag + blockOut));
      return result;
    }
    if (this.tail && this.fadeOut) {
      const mixed = new Float32Array(this.fadeOut);
      for (let i = 0; i < this.fadeOut; i++) {
        const r = i / this.fadeOut;
        mixed[i] = this.tail[i] * (1 - r) + head[i] * r;
      }
      result = concat([mixed, body.subarray(0, body.length - this.fadeOut)]);
    } else {
      result = body.slice(0, body.length - this.fadeOut);
    }
    this.tail = body.slice(body.length - this.fadeOut);
    return result;
  }
}

// 정규화 상호상관으로 14ms 이내만 탐색한다. 무음이나 관련 없는 소리는 이동하지 않는다.
function matchPhase(a: Float32Array, b: Float32Array, n: number) {
  const stride = Math.max(1, Math.floor(n / 160));
  let energy = 0;
  for (let i = 0; i < n; i += stride) energy += a[i] * a[i];
  if (energy < 1e-6 * n / stride) return 0;
  const score = (shift: number) => {
    let dot = 0, power = 0;
    for (let i = 0; i < n; i += stride) {
      const v = b[i + shift];
      dot += a[i] * v;
      power += v * v;
    }
    return dot / Math.sqrt(energy * power + 1e-12) - 0.04 * shift / n;
  };
  let best = 0, peak = Math.max(0.42, score(0));
  if (peak > 0.99) return 0;
  const limit = Math.floor(n * 0.7);
  for (let j = stride; j <= limit; j += stride) {
    const c = score(j);
    if (c > peak) { best = j; peak = c; }
  }
  const center = best;
  for (let j = Math.max(1, center - stride + 1); j <= Math.min(limit, center + stride - 1); j++) {
    const c = score(j);
    if (c > peak) { best = j; peak = c; }
  }
  return best;
}

function fit(x: Float32Array, n: number): Float32Array {
  if (x.length === n) return x;
  if (x.length > n) return x.subarray(x.length - n);
  const out = new Float32Array(n);
  out.set(x, n - x.length);
  return out;
}

/** 긴 파일을 한 번에 변환 (8초 블록 + 1초 문맥) */
export async function convertLong(convert: (window: Float32Array, tail: number, startFrame: number) => Promise<Float32Array>, outHop: number, wav16k: Float32Array,
  onProgress?: (ratio: number) => void): Promise<Float32Array> {
  const blockFrames = 800;
  let endFrame = 0;
  const proc = new StreamProcessor((window, tail) => {
    endFrame += blockFrames;
    return convert(window, tail, endFrame - window.length / FRAME_HOP);
  }, outHop, { blockFrames, contextFrames: 100, fadeFrames: 5, silenceRms: 0 });
  const parts: Float32Array[] = [];
  const step = blockFrames * FRAME_HOP;
  for (let i = 0; i < wav16k.length; i += step) {
    parts.push(...(await proc.feed(wav16k.subarray(i, i + step))));
    onProgress?.(Math.min(1, (i + step) / wav16k.length));
  }
  parts.push(...(await proc.flush()));
  return concat(parts);
}

function peakRms(x: Float32Array): number {
  let m = 0;
  for (let i = 0; i < x.length; i += 320) m = Math.max(m, rms(x.subarray(i, i + 320)));
  return m;
}
