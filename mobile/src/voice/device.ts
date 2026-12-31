// 계산 방식: 말 분석과 목소리 만들기의 무거운 부분을 NPU와 GPU에서 계산합니다. 음높이·닮은 정도·음색 맞추기는 늘 CPU입니다.
// 늘 NPU + GPU로 시작하고, GPU가 느려지거나 멈추면 NPU + NPU로 저절로 바뀝니다. 고르는 화면은 없음 (12-31 하린님).
// CPU는 마지막 안전장치: 준비가 끝나기 전, 준비하지 않은 길이, NPU도 안 될 때만 씁니다.
import type { SessionLike, VoiceEngine } from './engine';
import { Standby } from './standby';
import { CALL_BLOCK, CONTEXT_FRAMES, JOIN_FRAMES, REALTIME_BLOCK } from './stream';

export type Device = 'gpu' | 'npu';
export type Stage = 'vec' | 'voice';
type Out = Awaited<ReturnType<SessionLike['run']>>;
/** modules/ort-lite의 Session.createPart로 연 것 */
export interface PartLike extends SessionLike {
  /** 실제로 [고른 곳, CPU]에서 한 계산 수 */
  placement(): Promise<number[]>;
  /** ms 뒤에 끝남. JS 타이머는 앱이 뒤에 있으면(통화 중) 멈춰서 네이티브로 잼 */
  after(ms: number): Promise<void>;
  /** 같은 입력을 고른 곳(there)과 CPU(cpu)에서 계산한 소리. 모델의 무작위 잡음까지 같은 것을 씀 (음질 확인용) */
  compare(feeds: Record<string, any>): Promise<{ there: Float32Array; cpu: Float32Array }>;
  /** NPU: 준비한 길이 가운데 i번째(SHAPES 순서)만 열어 두고 나머지는 닫음 */
  keepOnly?(i: number): Promise<void>;
}

/** NPU는 소리 길이가 정해져야 해서, 통화(0.75초 조각)와 실시간 변환(1초 조각)의 길이(10ms 단위)만 미리 준비합니다.
 *  window: 앞 문맥 + 조각, tail: 조각 + 잇는 0.1초 */
export const SHAPES = [CALL_BLOCK, REALTIME_BLOCK].map((block) => ({ window: CONTEXT_FRAMES + block, tail: block + JOIN_FRAMES }));

/** 이보다 긴 소리(글 읽기, 10ms 단위)는 GPU를 골라도 예전처럼 CPU로 계산. 실시간의 앞 문맥 2초 + 조각 1초까지가 GPU */
const LONGEST = 300;
const isLong = (feeds: Record<string, any>) => (feeds.phone?.dims[1] ?? (feeds.audio?.dims[1] ?? 0) / 160) > LONGEST;

/** 만들 소리의 길이 (10ms 단위): voice.onnx는 뒤쪽 rate 비율만 만듦 */
const tailOf = (feeds: Record<string, any>) => { const t = feeds.phone.dims[1]; return t - Math.floor(t * (1 - feeds.rate.data[0])); };
/** NPU가 받는 크기. 목소리는 앞 문맥이 길든 짧든 NPU가 맡는 뒷부분의 크기가 만들 길이로만 정해져서 그것만 봄:
 *  통화·실시간을 시작하고 앞 문맥 2초가 차기 전(둘째 조각)부터 NPU를 쓸 수 있음 (12-31 유인나님) */
const sizeOf = (feeds: Record<string, any>) => (feeds.phone ? `voice ${tailOf(feeds)}` : `vec ${feeds.audio?.dims[1]}`);

