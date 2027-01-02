// 실시간 스피커의 메아리 막기: 스피커로 나간 변환 목소리가 마이크로 다시 들어와 또 변환되는 것.
// 내 말소리를 지우지 않도록, 방금 내보낸 목소리와 높이가 같고 + 내 높이와는 멀고 + 내 말소리보다 훨씬 작을 때만 메아리로 봅니다.
// 내 높이와 변환 목소리 높이가 비슷하면 둘을 못 가려서 쉽니다.
import { FRAME_HOP } from './dsp';

const st = (a: number, b: number) => Math.abs(12 * Math.log2(a / b));
/** 프레임 [a, b)의 평균 크기 */
const level = (wav: Float32Array, a: number, b: number) => {
  let e = 0;
  const s = a * FRAME_HOP, t = Math.min(wav.length, b * FRAME_HOP);
  for (let i = s; i < t; i++) e += wav[i] * wav[i];
  return Math.sqrt(e / Math.max(1, t - s));
};
type Played = { hz: number; lo: number; hi: number; until: number };

export class EchoGuard {
  /** blockMs: 한 번에 변환하는 길이 */
  constructor(private blockMs: number) {}

  private out: Played[] = [];
  /** 내 말소리의 평소 높이(log2 Hz)와 크기 */
  private own = 0;
  private speech = 0;

  /** 메아리는 재생이 끝난 뒤에도 그것이 담긴 조각이 다 모이고 계산될 때까지 들어올 수 있음 */
  private recent(now: number) { return (this.out = this.out.filter((o) => now < o.until + this.blockMs + 400)); }
  private suspicious(hz: number, now: number) {
    const own = 2 ** this.own;
    return !!this.own && hz > 0 && st(hz, own) > 5 && this.recent(now).some((o) => st(hz, o.hz) < 3 && st(o.hz, own) > 5);
  }

  /** 조각 전체가 메아리인지. hz: 조각의 가운데 높이, peak: 키우기 전 조각 전체의 최대 크기.
   *  끝에서 내 말이 시작됐으면 전체를 막지 않고 parts에 맡김 (첫소리가 지워지지 않게) */
  block(hz: number, peak: number, now: number, f0?: Float32Array, from = 0, wav?: Float32Array): boolean {
    if (!(this.speech > 0 && peak < 0.5 * this.speech && this.suspicious(hz, now))) return false;
    if (!f0 || !wav) return true;
    const loud = this.loudness(f0, wav), own = 2 ** this.own;
    if (!loud) return true;
    let mine = 0;
    for (let i = from; i < f0.length; i++) if (f0[i] > 0 && st(f0[i], own) <= 5 && level(wav, i, i + 1) > 0.4 * loud) mine++;
    return mine < 3;
  }

  /** 창 안에서 내 높이인 곳의 보통 크기. 내 말이 거의 없으면 0 */
  private loudness(f0: Float32Array, wav: Float32Array) {
    const own = 2 ** this.own, mine: number[] = [];
    for (let i = 0; i < f0.length; i++) if (f0[i] > 0 && st(f0[i], own) <= 5) mine.push(level(wav, i, i + 1));
    return mine.length < 10 ? 0 : mine.sort((a, b) => a - b)[mine.length >> 1];
  }

  /** 내 말과 메아리가 한 조각에 같이 들어왔을 때 메아리인 곳만 [시작, 끝) 프레임(10ms)으로. f0·wav는 앞 문맥을 포함한 창, from부터가 내보낼 곳.
   *  조각 전체를 볼 때보다 엄격함: 내 높이와 7반음 넘게 다르고, 80ms 넘게 이어지고, 같은 창의 내 말소리의 0.4배보다 작아야 함 */
  parts(f0: Float32Array, from: number, wav: Float32Array, now: number): [number, number][] {
    const played = this.recent(now), own = 2 ** this.own, k = 2 ** (1 / 12);
    if (!this.own || !played.length) return [];
    const loud = this.loudness(f0, wav);
    if (!loud) return [];
    const like = (hz: number) => hz > 0 && st(hz, own) > 7 && played.some((o) => hz > o.lo / k && hz < o.hi * k && st(o.hz, own) > 7);
    const found: [number, number][] = [];
    for (let i = from; i < f0.length; i++) {
      if (!like(f0[i])) continue;
      let end = i + 1;
      for (let j = i + 1; j < f0.length && j <= end + 3; j++) { if (like(f0[j])) end = j + 1; else if (f0[j] > 0) break; }
      if (end - i >= 8 && level(wav, i, end) < 0.4 * loud) found.push([i, end]);
      i = end;
    }
    return found;
  }

  /** 변환한 조각을 기억함. until: 이 조각의 재생이 끝나는 시각(ms) */
  learn(p: { inHz: number; outHz: number; outLo: number; outHi: number; voiced: number }, peak: number, now: number, until: number) {
    // 메아리일지 모르는 조각은 내 높이로 배우지 않음 (배우면 내 높이가 변환 목소리 쪽으로 밀려 다음 메아리를 놓침)
    if (p.voiced >= 30 && p.inHz > 0 && !this.suspicious(p.inHz, now)) {
      this.own = this.own ? 0.8 * this.own + 0.2 * Math.log2(p.inHz) : Math.log2(p.inHz);
      this.speech = this.speech ? Math.max(0.9 * this.speech, peak) : peak;
    }
    if (p.outHz > 0) this.out.push({ hz: p.outHz, lo: p.outLo, hi: p.outHi, until });
  }
}
