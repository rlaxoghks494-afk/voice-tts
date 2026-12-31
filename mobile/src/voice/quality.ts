// 음질 확인: 앱을 업데이트하거나 목소리 모델을 바꾼 뒤 처음 한 번, NPU·GPU가 만든 소리를 CPU가 만든 소리와 비교합니다 (12-31 유인나님).
// 숫자가 조금 다른 것은 기록만 하고, 발음이나 음색이 망가졌다고 볼 만큼 크게 다를 때만 그곳을 쓰지 않습니다.
// 비교에는 폰에 등록해 둔 내 녹음을 쓰고(없으면 시험음), 소리는 폰 안에서만 쓰고 어디에도 저장하거나 보내지 않습니다.
import { SHAPES, testSound, type Device, type DeviceSession, type Judge, type Stage } from './device';
import { resample, SR_16K } from './dsp';
import type { VoiceEngine } from './engine';
import { bandPower } from './timbre';

/** 발음이 이만큼도 안 비슷하면 망가진 것. 평소 NPU는 0.999 위, 뒤 무음만 달라도 0.80~0.98 */
const SPEECH_MIN = 0.9;
/** 음색(띠별 세기)이 평균 이만큼(dB) 넘게 다르면 망가진 것 */
const TONE_MAX = 6;

