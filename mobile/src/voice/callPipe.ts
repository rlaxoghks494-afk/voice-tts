import { fromByteArray, toByteArray } from 'base64-js';
import { InputLevel, resample, NoiseGate } from './dsp';
import { PitchTracker, type VoiceEngine } from './engine';
import { JOIN_FRAMES, StreamProcessor } from './stream';
import { Brightness, EqMatcher, type Tone, type VoiceProfile, DeEsser } from './timbre';

export type Packet = { key: string; seq: number; rate?: number; pcm: string };
export type CallSettings = {
  engine: VoiceEngine | null; profile: VoiceProfile | null;
  tone: Tone; indexRate: number; semitones: number;
  /** 주변 소리 막기 (옵션, 기본 꺼짐): 내 말소리보다 작은 TV·바람 소리는 변환하지 않고 조용히 보냅니다 */
  ambientGate?: boolean;
};

function converter(engine: VoiceEngine, profile: VoiceProfile | null) {
  const pitchTracker = new PitchTracker();
  const eq = profile?.bands?.length ? new EqMatcher(profile.bands, engine.sr) : null;
  const bright = new Brightness(engine.sr);
  const deEss = new DeEsser(engine.sr);
  const level = new InputLevel();
  // 문턱: 주변 소리 수준을 천천히 따라가다가 그보다 3배 넘게 큰 소리(내 말)만 통과. 닫히면 5%만 남김
  const gate = new NoiseGate(3, 0.006, 0.05);
  let params: CallSettings;
  // 통화는 0.5초 조각을 0.5초 안에 끝내야 합니다. 밀리기 시작하면(평균 420ms 초과)
  // 가장 무거운 닮은 정도(인덱스) 계산을 잠시 끄고, 여유가 생기면(300ms 미만) 다시 켭니다.
  let avgMs = 0;
  let fast = false;
  const proc = new StreamProcessor((samples, tailFrames) => engine.convert(samples, {
    tailFrames, pitchTracker, indexRate: fast ? 0 : params.indexRate, semitones: params.semitones,
    target: profile ?? undefined, expression: params.tone.expression,
  }), engine.outHop, { blockFrames: 50, contextFrames: 50, stableJoin: true });
  const decode = (pcm: string) => {
    const bytes = toByteArray(pcm);
    if (bytes.length !== 16000) throw new Error('입력 길이 오류');
    return Float32Array.from(new Int16Array(bytes.buffer, bytes.byteOffset, 8000), v => v / 32768);
  };
  const run = async (pcm: string, settings: CallSettings, seq: number, rate: number) => {
    if (rate !== 16000 && rate !== 48000) throw new Error("송신 형식 오류");
    params = settings;
    const raw = decode(pcm);
    const input = settings.ambientGate ? gate.process(raw) : raw;
    const t0 = Date.now();
    let [out] = await proc.feed(level.process(input));
    const ms = Date.now() - t0;
    avgMs = avgMs ? 0.6 * avgMs + 0.4 * ms : ms;
    if (!fast && (avgMs > 420 || ms > 480)) fast = true;
    else if (fast && avgMs < 300) fast = false;
    if (eq) { eq.observe(out); out = eq.process(out); }
    const y = resample(bright.process(deEss.process(out), params.tone.brightness), engine.sr, rate);
    // 첫 조각에서 다음 연결을 위해 남긴 길이만큼 앞에 무음을 둔다.
    const offset = seq === 0 ? JOIN_FRAMES * rate / 100 : 0;
    if (y.length + offset !== rate / 2 || !y.every(Number.isFinite)) throw new Error('출력 오류');
    const audio = new Int16Array(rate / 2);
    for (let i = 0; i < y.length; i++) audio[offset + i] = Math.round(Math.max(-1, Math.min(1, y[i])) * 32767);
    return fromByteArray(new Uint8Array(audio.buffer));
  };
  /** 밀린 조각: 변환은 건너뛰고 앞 문맥으로만 씁니다. 음높이·음색 맞춤 상태는 그대로 이어 가서,
   *  다음 조각부터 같은 목소리로 계속됩니다. (변환하는 조각의 소리 처리는 바뀌지 않음) */
  const skip = (pcm: string) => {
    const raw = decode(pcm);
    proc.skip(level.process(params?.ambientGate ? gate.process(raw) : raw));
  };
  return Object.assign(run, { skip });
}

/** 말이 없는 조용한 조각인지 (원래 마이크 소리 기준, 약 -42dB 아래) */
export function quiet(pcm: string) {
  const b = toByteArray(pcm);
  const x = new Int16Array(b.buffer, b.byteOffset, b.length >> 1);
  let s = 0;
  for (let i = 0; i < x.length; i++) s += x[i] * x[i];
  return Math.sqrt(s / Math.max(1, x.length)) < 0.008 * 32768;
}

export class CallPipe {
  private key = '';
  private convert?: ReturnType<typeof converter>;
  private queue = Promise.resolve();
  private next = 0;

  /** ms: 이 조각 계산에 걸린 시간 (건너뛴 조각은 -1). 팝업에 보여 줘서 폰 여유를 확인 */
  constructor(private deliver: (key: string, seq: number, pcm: string, ms: number) => void) {}

  reset(key: string) {
    this.key = key;
    this.convert = undefined;
    this.next = 0;
    this.waiting = 0;
  }

  /** 아직 처리하지 못하고 기다리는 조각 수 */
  private waiting = 0;

  push({ key, seq, pcm, rate = 48000 }: Packet, settings: CallSettings) {
    this.waiting++;
    this.queue = this.queue.then(async () => {
      this.waiting--;
      if (!key || key !== this.key) return;
      try {
        if (!settings.engine || seq !== this.next++) throw new Error('통화 전환 중단');
        // 계산이 밀려 뒤에 3조각 이상 기다리면, 이 조각은 무음으로 보내 따라잡습니다.
        // (그대로 두면 계속 밀리다가 '변환 지연'으로 멈춥니다. 2조각이면 너무 자주 건너뛰어 말이 뚝뚝 끊겼어요)
        // 밀렸을 때는 말 사이 조용한 조각부터 건너뛰고, 말소리 조각은 2.5초(5조각) 넘게 밀렸을 때만 버립니다.
        // (말소리를 버리면 "여/전히/끈/ㅎ키"처럼 음절이 빠져서)
        if (this.convert && (this.waiting >= 5 || (this.waiting >= 1 && quiet(pcm)))) {
          this.convert.skip(pcm);
          this.deliver(key, seq, fromByteArray(new Uint8Array(rate)), -1);
          return;
        }
        this.convert ??= converter(settings.engine, settings.profile);
        const t0 = Date.now();
        const result = await this.convert(pcm, settings, seq, rate);
        if (key === this.key) this.deliver(key, seq, result, Date.now() - t0);
      } catch {
        if (key === this.key) {
          this.reset('');
          this.deliver(key, seq, '', -1);
        }
      }
    });
    return this.queue;
  }
}
