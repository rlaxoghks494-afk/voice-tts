import { concat, rms, SR_16K } from './dsp';

/** 스피커에서만 말을 다 듣고 나서 재생한다. 시간 기준은 변환 속도가 아닌 입력 샘플 수다. */
export const PAUSE_MS = 1200;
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

/** 마지막 재생 버퍼가 끝난 뒤 방 울림이 가실 때까지 입력을 막는다. */
export class SpeakerPlayback {
  private last: string | undefined;
  private resume = -1;

  begin(id: string, scheduledEnd: number) {
    this.last = id;
    // 오디오 이벤트를 못 받더라도 마이크가 계속 막히지 않게 한다.
    this.resume = scheduledEnd + 0.6;
  }

  ended(id: string, now: number) {
    if (this.last !== id) return;
    this.last = undefined;
    this.resume = now + 0.3;
  }

  blocked(now: number) {
    if (now < this.resume) return true;
    this.last = undefined;
    return false;
  }
}
