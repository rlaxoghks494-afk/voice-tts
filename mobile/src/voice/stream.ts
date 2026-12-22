// 실시간·긴 파일 변환: 16kHz 입력을 블록 단위로 (앞 문맥과 함께) 변환하고, 경계는 크로스페이드로 잇습니다.
import { concat, FRAME_HOP, rms } from './dsp';

/** 16kHz window를 받아, 뒤쪽 tailFrames(10ms 단위) 만큼의 출력(outHop*tailFrames 샘플)을 돌려줍니다. */
export type ConvertTail = (window: Float32Array, tailFrames: number) => Promise<Float32Array>;

export type StreamOptions = {
  blockFrames?: number;   // 한 번에 변환할 길이 (10ms 단위). 실시간 40 = 0.4초
  contextFrames?: number; // 앞쪽 문맥 길이. 길수록 자연스럽지만 느림
  fadeFrames?: number;    // 크로스페이드 길이
  silenceRms?: number;    // 이보다 조용하면 변환하지 않고 무음
};

export class StreamProcessor {
  private pending: Float32Array = new Float32Array(0);
  private history: Float32Array = new Float32Array(0);
  private tail: Float32Array | null = null;
  private block: number;
  private context: number;
  private fadeIn: number;
  private fadeOut: number;
  private silence: number;

  constructor(private convert: ConvertTail, private outHop: number, opts: StreamOptions = {}) {
    this.block = (opts.blockFrames ?? 40) * FRAME_HOP;
    this.context = (opts.contextFrames ?? 100) * FRAME_HOP;
    this.fadeIn = (opts.fadeFrames ?? 4) * FRAME_HOP;
    this.fadeOut = (opts.fadeFrames ?? 4) * outHop;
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
    const fadeFrames = this.fadeIn / FRAME_HOP;
    let converted: Float32Array;
    if (gate && rms(block) < this.silence) {
      converted = new Float32Array(this.fadeOut + blockOut);
      if (this.tail) converted.set(this.tail); // 이전 소리 끝은 그대로 이어 줌
    } else {
      const haveFade = window.length - block.length >= this.fadeIn;
      const tailFrames = block.length / FRAME_HOP + (haveFade ? fadeFrames : 0);
      converted = await this.convert(window, tailFrames);
      converted = fit(converted, tailFrames * this.outHop);
      if (!haveFade) converted = concat([new Float32Array(this.fadeOut), converted]);
    }
    const head = converted.subarray(0, this.fadeOut);
    const body = converted.subarray(this.fadeOut);
    let result: Float32Array;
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