/** 녹음에서 말소리가 가장 많은 곳을 겹치지 않게 최대 count곳 고릅니다 */
export function speechWindows(wav: Float32Array, frames: number, count: number): Float32Array[] {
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
export function likeness(a: Float32Array, b: Float32Array, width: number): number {
  if (!a.length || a.length !== b.length) return 0;
  let sum = 0, n = 0;
  for (let s = 0; s + width <= a.length; s += width) {
    let ab = 0, aa = 0, bb = 0;
    for (let i = s; i < s + width; i++) { ab += a[i] * b[i]; aa += a[i] * a[i]; bb += b[i] * b[i]; }
    const v = ab / Math.sqrt(aa * bb);
    sum += Number.isFinite(v) ? v : 0; n++;
  }
  return n ? sum / n : 0;
}

/** 두 소리의 음색 차이: 띠별 세기 차이(dB)의 평균. 소리가 비었거나 망가졌으면 아주 큼 */
export function toneGap(a: Float32Array, b: Float32Array, sr: number): number {
  const x = bandPower(a, sr).bands, y = bandPower(b, sr).bands;
  const floor = 1e-6 * Math.max(...x) + 1e-12;
  let sum = 0;
  for (let i = 0; i < x.length; i++) sum += Math.abs(10 * Math.log10((x[i] + floor) / (y[i] + floor)));
  return Number.isFinite(sum) ? sum / x.length : 99;
}

type Io = {
  /** 등록해 둔 내 녹음 (16kHz). 없으면 null */
  speech(): Promise<Float32Array | null>;
  log(line: string): void;
};

/** 켤 때 한 곳씩 물어봄 (device.ts). 통화 중이면 계산을 뺏지 않게 건너뛰고 complete가 false로 남아 다음에 다시 함 */
export class QualityCheck {
  /** 물어본 곳을 모두 확인했음 */
  complete = true;
  readonly lines: string[] = [];
  private windows: Promise<{ wavs: Float32Array[]; source: string }> | null = null;
  /** 조각마다 CPU가 만든 소리와 그 말 분석 */
  private cpu = new Map<number, Promise<{ audio: Float32Array; feats: Float32Array }>>();
  private base: Promise<{ speech: number; tone: number }> | null = null;

  constructor(private engine: VoiceEngine, private io: Io) {}

  /** 망가졌으면 그 이유, 괜찮거나 확인하지 못했으면 '' */
  readonly judge: Judge = async (stage, device, session) => {
    if (this.engine.held) { this.complete = false; return ''; }
    try {
      const { wavs, source } = await (this.windows ??= this.pick());
      const r = stage === 'vec' ? await this.vec(wavs, session) : await this.voice(wavs, session);
      if (!r) { this.complete = false; return ''; }
      const line = `${stage} ${device} ${r.text} ${source} ${r.bad ? 'BAD' : 'ok'}`;
      this.lines.push(line);
      this.io.log(`C check ${line}`);
      return r.bad ? `음질이 크게 달라요 (${r.text})` : '';
    } catch (e: any) {
      this.complete = false;
      if (session.failed) return e?.message ?? String(e); // 비교하다가 그곳의 계산이 멈췄음
      this.io.log(`C check ${stage} ${device} skipped ${e?.message ?? e}`);
      return ''; // 확인을 못 했을 뿐이므로 그대로 씀
    }
  };

  private async pick() {
    const longest = Math.max(...SHAPES.map((s) => s.window));
    const speech = await this.io.speech().catch(() => null);
    const found = speech ? speechWindows(speech, longest, SHAPES.length) : [];
    const wavs = SHAPES.map((s, i) => (found.length ? found[i % found.length].slice(-s.window * 160) : testSound(s.window)));
    return { wavs, source: found.length ? 'mine' : 'test' };
  }

  private async feats(run: (feeds: Record<string, any>) => Promise<any>, wav: Float32Array) {
    const out = (await run({ audio: this.engine.tensor('float32', Float32Array.from(wav), [1, wav.length]) })).feats;
    return { data: Float32Array.from(out.data as Float32Array), width: out.dims[2] as number };
  }
  private heard = async (audio: Float32Array) => this.feats((f) => this.engine.cpu.vec.run(f), resample(audio, this.engine.sr, SR_16K));

  /** 말 분석: 결과가 곧 발음 특징이라 프레임마다 바로 비교 */
  private async vec(wavs: Float32Array[], s: DeviceSession) {
    let speech = 1;
    for (const w of wavs) {
      if (this.engine.held) return null;
      const a = await this.feats((f) => this.engine.cpu.vec.run(f), w), b = await this.feats((f) => s.run(f), w);
      speech = Math.min(speech, likeness(a.data, b.data, a.width));
    }
    return { bad: speech < SPEECH_MIN, text: `speech=${speech.toFixed(5)}` };
  }

  /** 목소리: 만들어진 소리를 다시 말 분석에 넣어 발음을, 띠별 세기로 음색을 비교.
   *  모델 안에 무작위 잡음이 있어 CPU끼리도 조금 다르므로, CPU로 두 번 만든 차이(base)보다 얼마나 더 다른지로 판단 */
  private async voice(wavs: Float32Array[], s: DeviceSession) {
    const twin = this.engine.twin({}), other = this.engine.twin({ voice: s });
    const make = (e: VoiceEngine, i: number) => e.convert(wavs[i], { tailFrames: SHAPES[i].tail });
    const compare = async (i: number, audio: Float32Array) => {
      const c = await this.cpu.get(i)!, h = await this.heard(audio);
      return { speech: audio.every(Number.isFinite) ? likeness(c.feats, h.data, h.width) : 0, tone: toneGap(c.audio, audio, this.engine.sr) };
    };
    let speech = 1, tone = 0;
    for (let i = 0; i < wavs.length; i++) {
      if (this.engine.held) return null;
      if (!this.cpu.has(i)) this.cpu.set(i, make(twin, i).then(async (audio) => ({ audio, feats: (await this.heard(audio)).data })));
      await this.cpu.get(i);
      if (i === 0) await (this.base ??= make(twin, 0).then((a) => compare(0, a)));
      const r = await compare(i, await make(other, i));
      speech = Math.min(speech, r.speech); tone = Math.max(tone, r.tone);
    }
    const base = await this.base!;
    return {
      bad: speech < Math.min(SPEECH_MIN, base.speech - 0.05) || tone > base.tone + TONE_MAX,
      text: `speech=${speech.toFixed(4)} tone=${tone.toFixed(1)}dB cpu2=${base.speech.toFixed(4)}/${base.tone.toFixed(1)}dB`,
    };
  }
}
