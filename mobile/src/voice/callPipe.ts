import { appState, callLog, perfInfo, reportWork } from './callLog';
import { fromByteArray, toByteArray } from 'base64-js';
import { concat, InputLevel, resample, NoiseGate } from './dsp';
import { PitchTracker, type ConvertOptions, type VoiceEngine } from './engine';
import { CONTEXT_FRAMES, JOIN_FRAMES, StreamProcessor } from './stream';
import { RunSummary } from './summary';
import { Brightness, EqMatcher, type Tone, type VoiceProfile, DeEsser } from './timbre';

export type Packet = { key: string; seq: number; rate?: number; pcm: string; phone?: boolean; mic?: string };
export type CallSettings = {
  engine: VoiceEngine | null; profile: VoiceProfile | null;
  tone: Tone; indexRate: number; semitones: number;
  /** 주변 소리 막기 (옵션, 기본 꺼짐): 내 말소리보다 작은 TV·바람 소리는 변환하지 않고 조용히 보냅니다 */
  ambientGate?: boolean;
  /** 조각 길이 (10ms 단위): 50 = 0.5초(기본), 75, 100. 길수록 덜 끊기고 더 늦게 나감 */
  chunk?: number;
};

/** 줄을 서서 기다리는 조각 */
type Job = { packet: Packet; settings: CallSettings };

