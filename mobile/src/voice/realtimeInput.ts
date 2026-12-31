import { concat, InputLevel, NoiseGate } from './dsp';

/** 실시간 입력만 처리한다. 다음 패킷을 기다려도 700ms 합성 경계를 넘지 않을 때만
 * 한 패킷을 보관한다. 음량 조절은 합성할 700ms가 다 모였을 때 한 번에 한다: 어차피 그때 변환하므로 늦어지지 않고,
 * 뒤에 오는 말소리를 보고 첫소리부터 키울 수 있다 (100ms마다 하면 첫소리가 작아졌음, 12-31 하린님). */
export class RealtimeInput {
  private gate = new NoiseGate(3, 0.006, 0.05);
  private used = 0;
  private done: Float32Array[] = [];
  private pending?: { x: Float32Array; level: InputLevel };

  constructor(private blockSamples: number) {}

  /** 블록이 다 모였을 때만 다듬은 소리를 돌려준다 */
  push(x: Float32Array, enabled: boolean, level: InputLevel): Float32Array | null {
    if (!x.length) return null;
    const prev = this.pending;
    this.pending = undefined;
    // 마이크 전환이나 차단 설정 변경을 가로질러 다음 입력을 참조하지 않는다.
    const preview = enabled && prev?.level === level ? x : undefined;
    if (prev) this.done.push(this.gate.process(prev.x, preview));
    const complete = this.used + x.length >= this.blockSamples;
    this.used = (this.used + x.length) % this.blockSamples;
    if (!complete && enabled) { this.pending = { x, level }; return null; }
    this.done.push(enabled ? this.gate.process(x) : x);
    if (!complete) return null;
    const block = concat(this.done);
    this.done = [];
    return level.process(block);
  }
}
