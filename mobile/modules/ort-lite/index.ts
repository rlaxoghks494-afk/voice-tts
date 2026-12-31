// 직접 만든 ONNX 실행 모듈 (onnxruntime-android 자바 API 사용).
// VoiceEngine이 쓰는 모양(SessionLike, Tensor)에 맞춰 감쌉니다.
import { requireNativeModule } from 'expo-modules-core';

import { isLong, toFloat32 } from './convert';
export { toFloat32 };

type Native = {
  open(path: string, threads: number, fast: boolean, keep: boolean): Promise<number>;
  openPart(path: string, threads: number, stage: string, device: string): Promise<number>;
  partPlacement(id: number): Promise<number[]>;
  partCompare(id: number, lane: number): Promise<void>;
  partOutput(id: number, which: number): Uint8Array;
  partKeepOnly(id: number, index: number, lane: number): Promise<void>;
  lastSaved(): string;
  cleanSaved(): Promise<void>;
  lastFast(): boolean;
  inputNames(id: number): string[];
  setInput(id: number, name: string, type: string, dims: number[], data: Float32Array | BigInt64Array): void;
  run(id: number, shrink: boolean, lane: number): Promise<string[]>;
  lastRun(id: number): number[];
  after(ms: number): Promise<void>;
  outputDims(id: number): number[];
  outputDims(id: number, name: string): number[];
  outputData(id: number, name: string): Uint8Array;
  outputType(id: number, name: string): string;
  perfHint(blockMs: number, actualMs: number): string;
  close(id: number): void;
  fileSize(path: string): number;
  copyFile(from: string, to: string): Promise<number>;
  eqBands(x: Float32Array, sr: number, nfft: number, edges: Float64Array, bands: Float64Array): number;
  eqFilter(taps: Float32Array, input: Float32Array, output: Float32Array): void;
};

let native: Native | null = null;
// 빠른 계산(XNNPACK)은 뺐어요 (12-29 하린님: 이것 때문에 느렸음). 늘 기본 계산
/** 계산에 쓸 코어 수: 폴드8(8코어) 기준 6개. 나머지 2개는 통화 앱·소리 처리용 */
let cores = 6;
/** 다음에 여는 모델부터 적용 */
export function setComputeCores(n: number) { cores = n; }
/** 마지막으로 연 파일이 빠른 계산으로 열렸는지 */
export function lastFast(): boolean { try { return getNative().lastFast(); } catch { return false; } }
/** 마지막 모델을 연 방법 (앱 기록용): saved=저장해 둔 것, new=이번에 만듦, 그 밖은 예전처럼 연 이유 */
export function lastSaved(): string { try { return getNative().lastSaved(); } catch { return '?'; } }
/** 원래 모델이 지워진 저장본 치우기 */
export async function cleanSaved() { try { await getNative().cleanSaved(); } catch { /* 다음에 다시 */ } }
const getNative = () => (native ??= requireNativeModule<Native>('OrtLite'));

/** 음색 맞추기의 무거운 계산 (src/voice/timbre.ts의 EqNative) */
export const eqNative = {
  eqBands: (x: Float32Array, sr: number, nfft: number, edges: Float64Array, bands: Float64Array) => getNative().eqBands(x, sr, nfft, edges, bands),
  eqFilter: (taps: Float32Array, input: Float32Array, output: Float32Array) => getNative().eqFilter(taps, input, output),
};

/** 안드로이드 성능 힌트: 조각 길이와 걸린 시간을 폰에 알림 (src/voice/callLog.ts의 reportWork) */
export const perfHint = (blockMs: number, actualMs: number) => getNative().perfHint(Math.round(blockMs), Math.round(actualMs));

/** ms 뒤에 끝남 (앱이 뒤에 있어도 멈추지 않음) */
export const after = (ms: number): Promise<void> => getNative().after(Math.round(ms));

/** 파일을 끝까지 복사하고 바이트 수를 돌려줍니다 (content:// 도 됩니다). */
export function copyFile(from: string, to: string): Promise<number> {
  return getNative().copyFile(from, to);
}

/** 파일 크기(바이트). 확인용 */
export function fileSize(path: string): number {
  return getNative().fileSize(path);
}

export class Tensor {
  constructor(readonly type: 'float32' | 'int64', readonly data: Float32Array | BigInt64Array, readonly dims: readonly number[]) {}
}