function converter(engine: VoiceEngine, profile: VoiceProfile | null, chunk = 50, waiting: () => Job[] = () => []) {
  const pitchTracker = new PitchTracker();
  const eq = profile?.bands?.length ? new EqMatcher(profile.bands, engine.sr) : null;
  const bright = new Brightness(engine.sr);
  const deEss = new DeEsser(engine.sr);
  const level = new InputLevel();
  // 문턱: 주변 소리 수준을 천천히 따라가다가 그보다 3배 넘게 큰 소리(내 말)만 통과. 닫히면 5%만 남김
  const gate = new NoiseGate(3, 0.006, 0.05);
  let params: CallSettings;
  // 닮은 정도(인덱스)는 계산이 밀려도 끄지 않습니다. 폴드8에서 조각마다 13ms쯤이라 꺼도 빨라지지 않는데,
  // 한 번 느려지면 설정이 80%여도 계속 0%로 변환되던 것 (12-30 하린님)
  const options = (tailFrames: number, params: CallSettings): ConvertOptions => ({
    // 통화: 녹음 조각 섞기와 '가벼운 모드'는 빼고 1.0.8처럼 조각마다 0.06초 아낌 (12-29)
    tailFrames, pitchTracker, pitchCap: profile?.pitchHz, indexRate: params.indexRate, noMine: true, semitones: params.semitones,
    target: profile ?? undefined, expression: params.tone.expression, steady: params.tone.steady, whileVoice: ahead,
  });
  const proc = new StreamProcessor((samples, tailFrames) => engine.convert(samples, options(tailFrames, params)), engine.outHop, { blockFrames: chunk, contextFrames: chunk === 50 ? 50 : CONTEXT_FRAMES, stableJoin: true });
  const grouped = chunk !== 50;
  // 통화(0.75초 조각)는 앞 문맥 2초 (stream.ts CONTEXT_FRAMES, 실시간과 같게). 0.3초일 때는 이어 말하면 '바보'·'기능'이 뭉개져 늘렸습니다 (12-30, 12-31 하린님).
  // 문맥은 말 분석에만 더 쓰이고, 목소리는 내보낼 길이만 만듭니다. 말이 나가는 때는 그대로입니다.
  // 기본 전화(0.5초)는 1.0.5 그대로 0.5초
  // 긴 조각: 통화 쪽은 계속 0.5초씩 주고받고, 변환은 chunk만큼 모일 때마다 한 번에 합니다.
  // 나온 소리는 여기 쌓아 두고 0.5초씩 꺼내 보냅니다 (처음에 0.5초 무음을 깔아 늦게 나가는 대신 끊기지 않게).
  let fifo: Float32Array = new Float32Array(0);
  let primed = false;
  const pop = (rate: number) => {
    const n = rate / 2;
    if (!primed) { primed = true; fifo = concat([new Float32Array(n), fifo]); }
    const audio = new Int16Array(n);
    const m = Math.min(n, fifo.length);
    for (let i = 0; i < m; i++) audio[i] = Math.round(Math.max(-1, Math.min(1, fifo[i])) * 32767);
    fifo = fifo.slice(m);
    return new Uint8Array(audio.buffer);
  };
  const decode = (pcm: string) => {
    const bytes = toByteArray(pcm);
    if (bytes.length !== 16000) throw new Error('입력 길이 오류');
    return Float32Array.from(new Int16Array(bytes.buffer, bytes.byteOffset, 8000), v => v / 32768);
  };
  // 마이크 소리 다듬기(주변 소리 막기, 크기 맞추기)는 앞 조각에서 이어지므로 들어온 순서대로 조각마다 한 번만 합니다.
  // 말 분석을 미리 하느라 먼저 다듬어 둔 조각은 그것을 그대로 씁니다
  const ready = new Map<number, Float32Array>(); // 조각 번호 → 다듬은 소리
  const clean = (seq: number, pcm: string, gated = false) => {
    const done = ready.get(seq);
    if (done) { ready.delete(seq); return done; }
    const raw = decode(pcm);
    return level.process(gated ? gate.process(raw) : raw);
  };
  /** 목소리를 GPU·NPU가 만드는 동안, 밀려서 기다리는 조각이 있으면 그 말 분석을 미리 시작합니다 */
  function ahead() {
    if (!engine.canPrepare) return;
    const jobs = waiting();
    if (jobs.length > 5) return; // 말소리도 건너뛸 만큼 밀렸으면 하지 않음
    const chunks: Float32Array[] = [];
    try {
      for (const { packet, settings } of jobs.slice(0, 2)) {
        // 조용한 조각은 건너뛸 수 있어 미리 하지 않음
        if (settings.engine !== engine || quiet(packet.pcm)) return;
        const x = clean(packet.seq, packet.pcm, settings.ambientGate);
        ready.set(packet.seq, x);
        chunks.push(x);
        const next = proc.peek(chunks);
        if (next) { engine.prepareNext(next.window, options(next.tailFrames, settings)); return; }
      }
    } catch { /* 잘못된 조각은 차례가 왔을 때 예전처럼 처리 */ }
  }
  const emit = (out: Float32Array, rate: number) => {
    if (eq) { eq.observe(out); out = eq.process(out); }
    const y = resample(bright.process(deEss.process(out), params.tone.brightness), engine.sr, rate);
    if (!y.every(Number.isFinite)) throw new Error('출력 오류');
    fifo = concat([fifo, y]);
  };
  const run = async (pcm: string, settings: CallSettings, seq: number, rate: number) => {
    if (rate !== 16000 && rate !== 48000) throw new Error("송신 형식 오류");
    params = settings;
    const input = clean(seq, pcm, settings.ambientGate);
    if (grouped) {
      for (const out of (await proc.feed(input)) as Float32Array[]) {
        emit(out, rate);
      }
      return pop(rate);
    }
    let [out] = await proc.feed(input);
    if (eq) { eq.observe(out); out = eq.process(out); }
    const y = resample(bright.process(deEss.process(out), params.tone.brightness), engine.sr, rate);
    // 첫 조각에서 다음 연결을 위해 남긴 길이만큼 앞에 무음을 둔다.
    const offset = seq === 0 ? JOIN_FRAMES * rate / 100 : 0;
    if (y.length + offset !== rate / 2 || !y.every(Number.isFinite)) throw new Error('출력 오류');
    const audio = new Int16Array(rate / 2);
    for (let i = 0; i < y.length; i++) audio[offset + i] = Math.round(Math.max(-1, Math.min(1, y[i])) * 32767);
    return new Uint8Array(audio.buffer);
  };
  /** 밀린 조각: 변환은 건너뛰고 앞 문맥으로만 씁니다. 음높이·음색 맞춤 상태는 그대로 이어 가서,
   *  다음 조각부터 같은 목소리로 계속됩니다. (변환하는 조각의 소리 처리는 바뀌지 않음) */
  const skip = async (seq: number, pcm: string, rate: number, keep = false): Promise<Uint8Array | null> => {
    const x = clean(seq, pcm, params?.ambientGate);
    // 긴 조각: 조용한 조각을 건너뛸 때, 모으던 직전 말소리(최대 0.25초)는 버리지 않고 마저 변환해서 내보냅니다.
    // (1.0.9~1.0.11은 이걸 버려서 말끝이 잘렸어요, 12-29)
    if (grouped && keep && !proc.idle) for (const out of await proc.flush()) emit(out, rate);
    proc.skip(x);
    return grouped ? pop(rate) : null; // 긴 조각은 쌓아 둔 소리를 먼저 보냄
  };
  return Object.assign(run, { skip, ahead, idle: () => proc.idle });
}

