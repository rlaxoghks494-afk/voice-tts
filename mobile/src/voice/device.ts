// 계산 방식: 말 분석과 목소리 만들기의 무거운 부분을 NPU와 GPU에서 계산합니다. 음높이·닮은 정도·음색 맞추기는 늘 CPU입니다.
// 조합은 NPU + GPU(기본)와 NPU + NPU 두 가지 (12-31 하린님). NPU + GPU는 GPU가 느려지거나 멈추면 NPU + NPU로 저절로 바뀝니다.
// CPU는 고르는 조합이 아니라 마지막 안전장치: 준비가 끝나기 전, 준비하지 않은 길이, NPU도 안 될 때만 씁니다.
import { resample, SR_16K } from './dsp';
import type { SessionLike, VoiceEngine } from './engine';
import { Standby } from './standby';
import { CONTEXT_FRAMES, JOIN_FRAMES } from './stream';

export type Device = 'gpu' | 'npu';
export type Stage = 'vec' | 'voice';
/** 말 분석은 늘 NPU, 목소리 만들기는 GPU나 NPU */
export type Choice = { vec: 'npu'; voice: Device };
export const DEFAULT_CHOICE: Choice = { vec: 'npu', voice: 'gpu' };
export const NPU_ONLY: Choice = { vec: 'npu', voice: 'npu' };

type Out = Awaited<ReturnType<SessionLike['run']>>;
/** modules/ort-lite의 Session.createPart로 연 것 */
export interface PartLike extends SessionLike {
  /** 같은 입력을 고른 곳과 CPU에서 계산한 결과 */
  compare(feeds: Record<string, any>): Promise<{ there: Float32Array; cpu: Float32Array }>;
  placement(): Promise<number[]>;
}

/** NPU는 소리 길이가 정해져야 해서, 통화(0.75초 조각)와 실시간 변환(0.7초 조각)의 길이(10ms 단위)만 미리 준비합니다.
 *  window: 앞 문맥 + 조각, tail: 조각 + 잇는 0.1초 */
export const SHAPES = [75, 70].map((block) => ({ window: CONTEXT_FRAMES + block, tail: block + JOIN_FRAMES }));

/** 이보다 긴 소리(글 읽기, 10ms 단위)는 GPU를 골라도 예전처럼 CPU로 계산. 폰의 GPU에서는 통화·실시간 길이만 확인했음 */
const LONGEST = 300;
const isLong = (feeds: Record<string, any>) => (feeds.phone?.dims[1] ?? (feeds.audio?.dims[1] ?? 0) / 160) > LONGEST;

const sizeOf = (feeds: Record<string, any>) =>
  Object.keys(feeds).sort().map((k) => `${k}:${feeds[k].dims.join('x')}`).join(' ') + (feeds.rate ? ` r${feeds.rate.data[0].toFixed(4)}` : '');

/** 조각 하나에 걸린 시간이 조각 길이의 이만큼을 연달아 이 횟수 넘기면 느려진 것으로 봄.
 *  폴드8 1.0.26 기록에서 NPU + GPU는 뜨거울 때도 0.75초 조각에 보통 0.42초, 최대 0.59초(79%)라 평소에는 바뀌지 않음 */
const SLOW_SHARE = 0.85, SLOW_TIMES = 2;

/** 고른 곳에서 계산하는 세션. 준비한 길이가 아니거나 오류가 나거나 느려지면 backup이 이어서 계산하고, 그 사실을 on에 남깁니다.
 *  목소리의 backup은 GPU → NPU → CPU 순서, 말 분석은 NPU → CPU */
export class DeviceSession implements SessionLike {
  /** 마지막 계산을 실제로 한 곳. 뒤에 !가 붙으면 오류가 나서, ~가 붙으면 느려져서 바꾼 것 */
  on = 'cpu';
  span?: readonly number[];
  /** 준비 중: 새 길이를 받아들이고, 오류를 숨기지 않고 그대로 냄 */
  preparing = true;
  /** 준비하다가 이 세션에서 오류가 났음 */
  failed = false;
  /** 실제로 [고른 곳, CPU]에서 한 계산 수 */
  counts: number[] | null = null;
  private sizes = new Set<string>();
  private broken = false;
  private slow = false;
  private late = 0;
  last: Record<string, any> | null = null;

  /** onBroken의 next: 이제부터 대신 계산할 곳 */
  constructor(private part: PartLike, private backup: SessionLike, readonly device: Device, private onBroken: (why: string, next: 'npu' | 'cpu') => void = () => {}) {}

  private get spare(): DeviceSession | null { return this.backup instanceof DeviceSession && !this.backup.broken ? this.backup : null; }
  private ready(feeds: Record<string, any>) { return !this.broken && !isLong(feeds) && (this.device === 'gpu' || this.preparing || this.sizes.has(sizeOf(feeds))); }

