import { fromByteArray, toByteArray } from 'base64-js';
import { InputLevel, NoiseGate, resample } from './dsp';
import { PitchTracker, type VoiceEngine } from './engine';
import { JOIN_FRAMES, StreamProcessor } from './stream';
import { Brightness, EqMatcher, type Tone, type VoiceProfile, DeEsser } from './timbre';

export type Packet = { key: string; seq: number; rate?: number; pcm: string };
export type CallSettings = {
  engine: VoiceEngine | null; profile: VoiceProfile | null;
  tone: Tone; indexRate: number; semitones: number;
};

function converter(engine: VoiceEngine, profile: VoiceProfile | null) {
  const pitchTracker = new PitchTracker();
  pitchTracker.seed(profile);
  const eq = profile?.bands?.length ? new EqMatcher(profile.bands, engine.sr) : null;
  const bright = new Brightness(engine.sr);
  const deEss = new DeEsser(engine.sr);
  const level = new InputLevel();
  const gate = new NoiseGate();
  let params: CallSettings;
  // 통화는 0.5초 조각을 0.5초 안에 끝내야 합니다. 밀리기 시작하면(평균 420ms 초과)
  // 앞 문맥을 0.5초→0.25초로 줄여 계산을 덜고, 여유가 생기면(300ms 미만) 되돌립니다.
  // (예전엔 닮은 정도(인덱스)를 껐는데, 그러면 음색이 내 목소리에서 멀어져 톤이 이상해졌습니다)
  let avgMs = 0;
  let first = true; // 새로 시작한 변환기의 첫 조각은 이어 붙일 몫만큼 앞에 무음을 둠
  let fast = false;
  const proc = new StreamProcessor((samples, tailFrames) => engine.convert(samples, {
    tailFrames, pitchTracker, indexRate: params.indexRate, semitones: params.semitones,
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
    const input = decode(pcm);
    const t0 = Date.now();
    let [out] = await proc.feed(level.process(gate.process(input)));
    const ms = Date.now() - t0;
    avgMs = avgMs ? 0.6 * avgMs + 0.4 * ms : ms;
    if (!fast && (avgMs > 420 || ms > 480)) { fast = true; proc.setContext(25); }
    else if (fast && avgMs < 300) { fast = false; proc.setContext(50); }
    if (eq) { eq.observe(out); out = eq.process(out); }
    const y = resample(bright.process(deEss.process(out), params.tone.brightness), engine.sr, rate);
    // 첫 조각에서 다음 연결을 위해 남긴 길이만큼 앞에 무음을 둔다.
    const offset = first ? JOIN_FRAMES * rate / 100 : 0;
    first = false;
    if (y.length + offset !== rate / 2 || !y.every(Number.isFinite)) throw new Error('출력 오류');
    const audio = new Int16Array(rate / 2);
    for (let i = 0; i < y.length; i++) audio[offset + i] = Math.round(Math.max(-1, Math.min(1, y[i])) * 32767);
    return fromByteArray(new Uint8Array(audio.buffer));
  };
  /** 밀린 조각: 변환은 건너뛰지만 음높이·음색 맞춤과 앞뒤 문맥은 그대로 이어 갑니다.
   *  (예전엔 변환기를 새로 만들어서, 다시 시작할 때마다 첫 조각처럼 음과 톤이 흔들렸습니다) */
  const skip = (pcm: string) => {
    const input = level.process(gate.process(decode(pcm)));
    proc.skip(input);
  };
  return Object.assign(run, { skip });
}

export class CallPipe {
  private key = '';
  private convert?: ReturnType<typeof converter>;
  private queue = Promise.resolve();
  private next = 0;

  constructor(private deliver: (key: string, seq: number, pcm: string) => void) {}

  reset(key: string) {
    this.key = key;
    this.convert = undefined;
    this.next = 0;
    this.waiting = 0;
  }

  private waiting = 0;

  push({ key, seq, pcm, rate = 48000 }: Packet, settings: CallSettings) {
    this.waiting++;
    this.queue = this.queue.then(async () => {
      this.waiting--;
      if (!key || key !== this.key) return;
      try {
        if (!settings.engine || seq !== this.next++) throw new Error('통화 전환 중단');
        // 밀려서 뒤에 조각이 2개 이상 기다리면, 이 조각은 변환하지 않고 무음으로 보내 따라잡습니다.
        // (그대로 두면 통화가 '변환 지연'으로 멈추고 원래 목소리로 돌아갑니다)
        if (this.waiting >= 2) {
          this.convert?.skip(pcm);
          this.deliver(key, seq, fromByteArray(new Uint8Array((rate / 2) * 2)));
          return;
        }
        this.convert ??= converter(settings.engine, settings.profile);
        const result = await this.convert(pcm, settings, seq, rate);
        if (key === this.key) this.deliver(key, seq, result);
      } catch {
        if (key === this.key) {
          this.reset('');
          this.deliver(key, seq, '');
        }
      }
    });
    return this.queue;
  }
}