/** 말이 없는 조용한 조각인지 (원래 마이크 소리 기준, 약 -42dB 아래) */
/** 통화 전에 실제 통화와 똑같은 길이·설정으로 몇 번 돌려 둡니다. 빠른 계산(XNNPACK)은 처음 보는 길이마다
 *  준비 작업을 해서, 통화 첫 몇 초가 느리고 밀렸어요 (0.75초 조각은 첫 블록과 그다음 블록 길이가 달라요). */
export async function warmCall(engine: VoiceEngine, settings: CallSettings) {
  // 앱 통화(설정한 길이)와 기본 전화(0.5초) 둘 다
  for (const chunk of new Set([settings.chunk ?? 50, 50])) {
  const run = converter(engine, settings.profile, chunk);
  const x = new Int16Array(8000);
  for (let k = 0; k < 4; k++) {
    for (let i = 0; i < x.length; i++) x[i] = Math.round(3000 * Math.sin((k * 8000 + i) / 8) * Math.sin((k * 8000 + i) / 3000));
    await run(fromByteArray(new Uint8Array(x.buffer)), { ...settings, engine }, k, 16000);
  }
  }
}

export function quiet(pcm: string) {
  const b = toByteArray(pcm);
  const x = new Int16Array(b.buffer, b.byteOffset, b.length >> 1);
  let s = 0;
  for (let i = 0; i < x.length; i++) s += x[i] * x[i];
  return Math.sqrt(s / Math.max(1, x.length)) < 0.008 * 32768; // 1.0.5 값 (약 -42dB). 0.003으로 낮췄더니 잡음 섞인 말 사이를 못 건너뛰어 밀리다 말소리가 버려졌음 (12-28 되돌림)
}

/** hw=이 조각을 CPU/GPU/NPU가 실제로 계산한 ms (겹친 시간도 각각 셈), both=GPU가 늦어 NPU도 같은 조각을 만듦 */
/** 앱 기록용: par=말 분석과 음높이가 겹친 ms, ahead=앞 조각의 목소리를 만드는 동안 미리 한 말 분석이 겹친 ms */
export const overlapLog = (tm: VoiceEngine['lastTiming']) => `${tm.par === undefined ? '' : ` par=${tm.par}`}${tm.ahead === undefined ? '' : ` ahead=${tm.ahead}`}${tm.hw && tm.hw.cpu + tm.hw.gpu + tm.hw.npu ? ` hw=${Math.round(tm.hw.cpu)}/${Math.round(tm.hw.gpu)}/${Math.round(tm.hw.npu)}` : ''}${tm.both ? ' both' : ''}`;

/** GPU가 느려져 NPU로 바꿨으면 기록에 남김 (src/voice/device.ts) */
export function watchSpeed(engine: VoiceEngine, ms: number, blockMs: number) {
  const why = engine.watch?.(ms, blockMs);
  if (why) callLog(`C npu/gpu slow ${why} ms=${ms} block=${blockMs} -> npu/npu`);
}

export class CallPipe {
  private key = '';
  private convert?: ReturnType<typeof converter>;
  private queue = Promise.resolve();
  private next = 0;
  private chunk = 50;
  private engine: VoiceEngine | null = null;
  private line: Job[] = [];

  constructor(private deliver: (key: string, seq: number, pcm: Uint8Array) => void) {}

  reset(key: string) {
    if (this.convert) this.engine?.hold?.(false); // 통화가 끝나면 CPU용 모델은 닫아도 됨 (GPU·NPU를 골랐을 때)
    const sum = this.sum.text();
    if (sum) callLog(`A ${sum}`);
    this.sum = new RunSummary();
    this.lastMic = ''; // 새 연결이면 마이크도 다시 기록
    this.key = key;
    this.line = [];
    this.convert = undefined;
    this.next = 0;
    // (기다리는 수는 0으로 만들지 않음: 아직 줄에 남은 조각이 빠지면서 음수가 됐어요)
  }

  /** 아직 처리하지 못하고 기다리는 조각 수 */
  private waiting = 0;

