// 계산 방식 고르기: 말 분석과 목소리 만들기의 무거운 부분을 GPU나 NPU에서 계산합니다.
// 기본은 말 분석 NPU + 목소리 GPU (12-31 하린님). 켜지지 않거나 CPU를 고르면 예전과 똑같이 CPU로 계산합니다. 음높이·닮은 정도·음색 맞추기는 늘 CPU입니다.
import { resample, SR_16K } from './dsp';
import type { SessionLike, VoiceEngine } from './engine';
import { Standby } from './standby';

export type Device = 'cpu' | 'gpu' | 'npu';
export type Stage = 'vec' | 'voice';
export type Choice = Record<Stage, Device>;
export const CPU_ONLY: Choice = { vec: 'cpu', voice: 'cpu' };
export const DEFAULT_CHOICE: Choice = { vec: 'npu', voice: 'gpu' };

type Out = Awaited<ReturnType<SessionLike['run']>>;
/** modules/ort-lite의 Session.createPart로 연 것 */
export interface PartLike extends SessionLike {
  /** 같은 입력을 고른 곳과 CPU에서 계산한 결과 */
  compare(feeds: Record<string, any>): Promise<{ there: Float32Array; cpu: Float32Array }>;
  placement(): Promise<number[]>;
}

/** NPU는 소리 길이가 정해져야 해서, 통화와 실시간 변환의 조각 길이(10ms 단위)만 미리 준비합니다.
 *  통화: 앞 문맥 1.5초 + 조각 0.75초, 실시간: 앞 문맥 1초 + 조각 0.7초. 뒤쪽은 조각 + 잇는 0.1초 */
export const SHAPES = [{ window: 225, tail: 85 }, { window: 170, tail: 80 }];

/** 이보다 긴 소리(글 읽기, 10ms 단위)는 GPU를 골라도 예전처럼 CPU로 계산. 폰의 GPU에서는 통화·실시간 길이만 확인했음 */
const LONGEST = 300;
const isLong = (feeds: Record<string, any>) => (feeds.phone?.dims[1] ?? (feeds.audio?.dims[1] ?? 0) / 160) > LONGEST;

const sizeOf = (feeds: Record<string, any>) =>
  Object.keys(feeds).sort().map((k) => `${k}:${feeds[k].dims.join('x')}`).join(' ') + (feeds.rate ? ` r${feeds.rate.data[0].toFixed(4)}` : '');

/** 고른 곳에서 계산하는 세션. 준비한 길이가 아니거나 도중에 오류가 나면 CPU로 계산하고, 그 사실을 on에 남깁니다 */
export class DeviceSession implements SessionLike {
  /** 마지막 계산을 실제로 한 곳. cpu! 는 오류가 나서 CPU로 바꾼 것 */
  on = 'cpu';
  span?: readonly number[];
  /** 준비 중: 새 길이를 받아들이고, 오류를 숨기지 않고 그대로 냄 */
  preparing = true;
  private sizes = new Set<string>();
  private broken = false;
  last: Record<string, any> | null = null;

  constructor(private part: PartLike, private cpu: SessionLike, readonly device: Device, private onBroken: (why: string) => void = () => {}) {}

  async run(feeds: Record<string, any>): Promise<Out> {
    const size = sizeOf(feeds);
    if (this.broken || isLong(feeds) || (this.device === 'npu' && !this.preparing && !this.sizes.has(size))) {
      this.on = this.broken ? 'cpu!' : 'cpu';
      return this.onCpu(feeds);
    }
    try {
      const out = await this.part.run(feeds);
      this.span = this.part.span;
      if (this.preparing) { this.sizes.add(size); this.last = feeds; }
      this.on = this.device;
      return out;
    } catch (e) {
      if (this.preparing) throw e;
      this.broken = true;
      this.on = 'cpu!';
      this.onBroken((e as Error)?.message ?? String(e));
      this.close(); // 다시 쓰지 않으므로 메모리를 돌려줌
      return this.onCpu(feeds);
    }
  }

  private async onCpu(feeds: Record<string, any>): Promise<Out> {
    const out = await this.cpu.run(feeds);
    this.span = this.cpu.span;
    return out;
  }

  /** 준비할 때 마지막으로 넣은 소리로 고른 곳과 CPU를 비교 */
  compare() { return this.part.compare(this.last!); }
  placement() { return this.part.placement(); }
  private closed = false;
  close() { if (!this.closed) { this.closed = true; this.part.close?.(); } }
}

