// 계산 방식 고르기 (시험용): 말 분석과 목소리 만들기의 무거운 부분을 GPU나 NPU에서 계산합니다.
// 기본(CPU)이면 이 파일의 어느 것도 쓰이지 않고 예전과 똑같이 계산합니다. 음높이·닮은 정도·음색 맞추기는 늘 CPU입니다.
import type { SessionLike, VoiceEngine } from './engine';

export type Device = 'cpu' | 'gpu' | 'npu';
export type Stage = 'vec' | 'voice';
export type Choice = Record<Stage, Device>;
export const CPU_ONLY: Choice = { vec: 'cpu', voice: 'cpu' };

type Out = Awaited<ReturnType<SessionLike['run']>>;
/** modules/ort-lite의 Session.createPart로 연 것 */
export interface PartLike extends SessionLike {
  match(feeds: Record<string, any>): Promise<number>;
  placement(): Promise<number[]>;
}

/** NPU는 소리 길이가 정해져야 해서, 통화와 실시간 변환의 조각 길이(10ms 단위)만 미리 준비합니다.
 *  통화: 앞 문맥 1.5초 + 조각 0.75초, 실시간: 앞 문맥 1초 + 조각 0.7초. 뒤쪽은 조각 + 잇는 0.1초 */
export const SHAPES = [{ window: 225, tail: 85 }, { window: 170, tail: 80 }];

const sizeOf = (feeds: Record<string, any>) =>
  Object.keys(feeds).sort().map((k) => `${k}:${feeds[k].dims.join('x')}`).join(' ') + (feeds.rate ? ` r${feeds.rate.data[0].toFixed(4)}` : '');

/** 고른 곳에서 계산하는 세션. 준비한 길이가 아니거나 도중에 오류가 나면 CPU로 계산하고, 그 사실을 on에 남깁니다 */
export class DeviceSession implements SessionLike {
  /** 마지막 계산을 실제로 한 곳. cpu! 는 오류가 나서 CPU로 바꾼 것 */
  on = 'cpu';
  /** 준비 중: 새 길이를 받아들이고, 오류를 숨기지 않고 그대로 냄 */
  preparing = true;
  private sizes = new Set<string>();
  private broken = false;
  last: Record<string, any> | null = null;

  constructor(private part: PartLike, private cpu: SessionLike, readonly device: Device, private onBroken: (why: string) => void = () => {}) {}

  async run(feeds: Record<string, any>): Promise<Out> {
    const size = sizeOf(feeds);
    if (this.broken || (this.device === 'npu' && !this.preparing && !this.sizes.has(size))) {
      this.on = this.broken ? 'cpu!' : 'cpu';
      return this.cpu.run(feeds);
    }
    try {
      const out = await this.part.run(feeds);
      if (this.preparing) { this.sizes.add(size); this.last = feeds; }
      this.on = this.device;
      return out;
    } catch (e) {
      if (this.preparing) throw e;
      this.broken = true;
      this.on = 'cpu!';
      this.onBroken((e as Error)?.message ?? String(e));
      return this.cpu.run(feeds);
    }
  }

  /** CPU로 계산한 것과 얼마나 같은지 (준비할 때 마지막으로 넣은 소리로). 1이면 똑같음 */
  match() { return this.part.match(this.last!); }
  placement() { return this.part.placement(); }
  private closed = false;
  close() { if (!this.closed) { this.closed = true; this.part.close?.(); } }
}

export type Measured = {
  choice: Choice;
  /** 통화 조각 하나의 시간(ms, 3번 평균): 말 분석, 목소리 만들기, 전체 (음색 맞추기 제외) */
  vec: number; voice: number; total: number;
  /** 고른 곳마다: CPU 결과와 같은 정도(0~1), 실제로 [고른 곳, CPU]에서 한 계산 수 */
  parts: Partial<Record<Stage, { match: number; there: number; cpu: number }>>;
};

/** 재는 데 쓰는 말소리 비슷한 소리 (높이 150Hz, 음절처럼 오르내림) */
export function testSound(frames: number): Float32Array {
  const x = new Float32Array(frames * 160);
  let phase = 0;
  for (let i = 0; i < x.length; i++) {
    const t = i / 16000;
    phase += (2 * Math.PI * (150 + 15 * Math.sin(2 * Math.PI * 1.3 * t))) / 16000;
    let v = 0;
    for (let h = 1; h <= 12; h++) v += Math.sin(h * phase) / h;
    x[i] = 0.12 * v * (0.55 + 0.45 * Math.sin(2 * Math.PI * 4 * t));
  }
  return x;
}

/** 고른 방식을 엔진에 켭니다. 켜고 → 실제로 돌려 보고 → 어디서 계산했는지와 시간을 재서 돌려줍니다.
 *  하나라도 켜지지 않으면 전부 CPU로 되돌리고 오류를 냅니다. */
export async function applyDevices(
  engine: VoiceEngine, choice: Choice,
  open: (stage: Stage, device: 'gpu' | 'npu') => Promise<PartLike>,
  onBroken: (stage: Stage, why: string) => void = () => {},
): Promise<Measured> {
  engine.setDevices({}); // 먼저 CPU로: 두 방식이 메모리를 같이 차지하지 않게
  const on: Partial<Record<Stage, DeviceSession>> = {};
  const run = (s: { window: number; tail: number }) => engine.convert(testSound(s.window), { tailFrames: s.tail });
  try {
    for (const stage of ['vec', 'voice'] as const) {
      const device = choice[stage];
      if (device !== 'cpu') on[stage] = new DeviceSession(await open(stage, device), engine.cpu[stage], device, (why) => onBroken(stage, why));
    }
    engine.setDevices(on);
    const parts: Measured['parts'] = {};
    await run(SHAPES[0]);
    for (const [stage, s] of Object.entries(on) as [Stage, DeviceSession][]) {
      const [there = 0, cpu = 0] = await s.placement();
      if (!there) throw new Error(`${s.device.toUpperCase()}에서 계산되지 않고 CPU에서 계산됐어요`);
      parts[stage] = { match: await s.match(), there, cpu };
    }
    for (const s of SHAPES.slice(1)) await run(s);
    for (const s of Object.values(on)) { s.preparing = false; s.last = null; }
    let vec = 0, voice = 0, total = 0;
    for (let i = 0; i < 3; i++) {
      const t0 = Date.now();
      await run(SHAPES[0]);
      total += (Date.now() - t0) / 3; vec += engine.lastTiming.vec / 3; voice += engine.lastTiming.voice / 3;
    }
    return { choice, vec: Math.round(vec), voice: Math.round(voice), total: Math.round(total), parts };
  } catch (e) {
    engine.setDevices({});
    for (const s of Object.values(on)) s.close();
    throw e;
  }
}