  private lastMic = '';
  private sum = new RunSummary();
  push(packet: Packet, settings: CallSettings) {
    const { key, seq, pcm, rate = 48000, phone = false, mic = '' } = packet;
    // 쓰는 마이크가 바뀌면 통화 기록에 남김 (블루투스 마이크 옵션·이어폰 연결, 폰에서만 확인 가능)
    if (mic && mic !== this.lastMic) { callLog(`${phone ? 'P' : 'A'} mic=${mic}${this.lastMic ? ` (was ${this.lastMic})` : ''}`); this.lastMic = mic; }
    // 기본 전화도 앱 통화처럼 0.75초씩 묶어 계산 (앞 문맥 2초). 1초당 계산이 줄어 0.5초 안에 끝나게 (12-29 사용자 선택)
    const want = settings.chunk ?? 50;
    this.waiting++;
    if (key === this.key) this.line.push({ packet, settings });
    this.convert?.ahead();
    this.queue = this.queue.then(async () => {
      this.waiting--;
      if (this.line[0]?.packet === packet) this.line.shift();
      if (!key || key !== this.key) return;
      try {
        if (!settings.engine || seq !== this.next++) throw new Error('통화 전환 중단');
        // 계산이 밀려 뒤에 3조각 이상 기다리면, 이 조각은 무음으로 보내 따라잡습니다.
        // (그대로 두면 계속 밀리다가 '변환 지연'으로 멈춥니다. 2조각이면 너무 자주 건너뛰어 말이 뚝뚝 끊겼어요)
        // 밀렸을 때는 말 사이 조용한 조각부터 건너뛰고, 말소리 조각은 2.5초(5조각) 넘게 밀렸을 때만 버립니다.
        // (말소리를 버리면 "여/전히/끈/ㅎ키"처럼 음절이 빠져서)
        if (this.convert && this.chunk !== want) this.convert = undefined; // 조각 길이를 바꾸면 새로
        // 1.0.5 방식: 0.75초 묶음에서도 밀리면 조용한 조각을 건너뜀 (1.0.6에서 모으는 중엔 안 건너뛰게 했더니 못 따라잡고 쌓였음, 12-28 되돌림)
        this.sum.waited(this.waiting);
        if (this.convert && (this.waiting >= 5 || (this.waiting >= 1 && quiet(pcm)))) {
          this.sum.skipped(this.waiting >= 5 ? 'speech' : 'quiet');
          callLog(`${phone ? 'P' : 'A'} #${seq} wait=${this.waiting} skip=${this.waiting >= 5 ? 'speech' : 'quiet'}`);
          this.deliver(key, seq, (await this.convert.skip(seq, pcm, rate, this.waiting < 5)) ?? new Uint8Array(rate));
          return;
        }
        this.chunk = want;
        if (!this.convert) callLog(`${phone ? 'P' : 'A'} start chunk=${want} rate=${rate}`);
        if (!this.convert) { this.engine = settings.engine; this.engine.hold?.(true); }
        this.convert ??= converter(settings.engine, settings.profile, this.chunk, () => this.line);
        const t0 = Date.now();
        const result = await this.convert(pcm, settings, seq, rate);
        const tm = (settings.engine as { lastTiming?: VoiceEngine['lastTiming'] }).lastTiming ?? { vec: 0, index: 0, mine: 0, pitch: 0, voice: 0 };
        const ms = Date.now() - t0;
        const hint = tm.vec ? reportWork(this.chunk * 10, ms) : ''; // 모으기만 한 조각은 빼고 실제로 변환한 조각만
        const perf = perfInfo();
        if (tm.vec) this.sum.add(ms, tm, perf);
        // 단계별 시간(말 분석/인덱스/내 조각/음높이/목소리)과 앱이 앞에 있는지(active)·뒤에 있는지(background)
        callLog(`${phone ? 'P' : 'A'} #${seq} wait=${this.waiting} ms=${ms}${quiet(pcm) ? ' q' : ''} | vec=${tm.vec} idx=${tm.index} mine=${tm.mine} f0=${tm.pitch} voice=${tm.voice}${tm.on ? ` on=${tm.on}` : ''}${overlapLog(tm)} app=${appState()} ${perf}${hint}`);
        if (tm.vec) watchSpeed(settings.engine, ms, this.chunk * 10);
        if ('lastTiming' in settings.engine) settings.engine.lastTiming = { vec: 0, index: 0, mine: 0, pitch: 0, voice: 0 };
        if (key === this.key) this.deliver(key, seq, result);
      } catch (e) {
        callLog(`${phone ? 'P' : 'A'} #${seq} error ${(e as Error)?.message ?? e}`);
        if (key === this.key) {
          this.reset('');
          this.deliver(key, seq, new Uint8Array(0));
        }
      }
    });
    return this.queue;
  }
}