export type Measured = {
  choice: Choice;
  /** 통화 조각 하나의 시간(ms, 3번 평균): 말 분석, 목소리 만들기, 전체 (음색 맞추기 제외) */
  vec: number; voice: number; total: number;
  /** 비교에 쓴 소리: mine=폰에 등록한 내 녹음, test=시험음 (등록한 녹음이 없을 때) */
  source: 'mine' | 'test';
  /** 고른 곳마다: CPU 결과와 소리가 같은 정도(0~1), 발음이 같은 정도(0~1), 실제로 [고른 곳, CPU]에서 한 계산 수.
   *  여러 곳을 비교해 가장 나쁜 값을 씁니다 */
  parts: Partial<Record<Stage, { match: number; speech: number; there: number; cpu: number }>>;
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

/** 녹음에서 말소리가 가장 많은 곳을 겹치지 않게 최대 count곳 고릅니다 (통화 한 조각 길이씩) */
export function speechWindows(wav: Float32Array, frames: number, count = 4): Float32Array[] {
  const n = frames * 160;
  const level = (a: number) => { let e = 0; for (let i = a; i < a + 320; i++) e += wav[i] * wav[i]; return Math.sqrt(e / 320); };
  let peak = 0;
  for (let i = 0; i + 320 <= wav.length; i += 320) peak = Math.max(peak, level(i));
  if (peak < 0.005) return [];
  const spots: { at: number; talk: number }[] = [];
  for (let at = 0; at + n <= wav.length; at += n) {
    let talk = 0;
    for (let i = at; i + 320 <= at + n; i += 320) if (level(i) > peak * 0.1) talk++;
    if (talk * 320 > n / 3) spots.push({ at, talk });
  }
  return spots.sort((a, b) => b.talk - a.talk).slice(0, count).map((s) => wav.slice(s.at, s.at + n));
}

/** 두 결과가 같은 정도: width개씩 묶음(프레임)마다 비교해 평균. 1이면 똑같음 */
export function likeness(a: Float32Array, b: Float32Array, width = a.length): number {
  if (!a.length || a.length !== b.length) return 0;
  let sum = 0, n = 0;
  for (let s = 0; s + width <= a.length; s += width) {
    let ab = 0, aa = 0, bb = 0;
    for (let i = s; i < s + width; i++) { ab += a[i] * b[i]; aa += a[i] * a[i]; bb += b[i] * b[i]; }
    const v = ab / Math.sqrt(aa * bb + 1e-30);
    sum += Number.isFinite(v) ? v : 0; n++;
  }
  return sum / n;
}

/** 고른 방식을 엔진에 켭니다. 켜고 → 실제로 돌려 보고 → 어디서 계산했는지와 시간을 재서 돌려줍니다.
 *  speech: 비교에 쓸 실제 말소리(16kHz, 폰에 등록한 녹음). 폰 안에서만 쓰고 어디에도 저장하거나 보내지 않음.
 *  하나라도 켜지지 않으면 전부 CPU로 되돌리고 오류를 냅니다. */
export async function applyDevices(
  engine: VoiceEngine, choice: Choice,
  open: (stage: Stage, device: 'gpu' | 'npu') => Promise<PartLike>,
  onBroken: (stage: Stage, why: string) => void = () => {},
  speech: Float32Array | null = null,
): Promise<Measured> {
  // 고른 곳이 대신 계산하는 단계는 CPU용 모델을 닫아 두고, CPU로 계산하는 단계는 열어 둠
  const rest = async (c: Choice) => { for (const s of ['vec', 'voice'] as const) { const m = engine.cpu[s]; if (m instanceof Standby) await m.rest(c[s] !== 'cpu'); } };
  engine.setDevices({}); // 먼저 CPU로: 두 방식이 메모리를 같이 차지하지 않게
  const on: Partial<Record<Stage, DeviceSession>> = {};
  const run = (s: { window: number; tail: number }) => engine.convert(testSound(s.window), { tailFrames: s.tail });
  try {
    await rest(choice);
    for (const stage of ['vec', 'voice'] as const) {
      const device = choice[stage];
      if (device !== 'cpu') on[stage] = new DeviceSession(await open(stage, device), engine.cpu[stage], device, (why) => onBroken(stage, why));
    }
    engine.setDevices(on);
    const parts: Measured['parts'] = {};
    const { window, tail } = SHAPES[0];
    const mine = speech ? speechWindows(speech, window) : [];
    const source = mine.length ? 'mine' : 'test';
    const heard = async (audio: Float32Array) => (await engine.speechFeatures(resample(audio, engine.sr, SR_16K), true));
    for (const wav of Object.keys(on).length ? (mine.length ? mine : [testSound(window)]) : []) {
      await engine.convert(wav, { tailFrames: tail });
      for (const [stage, s] of Object.entries(on) as [Stage, DeviceSession][]) {
        const { there, cpu } = await s.compare();
        const p = (parts[stage] ??= { match: 1, speech: 1, there: 0, cpu: 0 });
        p.match = Math.min(p.match, likeness(there, cpu));
        // 발음: 말 분석은 결과 자체가 발음 특징이라 프레임마다 비교. 목소리는 만들어진 두 소리를 다시 말 분석에 넣어 비교
        const [a, b, c] = stage === 'vec' ? [there, cpu, engine.featWidth] : await (async () => { const x = await heard(there), y = await heard(cpu); return [x.data, y.data, x.c] as const; })();
        p.speech = Math.min(p.speech, likeness(a, b, c || undefined));
      }
    }
    if (!Object.keys(on).length) await run(SHAPES[0]);
    for (const [stage, s] of Object.entries(on) as [Stage, DeviceSession][]) {
      const [there = 0, cpu = 0] = await s.placement();
      if (!there) throw new Error(`${s.device.toUpperCase()}에서 계산되지 않고 CPU에서 계산됐어요`);
      Object.assign(parts[stage]!, { there, cpu });
    }
    for (const s of SHAPES.slice(1)) await run(s);
    for (const s of Object.values(on)) { s.preparing = false; s.last = null; }
    let vec = 0, voice = 0, total = 0;
    for (let i = 0; i < 3; i++) {
      const t0 = Date.now();
      await run(SHAPES[0]);
      total += (Date.now() - t0) / 3; vec += engine.lastTiming.vec / 3; voice += engine.lastTiming.voice / 3;
    }
    engine.hold(false); // 비교하느라 연 CPU용 모델은 다시 닫음
    return { choice, vec: Math.round(vec), voice: Math.round(voice), total: Math.round(total), source, parts };
  } catch (e) {
    engine.setDevices({});
    for (const s of Object.values(on)) s.close();
    await rest(CPU_ONLY);
    throw e;
  }
}

/** 앱을 켤 때: 지금 엔진은 CPU로 계속 쓰면서 뒤에서 choice를 준비하고, 다 되면 바꿔 끼웁니다 (비교와 시간 재기는 안 함).
 *  alive가 false면(그사이 모델을 바꿈) 버립니다. 켜지지 않으면 CPU 그대로 두고 오류를 냅니다. 켰으면 true */
export async function startDevices(
  engine: VoiceEngine, choice: Choice,
  open: (stage: Stage, device: 'gpu' | 'npu') => Promise<PartLike>,
  onBroken: (stage: Stage, why: string) => void = () => {},
  alive: () => boolean = () => true,
): Promise<boolean> {
  const on: Partial<Record<Stage, DeviceSession>> = {};
  const drop = () => { for (const s of Object.values(on)) s.close(); };
  try {
    for (const stage of ['vec', 'voice'] as const) {
      const device = choice[stage];
      if (device !== 'cpu') on[stage] = new DeviceSession(await open(stage, device), engine.cpu[stage], device, (why) => onBroken(stage, why));
    }
    const twin = engine.twin(on);
    for (const [i, s] of SHAPES.entries()) {
      if (!alive()) { drop(); return false; }
      await twin.convert(testSound(s.window), { tailFrames: s.tail });
      if (i === 0) for (const d of Object.values(on)) if (!(await d.placement())[0]) throw new Error(`${d.device.toUpperCase()}에서 계산되지 않고 CPU에서 계산됐어요`);
    }
    if (!alive()) { drop(); return false; }
    for (const s of Object.values(on)) { s.preparing = false; s.last = null; }
    engine.setDevices(on);
    for (const stage of ['vec', 'voice'] as const) { const m = engine.cpu[stage]; if (on[stage] && m instanceof Standby) await m.rest(true); }
    return true;
  } catch (e) { drop(); throw e; }
}