export class Session {
  private queue: Promise<unknown> = Promise.resolve();
  /** 마지막 계산의 [시작, 끝] 시각(ms, 네이티브에서 잼). createPart로 연 것은 셋째로 앞부분(CPU)이 끝난 시각 */
  span: number[] = [];
  private constructor(private id: number, private lane = 0) {}

  /** keep: 이 폰에 맞게 정리한 모델을 저장해 두고 다음부터 그것으로 엶 (메모리·여는 시간 줄임, 결과는 같음)
   *  noFast: 빠른 계산(XNNPACK)을 이 모델만 끔 (.pth에서 만든 모델은 XNNPACK에서 꺼짐)
   *  lane: 계산하는 줄 (0=말 분석과 나머지, 1=음높이, 2=목소리 만들기, 3=GPU가 늦을 때 NPU로 만드는 목소리). 줄이 다르면 동시에 계산할 수 있음 */
  static async create(path: string, threads = 0, noFast = false, keep = false, lane = 0): Promise<Session> {
    return new Session(await getNative().open(path, threads || cores, false, keep), lane);
  }

  /** 모델의 무거운 뒷부분을 GPU나 NPU에서 계산하게 엽니다 (앞부분은 CPU). 안 되면 오류를 냅니다 */
  static async createPart(path: string, stage: 'vec' | 'voice', device: 'gpu' | 'npu'): Promise<Session> {
    return new Session(await getNative().openPart(path, cores, stage, device), stage !== 'voice' ? 0 : device === 'gpu' ? 2 : 3);
  }

  /** ms 뒤에 끝남 (앱이 뒤에 있어도 멈추지 않음) */
  after(ms: number): Promise<void> { return getNative().after(ms); }

  /** createPart로 연 모델: 지금까지 실제로 [GPU·NPU, CPU]에서 한 계산 수 */
  placement(): Promise<number[]> { return getNative().partPlacement(this.id); }

  /** 한 세션은 한 번에 하나씩만 계산합니다 (입력/출력 버퍼를 같이 쓰므로). */
  run(feeds: Record<string, Tensor>): Promise<Record<string, { data: Float32Array; dims: number[] }>> {
    const job = this.queue.then(() => this.runNow(feeds));
    this.queue = job.catch(() => {});
    return job;
  }

  private async runNow(feeds: Record<string, Tensor>) {
    const n = getNative();
    for (const [name, t] of Object.entries(feeds)) n.setInput(this.id, name, t.type, [...t.dims], t.data);
    const names = await n.run(this.id, isLong(feeds), this.lane);
    this.span = n.lastRun(this.id);
    const out: Record<string, { data: Float32Array; dims: number[] }> = {};
    for (const name of names) {
      out[name] = { data: toFloat32(n.outputData(this.id, name), n.outputType(this.id, name)), dims: n.outputDims(this.id, name) };
    }
    return out;
  }

  /** createPart로 연 모델: 무거운 뒷부분을 고른 곳(there)과 CPU(cpu)에서 각각 계산한 소리. 앞부분은 같은 것을 씀 (음질 확인용) */
  compare(feeds: Record<string, Tensor>): Promise<{ there: Float32Array; cpu: Float32Array }> {
    const job = this.queue.then(async () => {
      const n = getNative();
      for (const [name, t] of Object.entries(feeds)) n.setInput(this.id, name, t.type, [...t.dims], t.data);
      await n.partCompare(this.id, this.lane);
      return { there: toFloat32(n.partOutput(this.id, 0), 'float32'), cpu: toFloat32(n.partOutput(this.id, 1), 'float32') };
    });
    this.queue = job.catch(() => {});
    return job;
  }

  /** createPart로 연 NPU 모델: 처음 계산한 순서로 i번째 길이만 열어 두고 나머지는 닫음 (메모리). 다른 길이를 쓰면 그때 다시 엶 */
  keepOnly(i: number): Promise<void> {
    const job = this.queue.then(() => getNative().partKeepOnly(this.id, i, this.lane));
    this.queue = job.catch(() => {});
    return job;
  }

  /** 계산 중인 것이 끝난 뒤에 닫습니다 (계산 도중 닫으면 앱이 꺼질 수 있어요) */
  close() {
    const id = this.id;
    this.queue = this.queue.then(() => getNative().close(id)).catch(() => {});
  }
}