// 느려졌다고 보는 기준 (조각 길이에 대한 비율). 폴드8 1.0.26 기록의 NPU + GPU는 첫 조각을 빼면 뜨거울 때도 0.75초 조각 전체가 최대 0.57초(76%),
// 3조각 평균은 최대 66%, 목소리 만들기만은 최대 0.30초(40%)라 평소에는 바뀌지 않음
/** 목소리 만들기가 이만큼 지나도 안 끝나면 기다리지 않고 같은 조각을 NPU로도 만듦 */
const VOICE_LIMIT = 0.5;
/** 한 조각 전체가 이만큼 걸리면 다음 조각부터 NPU */
const ONE_LIMIT = 0.85;
/** 최근 3조각 평균이 이만큼 걸리면 (점점 느려지는 흐름) 다음 조각부터 NPU */
const AVERAGE_LIMIT = 0.72;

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
  /** 통화·실시간의 첫 GPU 조각은 원래 한 번 느려서 (0.6~0.7초) 느려진 것으로 치지 않음 */
  private first = true;
  private recent: number[] = [];
  /** 기다리지 않고 NPU로 바꾼 이유 (다음 watch가 기록으로 돌려줌) */
  private took = '';
  /** 마지막 조각을 GPU와 NPU가 함께 만들었음 (기록용) */
  both = false;

  /** onBroken의 next: 이제부터 대신 계산할 곳 */
  constructor(private part: PartLike, private backup: SessionLike, readonly device: Device, private onBroken: (why: string, next: 'npu' | 'cpu') => void = () => {}) {}

  private get spare(): DeviceSession | null { return this.backup instanceof DeviceSession && !this.backup.broken ? this.backup : null; }
  private ready(feeds: Record<string, any>) { return !this.broken && !isLong(feeds) && (this.device === 'gpu' || this.preparing || this.sizes.has(sizeOf(feeds))); }

  async run(feeds: Record<string, any>): Promise<Out> {
    this.both = false;
    const spare = this.spare?.ready(feeds) ? this.spare : null;
    if (!this.ready(feeds) || (this.slow && spare)) return this.runBackup(feeds);
    if (spare && !this.preparing) return this.race(feeds, spare);
    try {
      const out = await this.part.run(feeds);
      this.span = this.part.span;
      if (this.preparing) this.sizes.add(sizeOf(feeds));
      this.on = this.device;
      return out;
    } catch (e) {
      if (this.preparing) { this.failed = true; throw e; }
      this.fail(e);
      return this.runBackup(feeds);
    }
  }

  private fail(e: unknown) {
    if (this.broken) return;
    this.broken = true;
    this.onBroken(reason(e), this.spare ? 'npu' : 'cpu');
    this.shut(); // 다시 쓰지 않으므로 메모리를 돌려줌
  }

  /** GPU로 만들되, 제때 안 끝나면 같은 조각을 NPU로도 만들어 먼저 끝난 것을 씁니다. 그 조각부터 바뀌므로 소리가 밀리지 않음 */
  private async race(feeds: Record<string, any>, spare: DeviceSession): Promise<Out> {
    const first = this.first;
    this.first = false;
    const run = (s: SessionLike) => s.run(feeds).then((out) => ({ s, out, e: null }), (e: unknown) => ({ s, out: null, e }));
    const gpu = run(this.part).then((r) => { if (!r.out) this.fail(r.e); return r; }); // 늦게 난 오류도 놓치지 않음
    // 조각 길이: 목소리 모델에 맡긴 뒤쪽 길이에서 잇는 0.1초를 뺀 것
    const block = (Math.floor(feeds.rate.data[0] * feeds.phone.dims[1]) - JOIN_FRAMES) * 10;
    const limit = Math.round(block * VOICE_LIMIT);
    let r = await Promise.race([gpu, this.part.after(limit).then(() => null, () => null)]);
    if (!r) {
      if (!first) { this.slow = true; this.took = `voice>${limit}`; }
      this.both = true;
      const npu = run(spare);
      r = await Promise.race([gpu, npu]);
      if (!r.out) r = await (r.s === spare ? gpu : npu);
    }
    if (!r.out) return this.runBackup(feeds);
    this.span = r.s.span;
    this.on = r.s === spare ? `${spare.on}~` : this.device;
    return r.out;
  }

  private async runBackup(feeds: Record<string, any>): Promise<Out> {
    const out = await this.backup.run(feeds);
    this.span = this.backup.span;
    const on = this.backup instanceof DeviceSession ? this.backup.on : 'cpu';
    this.on = on.endsWith('!') ? on : on + (this.broken ? '!' : this.slow ? '~' : '');
    return out;
  }

  /** GPU가 만든 조각의 전체 시간을 알려 줌. 느려져서 NPU로 바꿨으면 그 이유.
   *  말하는 도중 오가지 않게, 바꾼 뒤에는 통화·실시간이 끝날 때까지 그대로 둠 */
  watch(ms: number, blockMs: number): string {
    const took = this.took;
    this.took = '';
    if (took) return took;
    if (this.slow || this.on !== 'gpu' || !this.spare) { this.recent = []; return ''; }
    if (this.skipOne) { this.skipOne = false; return ''; }
    this.recent = [...this.recent, ms].slice(-3);
    const mean = this.recent.reduce((a, b) => a + b, 0) / 3;
    const why = ms > blockMs * ONE_LIMIT ? 'one' : this.recent.length === 3 && mean > blockMs * AVERAGE_LIMIT ? `avg3=${Math.round(mean)}` : '';
    this.slow = !!why;
    return why;
  }
  private skipOne = true;
  /** 통화·실시간을 새로 시작할 때: 다시 GPU부터 */
  restart() { this.slow = false; this.first = this.skipOne = true; this.recent = []; this.took = ''; }
  /** GPU가 멈춰도 NPU가 이어받을 수 있어 CPU용 모델을 열어 둘 필요가 없음 */
  get covered(): boolean { return this.device === 'gpu' && !this.broken && !!this.spare; }

  compare(feeds: Record<string, any>) { return this.part.compare(feeds); }
  /** 통화(0)나 실시간(1)에 쓸 길이의 NPU 모델만 열어 둠. 둘은 함께 쓰지 않으므로 메모리를 아낌 (12-31 유인나님).
   *  실패해도 다음 계산 때 필요한 길이를 다시 엶 */
  keepOnly(i: number) {
    if (this.device === 'npu' && !this.broken && !this.closed) void this.part.keepOnly?.(i).catch(() => {});
    if (this.backup instanceof DeviceSession) this.backup.keepOnly(i);
  }
  finish() { this.preparing = false; if (this.backup instanceof DeviceSession) this.backup.finish(); }
  /** 어디서 계산했는지 셈 (처음 한 번) */
  async settle() { return (this.counts ??= await this.part.placement()); }
  private closed = false;
  /** 이 세션만 닫음 (이어받을 backup은 그대로) */
  shut() { if (!this.closed) { this.closed = true; this.part.close?.(); } }
  close() { this.shut(); if (this.backup instanceof DeviceSession) this.backup.close(); }
}