  async run(feeds: Record<string, any>): Promise<Out> {
    if (!this.ready(feeds) || (this.slow && this.spare?.ready(feeds))) return this.runBackup(feeds);
    try {
      const out = await this.part.run(feeds);
      this.span = this.part.span;
      if (this.preparing) { this.sizes.add(sizeOf(feeds)); this.last = feeds; }
      this.on = this.device;
      return out;
    } catch (e) {
      if (this.preparing) { this.failed = true; throw e; }
      this.broken = true;
      this.onBroken((e as Error)?.message ?? String(e), this.spare ? 'npu' : 'cpu');
      this.shut(); // 다시 쓰지 않으므로 메모리를 돌려줌
      return this.runBackup(feeds);
    }
  }

  private async runBackup(feeds: Record<string, any>): Promise<Out> {
    const out = await this.backup.run(feeds);
    this.span = this.backup.span;
    const on = this.backup instanceof DeviceSession ? this.backup.on : 'cpu';
    this.on = on.endsWith('!') ? on : on + (this.broken ? '!' : this.slow ? '~' : '');
    return out;
  }

  /** GPU가 만든 조각의 전체 시간을 알려 줌. 연달아 밀릴 것 같으면 다음 조각부터 NPU로 바꾸고 true.
   *  말하는 도중 오가지 않게, 바꾼 뒤에는 통화·실시간이 끝날 때까지 그대로 둠 */
  watch(ms: number, blockMs: number): boolean {
    if (this.slow || this.on !== 'gpu' || !this.spare) { this.late = 0; return false; }
    this.late = ms > blockMs * SLOW_SHARE ? this.late + 1 : 0;
    return (this.slow = this.late >= SLOW_TIMES);
  }
  /** 통화·실시간을 새로 시작할 때: 다시 GPU부터 */
  restart() { this.slow = false; this.late = 0; }
  /** GPU가 멈춰도 NPU가 이어받을 수 있어 CPU용 모델을 열어 둘 필요가 없음 */
  get covered(): boolean { return this.device === 'gpu' && !this.broken && !!this.spare; }

