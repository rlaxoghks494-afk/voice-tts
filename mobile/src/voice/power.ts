// 통화도 실시간도 글 읽기도 하지 않고 앱이 뒤에 있으면 모델을 메모리에서 모두 내리고, 다시 필요해지면 올립니다 (12-31 유인나님).
// 엔진 객체는 그대로 두고 안의 모델만 닫으므로, 통화 팝업이나 설정은 영향을 받지 않습니다.
import type { VoiceEngine } from './engine';

type Io = {
  /** GPU·NPU를 켬. alive가 false가 되면 멈추고 정리함 */
  start(engine: VoiceEngine, alive: () => boolean): Promise<unknown>;
  /** ms 뒤에 끝남 (앱이 뒤에 있어도) */
  after(ms: number): Promise<void>;
  log(line: string): void;
};
/** 앱이 뒤로 간 뒤 내리기까지. 안드로이드가 뒤에 있는 앱을 10초쯤 뒤에 멈출 수 있어 그 전에 */
const AWAY_MS = 5000;
/** 통화가 끝난 뒤 내리기까지. 바로 다시 거는 때를 위해 */
const CALL_MS = 30_000;

export class Power {
  private engine: VoiceEngine | null = null;
  private up = false;
  private gen = 0;
  private wait = 0;
  private job: Promise<unknown> = Promise.resolve();
  /** front: 앱이 화면에 있음, call: 통화 팝업이 떠 있음, work: 실시간·글 읽기·등록 중 */
  private uses = { front: true, call: false, work: false };
  constructor(private io: Io) {}

  /** 새로 연 엔진. 예전 엔진이 남아 있으면 내림 (통화에 쓰는 중이면 끝난 뒤에) */
  attach(engine: VoiceEngine) {
    if (this.engine === engine) return;
    const old = this.engine;
    if (old) { old.onRelease = () => old.sleep(); if (!old.held) old.sleep(); }
    this.engine = engine;
    engine.onRelease = () => this.update();
    this.up = true;
    this.start();
    this.update();
  }

  set(uses: Partial<Power['uses']>) {
    const ended = this.uses.call && uses.call === false;
    Object.assign(this.uses, uses);
    this.update(ended ? CALL_MS : AWAY_MS);
  }

  private get needed() { return this.uses.front || this.uses.call || this.uses.work || !!this.engine?.held; }

  private update(ms = AWAY_MS) {
    if (!this.engine) return;
    if (this.needed) {
      this.wait++;
      if (!this.up) { this.up = true; this.io.log('models up'); this.start(); }
    } else if (this.up) {
      // 통화가 끝나 30초를 기다리는 중에 다른 신호가 와도 줄이지 않음
      this.until = Math.max(this.until, Date.now() + ms);
      const t = ++this.wait;
      void this.io.after(this.until - Date.now()).then(() => { if (t === this.wait && !this.needed) this.down(); }, () => {});
    }
  }
  private until = 0;

  private down() {
    this.up = false;
    this.gen++; // 켜는 중이었으면 멈춤
    this.engine!.sleep();
    this.io.log('models down');
  }

  /** CPU용 모델부터 바로 올려 그동안의 변환을 맡기고, 뒤에서 GPU·NPU를 켬 (한 번에 하나씩) */
  private start() {
    const engine = this.engine!, g = ++this.gen, alive = () => g === this.gen;
    this.until = 0;
    const woke = engine.wake().catch((e) => this.io.log(`models up failed ${e?.message ?? e}`));
    this.job = this.job.then(async () => { await woke; if (alive()) await this.io.start(engine, alive); }).catch(() => {});
  }
}