/** 준비할 때 돌려 보는 말소리 비슷한 소리 (높이 150Hz, 음절처럼 오르내림) */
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

type Open = (stage: Stage, device: Device) => Promise<PartLike>;
/** 켜기 전에 음질을 확인함. 망가졌으면 그 이유, 괜찮으면 '' (src/voice/quality.ts) */
export type Judge = (stage: Stage, device: Device, session: DeviceSession) => Promise<string>;
type OnBroken = (stage: Stage, device: Device, why: string, next: 'npu' | 'cpu') => void;
type Ready = {
  on: Record<Stage, DeviceSession>;
  /** 목소리를 만드는 곳: GPU가 켜지지 않으면 NPU */
  voice: Device;
  /** 켜지지 않은 곳과 이유 (소리는 나머지로 이어짐) */
  missing: { device: Device; why: string } | null;
};
const reason = (e: unknown) => (e as Error)?.message ?? String(e);

/** NPU + GPU를 열고 통화·실시간 길이로 한 번씩 돌려 준비합니다. 엔진은 건드리지 않으므로 그동안 변환을 계속할 수 있음.
 *  GPU가 멈추거나 느려질 때 이어받을 NPU도 같이 준비. alive가 false가 되면 버리고 null */
async function prepare(engine: VoiceEngine, open: Open, onBroken: OnBroken, alive: () => boolean, ready: (vec: DeviceSession, voice: DeviceSession) => void, judge?: Judge): Promise<Ready | null> {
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
    let judged = false;
    const check = async (voice: DeviceSession) => {
      if (!judge) return;
      const vecBad = judged ? '' : await judge('vec', 'npu', vec);
      judged = true;
      if (vecBad) { vec.failed = true; throw new Error(vecBad); }
      const bad = await judge('voice', voice.device, voice);
      if (!alive()) throw gone;
      if (bad) throw new Error(bad);
    };
    const voiceOn = async (device: Device, backup: SessionLike) => {
      let s: DeviceSession | null = null;
      try {
        s = await make('voice', device, backup);
        await warm({ vec, voice: s });
        await check(s);
        return s;
      } catch (e) {
        if (vec.failed || e === gone) throw e; // 말 분석이 안 되면 두 조합 모두 안 됨
        s?.shut();
        missing = { device, why: reason(e) };
        return null;
      }
    };
    const npu = await voiceOn('npu', engine.cpu.voice);
    if (npu) ready(vec, npu); // GPU를 준비하는 동안은 NPU가 만듦
    const gpu = await voiceOn('gpu', npu ?? engine.cpu.voice);
    const voice = gpu ?? npu;
    if (!voice) throw new Error((missing as Ready['missing'])?.why);
    return { on: { vec, voice }, voice: voice.device, missing };
  } catch (e) {
    engine.setDevices({});
    for (const s of opened) s.close();
    if (e === gone) return null;
    throw e;
  }
}

/** 앱을 켤 때: 지금 엔진은 CPU로 계속 쓰면서 뒤에서 NPU, GPU 순서로 준비하고, 되는 대로 바꿔 끼웁니다 (GPU는 준비가 오래 걸려서).
 *  alive가 false면(그사이 모델을 바꿈) 버리고 null. 켜지지 않으면 CPU 그대로 두고 오류를 냅니다 */
export async function startDevices(
  engine: VoiceEngine, open: Open, onBroken: OnBroken = () => {}, alive: () => boolean = () => true, onNpu: () => void = () => {}, judge?: Judge,
): Promise<Omit<Ready, 'on'> | null> {
  const restCpu = () => { for (const m of [engine.cpu.vec, engine.cpu.voice]) if (m instanceof Standby) void m.rest(true); }; // CPU용 모델은 닫아 두고 쓸 때만 엶
  const use = (vec: DeviceSession, voice: DeviceSession) => {
    vec.finish(); voice.finish();
    engine.setDevices({ vec, voice });
    restCpu();
  };
  let npu: DeviceSession | null = null;
  const r = await prepare(engine, open, onBroken, alive, (vec, voice) => { npu = voice; use(vec, voice); onNpu(); }, judge);
  if (!r) return null;
  if (!npu) use(r.on.vec, r.on.voice);
  else if (r.on.voice !== npu) { r.on.voice.finish(); engine.setVoice(r.on.voice); }
  if (judge) restCpu(); // 음질을 비교하느라 다시 연 것
  engine.keepOnly(); // 준비가 다 끝난 뒤에: 준비하는 동안은 두 길이를 번갈아 씀
  return { voice: r.voice, missing: r.missing };
}
