// CPU용 모델을 쓸 때만 열어 두는 세션.
// 계산 방식이 켜지기 전에는 늘 열려 있어 예전과 같습니다. GPU·NPU가 켜지면 같은 모델이 메모리에 두 벌 올라가지 않게 닫아 두고,
// 통화·실시간 동안에는 다시 열어 둡니다: 고른 곳에서 오류가 나도 소리가 끊기지 않고 바로 CPU로 이어지게 (12-30 하린님).
import type { SessionLike } from './engine';

export class Standby implements SessionLike {
  private opening: Promise<SessionLike> | null = null;
  private resting = false;
  /** 앱을 안 쓰는 중: 하던 계산만 끝내고 바로 닫음 */
  private asleep = false;
  private held = false;
  private running = 0;
  private closed = false;
  private timer: ReturnType<typeof setTimeout> | undefined;

  /** idleMs: 통화·실시간이 아닐 때(글 읽기 등) 마지막으로 쓴 뒤 이만큼 지나면 닫음 */
  constructor(private session: SessionLike | null, private reopen: () => Promise<SessionLike>, private idleMs = 30_000) {}

  get open() { return !!this.session; }
  span?: readonly number[];

  private async ready(): Promise<SessionLike> {
    if (this.closed) throw new Error('모델이 닫혔어요');
    if (this.session) return this.session;
    this.opening ??= this.reopen().then((s) => {
      this.opening = null;
      if (this.closed) { s.close?.(); throw new Error('모델이 닫혔어요'); }
      return (this.session = s);
    }, (e) => { this.opening = null; throw e; });
    return this.opening;
  }

  async run(feeds: Record<string, any>) {
    this.running++;
    try {
      const s = await this.ready();
      const out = await s.run(feeds);
      this.span = s.span;
      return out;
    } finally { this.running--; this.settle(); }
  }

  /** true: GPU·NPU가 대신 계산하므로 지금 닫고, 필요할 때만 엶. false: CPU가 계산하므로 열어 둠 (다 열린 뒤 끝남).
   *  asleep: 앱을 안 써서 닫는 것. 앱이 뒤에 있으면 JS 타이머가 멈춰 30초 뒤 닫기가 안 되므로, 하던 계산이 끝나는 대로 닫음 (01-01 유인나님) */
  async rest(on: boolean, asleep = false) {
    this.resting = on;
    this.asleep = on && asleep;
    if (on) this.release(); else await this.ready();
  }

  /** 통화·실시간 동안 열어 둠. 끝나면 바로 닫음 */
  hold(on: boolean) {
    this.held = on;
    if (!this.resting) return;
    if (on) void this.ready().catch(() => {}); else this.release(); // 못 열었으면 정말 쓸 때 다시 열어 보고 오류를 알림
  }

  private settle() {
    clearTimeout(this.timer);
    if (!this.resting || this.held || !this.session) return;
    if (this.asleep) { if (!this.running) this.release(); return; }
    this.timer = setTimeout(() => this.release(), this.idleMs);
    (this.timer as { unref?(): void }).unref?.();
  }

  private release() {
    clearTimeout(this.timer);
    if (!this.resting || this.held) return;
    if (this.opening) { void this.opening.then(() => this.release(), () => {}); return; } // 여는 중이면 다 열린 뒤 닫음
    if (this.running) { this.settle(); return; }
    this.session?.close?.();
    this.session = null;
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.session?.close?.();
    this.session = null;
  }
}
