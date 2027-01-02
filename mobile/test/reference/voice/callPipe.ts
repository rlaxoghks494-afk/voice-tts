import { fromByteArray, toByteArray } from 'base64-js';
import { resample } from './dsp';
// 첫소리 0.6초(12-31 하린님)는 일부러 바꾼 것이라 기준에도 지금 것을 씀. 나머지 처리는 그대로 비교
import { InputLevel } from '../../../src/voice/dsp';
import { PitchTracker, type VoiceEngine } from './engine';
import { JOIN_FRAMES, StreamProcessor } from './stream';
import { Brightness, type Tone, type VoiceProfile, DeEsser } from './timbre';
// 음색 맞추기의 낮은 울림 고침(01-01 유인나님)은 일부러 바꾼 것이라 기준에도 지금 것을 씀. 나머지 처리는 그대로 비교
import { EqMatcher } from '../../../src/voice/timbre';

export type Packet = { key: string; seq: number; rate?: number; pcm: string };
export type CallSettings = {
  engine: VoiceEngine | null; profile: VoiceProfile | null;
  tone: Tone; indexRate: number; semitones: number;
};

function converter(engine: VoiceEngine, profile: VoiceProfile | null) {
  const pitchTracker = new PitchTracker();
  const eq = profile?.bands?.length ? new EqMatcher(profile.bands, engine.sr) : null;
  const bright = new Brightness(engine.sr);
  const deEss = new DeEsser(engine.sr);
  const level = new InputLevel();
  let params: CallSettings;
  // 통화는 0.5초 조각을 0.5초 안에 끝내야 합니다. 밀리기 시작하면(평균 420ms 초과)
  // 가장 무거운 닮은 정도(인덱스) 계산을 잠시 끄고, 여유가 생기면(300ms 미만) 다시 켭니다.
  let avgMs = 0;
  let fast = false;
  const proc = new StreamProcessor((samples, tailFrames) => engine.convert(samples, {
    tailFrames, pitchTracker, indexRate: fast ? 0 : params.indexRate, semitones: params.semitones,
    target: profile ?? undefined, expression: params.tone.expression,
  }), engine.outHop, { blockFrames: 50, contextFrames: 50, stableJoin: true });
  return async (pcm: string, settings: CallSettings, seq: number, rate: number) => {
    if (rate !== 16000 && rate !== 48000) throw new Error("송신 형식 오류");
    params = settings;
    const bytes = toByteArray(pcm);
    if (bytes.length !== 16000) throw new Error('입력 길이 오류');
    const input = Float32Array.from(new Int16Array(bytes.buffer, bytes.byteOffset, 8000), v => v / 32768);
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
  }

  push({ key, seq, pcm, rate = 48000 }: Packet, settings: CallSettings) {
    this.queue = this.queue.then(async () => {
      if (!key || key !== this.key) return;
      try {
        if (!settings.engine || seq !== this.next++) throw new Error('통화 전환 중단');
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