  finish() { this.preparing = false; this.last = null; if (this.backup instanceof DeviceSession) this.backup.finish(); }
  /** 준비할 때 마지막으로 넣은 소리로 고른 곳과 CPU를 비교 */
  compare() { return this.part.compare(this.last!); }
  /** 어디서 계산했는지 세기(처음 한 번)와 비교용 모델 닫기 */
  async settle() { const n = await this.part.placement(); this.counts ??= n; return this.counts; }
  private closed = false;
  /** 이 세션만 닫음 (이어받을 backup은 그대로) */
  shut() { if (!this.closed) { this.closed = true; this.part.close?.(); } }
  close() { this.shut(); if (this.backup instanceof DeviceSession) this.backup.close(); }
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

type Open = (stage: Stage, device: Device) => Promise<PartLike>;
type OnBroken = (stage: Stage, device: Device, why: string, next: 'npu' | 'cpu') => void;
type Ready = {
  on: Record<Stage, DeviceSession>;
  /** 실제로 켜진 조합: GPU가 켜지지 않으면 NPU + NPU */
  choice: Choice;
  /** 켜지지 않은 곳과 이유 (소리는 나머지로 이어짐) */
  missing: { device: Device; why: string } | null;
};
const reason = (e: unknown) => (e as Error)?.message ?? String(e);

/** 고른 조합을 열고 통화·실시간 길이로 한 번씩 돌려 준비합니다. 엔진은 건드리지 않으므로 그동안 변환을 계속할 수 있음.
 *  NPU + GPU면 GPU가 멈추거나 느려질 때 이어받을 NPU도 같이 준비. alive가 false가 되면 버리고 null */
async function prepare(engine: VoiceEngine, want: Choice, open: Open, onBroken: OnBroken, alive: () => boolean): Promise<Ready | null> {
  const opened: DeviceSession[] = [];
  const make = async (stage: Stage, device: Device, backup: SessionLike) => {
    const s = new DeviceSession(await open(stage, device), backup, device, (why, next) => onBroken(stage, device, why, next));
    opened.push(s);
    return s;
  };
  const gone = new Error('그사이 모델을 바꿨어요');
  const warm = async (on: Record<Stage, DeviceSession>) => {
    const twin = engine.twin(on);
    for (const s of SHAPES) {
      if (!alive()) throw gone;
      await twin.convert(testSound(s.window), { tailFrames: s.tail });
      for (const d of [on.vec, on.voice]) if (!d.counts && !(await d.settle())[0]) { d.failed = true; throw new Error(`${d.device.toUpperCase()}에서 계산되지 않고 CPU에서 계산됐어요`); }
    }
    if (!alive()) throw gone;
  };
  try {
    const vec = await make('vec', 'npu', engine.cpu.vec);
    let missing: Ready['missing'] = null;
    const voiceOn = async (device: Device, backup: SessionLike) => {
      let s: DeviceSession | null = null;
      try {
        s = await make('voice', device, backup);
        await warm({ vec, voice: s });
        return s;
      } catch (e) {
        if (vec.failed || e === gone) throw e; // 말 분석이 안 되면 두 조합 모두 안 됨
        s?.shut();
        missing = { device, why: reason(e) };
        return null;
      }
    };
    const npu = await voiceOn('npu', engine.cpu.voice);
    const gpu = want.voice === 'gpu' ? await voiceOn('gpu', npu ?? engine.cpu.voice) : null;
    const voice = gpu ?? npu;
    if (!voice) throw new Error((missing as Ready['missing'])?.why);
    return { on: { vec, voice }, choice: { vec: 'npu', voice: voice.device }, missing };
  } catch (e) {
    for (const s of opened) s.close();
    if (e === gone) return null;
    throw e;
  }
}

/** CPU용 모델을 닫아 두거나(true, 쓸 때만 엶) 열어 둠(false) */
const rest = async (engine: VoiceEngine, on: boolean) => { for (const m of [engine.cpu.vec, engine.cpu.voice]) if (m instanceof Standby) await m.rest(on); };

/** 고른 방식을 엔진에 켭니다. 켜고 → 실제로 돌려 보고 → 어디서 계산했는지와 시간을 재서 돌려줍니다.
 *  speech: 비교에 쓸 실제 말소리(16kHz, 폰에 등록한 녹음). 폰 안에서만 쓰고 어디에도 저장하거나 보내지 않음.
 *  켜지지 않으면 CPU로 되돌리고 오류를 냅니다. */
export async function applyDevices(
  engine: VoiceEngine, want: Choice, open: Open, onBroken: OnBroken = () => {}, speech: Float32Array | null = null,
): Promise<Measured & { missing: Ready['missing'] }> {
  engine.setDevices({}); // 먼저 닫기: 두 방식이 메모리를 같이 차지하지 않게
  try {
    const { on, choice, missing } = (await prepare(engine, want, open, onBroken, () => true))!;
    engine.setDevices(on);
    const parts: Measured['parts'] = {};
    const { window, tail } = SHAPES[0];
    const mine = speech ? speechWindows(speech, window) : [];
    const source = mine.length ? 'mine' : 'test';
    const heard = async (audio: Float32Array) => (await engine.speechFeatures(resample(audio, engine.sr, SR_16K), true));
    const both = Object.entries(on) as [Stage, DeviceSession][];
    for (const wav of mine.length ? mine : [testSound(window)]) {
      await engine.convert(wav, { tailFrames: tail });
      for (const [stage, s] of both) {
        const { there, cpu } = await s.compare();
        const p = (parts[stage] ??= { match: 1, speech: 1, there: s.counts![0], cpu: s.counts![1] ?? 0 });
        p.match = Math.min(p.match, likeness(there, cpu));
        // 발음: 말 분석은 결과 자체가 발음 특징이라 프레임마다 비교. 목소리는 만들어진 두 소리를 다시 말 분석에 넣어 비교
        const [a, b, c] = stage === 'vec' ? [there, cpu, engine.featWidth] : await (async () => { const x = await heard(there), y = await heard(cpu); return [x.data, y.data, x.c] as const; })();
        p.speech = Math.min(p.speech, likeness(a, b, c || undefined));
      }
    }
    for (const [, s] of both) { await s.settle(); s.finish(); }
    let vec = 0, voice = 0, total = 0;
    for (let i = 0; i < 3; i++) {
      const t0 = Date.now();
      await engine.convert(testSound(window), { tailFrames: tail });
      total += (Date.now() - t0) / 3; vec += engine.lastTiming.vec / 3; voice += engine.lastTiming.voice / 3;
    }
    engine.hold(false);
    await rest(engine, true); // 비교하느라 연 CPU용 모델은 다시 닫음
    return { choice, vec: Math.round(vec), voice: Math.round(voice), total: Math.round(total), source, parts, missing };
  } catch (e) {
    engine.setDevices({});
    await rest(engine, false);
    throw e;
  }
}

/** 앱을 켤 때: 지금 엔진은 CPU로 계속 쓰면서 뒤에서 want를 준비하고, 다 되면 바꿔 끼웁니다 (비교와 시간 재기는 안 함).
 *  alive가 false면(그사이 모델을 바꿈) 버리고 null. 켜지지 않으면 CPU 그대로 두고 오류를 냅니다 */
export async function startDevices(
  engine: VoiceEngine, want: Choice, open: Open, onBroken: OnBroken = () => {}, alive: () => boolean = () => true,
): Promise<Omit<Ready, 'on'> | null> {
  const r = await prepare(engine, want, open, onBroken, alive);
  if (!r) return null;
  r.on.vec.finish(); r.on.voice.finish();
  engine.setDevices(r.on);
  await rest(engine, true);
  return { choice: r.choice, missing: r.missing };
}
