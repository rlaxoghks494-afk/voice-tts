import { concat, InputLevel, NoiseGate } from './dsp';

/** 실시간 입력만 처리한다. 다음 패킷을 기다려도 700ms 합성 경계를 넘지 않을 때만
 * 한 패킷을 보관한다. 100ms 단위 음량 조절과 기존 블록 완료 시점은 유지한다. */
export class RealtimeInput {
  private gate = new NoiseGate(3, 0.006, 0.05);
  private used = 0;
  private pending?: { x: Float32Array; level: InputLevel };

  constructor(private blockSamples: number) {}

  push(x: Float32Array, enabled: boolean, level: InputLevel): Float32Array | null {
    if (!x.length) return null;
    const prev = this.pending;
    this.pending = undefined;
    // 마이크 전환이나 차단 설정 변경을 가로질러 다음 입력을 참조하지 않는다.
    const preview = enabled && prev?.level === level ? x : undefined;
    const last = prev?.level.process(this.gate.process(prev.x, preview));
    const complete = this.used + x.length >= this.blockSamples;
    this.used = (this.used + x.length) % this.blockSamples;
    if (enabled && !complete) {
      this.pending = { x, level };
      return last ?? null;
    }
    const current = level.process(enabled ? this.gate.process(x) : x);
    return last ? concat([last, current]) : current;
  }
}
