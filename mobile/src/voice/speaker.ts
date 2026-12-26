import { concat, rms, SR_16K } from './dsp';

/** 스피커에서만 말을 다 듣고 나서 재생한다. 시간 기준은 변환 속도가 아닌 입력 샘플 수다. */
export const PAUSE_MS = 1200;
export const ECHO_GUARD_MS = 400;
const margin = SR_16K / 5;
const pause = SR_16K * PAUSE_MS / 1000;

export class SpeakerTurn {
  private quiet: Float32Array = new Float32Array(0);
  private speaking = false;
  private reference = 0;
  private background = 0;

  get active() { return this.speaking; }

  push(samples: Float32Array): { audio: Float32Array; finish: boolean } | null {
    // 짧은 첫 음절도 잡도록 20ms씩 확인한다. 말하는 중에는 작은 소리도 이어 받는다.
    let level = 0;
    for (let i = 0; i < samples.length; i += 320) {
      level = Math.max(level, rms(samples.subarray(i, i + 320)));
    }
    // 말소리보다 훨씬 작은 배경음이 계속될 때도 문장을 마칠 수 있게 한다.
    const threshold = this.speaking
      ? Math.max(0.003, this.background, Math.min(0.009, this.reference * 0.08))
      : Math.max(0.005, this.background);
    if (level >= threshold) {
      this.reference = Math.max(level, this.reference * 0.90);
      const audio = this.quiet.length ? concat([this.quiet, samples]) : samples;
      this.quiet = new Float32Array(0);
      this.speaking = true;
      return { audio, finish: false };
    }

    this.quiet = concat([this.quiet, samples]);
    if (!this.speaking) {
      this.background = Math.min(this.background, level * 1.2);
      if (this.quiet.length > margin) this.quiet = this.quiet.slice(-margin);
      return null;
    }
    if (this.quiet.length < pause) return null;
    // 잠깐 숨을 쉬면 위에서 그 구간도 복원한다. 문장이 끝났을 때만 긴 무음을 줄인다.
    const audio = this.quiet.slice(0, margin);
    this.quiet = new Float32Array(0);
    this.speaking = false;
    this.reference = 0;
    this.background = Math.min(0.009, level * 1.2);
    return { audio, finish: true };
  }

  reset() {
    this.background = 0;
    this.reference = 0;
    this.quiet = new Float32Array(0);
    this.speaking = false;
  }
}

/** 스피커 출력 전에 녹음 스트림을 중지한다. 마지막 출력 확인 없이 다시 열지 않는다. */
type Capture = {
  pause(): Promise<void>;
  resume(): Promise<void>;
  isPaused(): boolean;
  isRecording(): boolean;
};

export class SpeakerPlayback {
  private last?: string;
  private timer?: ReturnType<typeof setTimeout>;
  private complete?: (ok: boolean) => void;
  private stopped = false;
  blocked = false;

  async play(recorder: Capture, enqueue: () => { last: string; duration: number }) {
    if (this.stopped) return;
    this.blocked = true;
    await recorder.pause();
    if (this.stopped) return;
    if (!recorder.isPaused()) throw new Error('스피커 재생 전에 녹음을 멈추지 못했습니다.');
    const { last, duration } = enqueue();
    this.last = last;
    const finished = await new Promise<boolean>(resolve => {
      this.complete = resolve;
      this.timer = setTimeout(() => resolve(false), Math.ceil(duration * 1000) + 4000);
    });
    this.complete = undefined;
    if (this.stopped) return;
    if (!finished) throw new Error('재생 종료를 확인할 수 없어 실시간 변환을 멈췄습니다.');
    await recorder.resume();
    if (this.stopped) return;
    if (!recorder.isRecording()) throw new Error('마이크를 다시 시작하지 못했습니다.');
    // 다시 켠 직후 마이크에는 스피커 잔향과 방 울림이 남아 있습니다. 소리 크기 맞추기가 이걸
    // 키워서 다시 변환하면 울림이 되므로, 처음 0.4초는 버립니다.
    await new Promise(r => setTimeout(r, ECHO_GUARD_MS));
    if (this.stopped) return;
    this.blocked = false;
  }

  ended(id: string, lastInQueue: boolean) {
    if (this.stopped || !lastInQueue || id !== this.last || !this.complete) return;
    this.last = undefined;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.complete?.(true), 800); // 스피커 하드웨어 지연까지 기다림
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.complete?.(false);
  }
}
