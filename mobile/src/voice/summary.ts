// 앱 기록용: 통화·실시간 한 번이 끝날 때 남기는 한 줄 요약. 계산에는 영향을 주지 않습니다 (12-31 유인나님)
import type { VoiceEngine } from './engine';

type Heat = { n: number; ms: number; max: number; cpu: number; gpu: number; npu: number };

export class RunSummary {
  private th = '?';
  private heat = new Map<string, Heat>();
  /** 가장 많이 밀렸을 때 기다리던 조각 수, 가장 늦었을 때(ms), 건너뛴 조용한 조각·말소리 조각 수, 잘라 낸 무음(ms), GPU와 NPU가 같은 조각을 함께 만든 횟수 */
  private wait = 0; private late = 0; private quiet = 0; private speech = 0; private cut = 0; private both = 0;

  waited(n: number, lateMs = 0) { this.wait = Math.max(this.wait, n); this.late = Math.max(this.late, lateMs); }
  skipped(kind: 'quiet' | 'speech', cutMs = 0) { this[kind]++; this.cut += cutMs; }

  /** 변환한 조각 하나. perf: perfInfo()의 글. 온도(th)는 5초에 한 번만 들어 있어 그 사이는 앞의 값 */
  add(ms: number, tm: Pick<VoiceEngine['lastTiming'], 'hw' | 'both'>, perf: string) {
    this.th = /\bth=(\S+)/.exec(perf)?.[1] ?? this.th;
    const h = this.heat.get(this.th) ?? { n: 0, ms: 0, max: 0, cpu: 0, gpu: 0, npu: 0 };
    this.heat.set(this.th, h);
    h.n++; h.ms += ms; h.max = Math.max(h.max, ms);
    for (const k of ['cpu', 'gpu', 'npu'] as const) h[k] += tm.hw?.[k] ?? 0;
    if (tm.both) this.both++;
  }

  /** 온도 단계마다: 조각 수, 평균/최대 시간, 조각당 CPU·GPU·NPU가 실제로 계산한 시간. 변환한 조각이 없으면 '' */
  text(): string {
    const all = [...this.heat].map(([th, h]) => {
      const avg = (x: number) => Math.round(x / h.n);
      return `th${th} n=${h.n} ms=${avg(h.ms)}/${Math.round(h.max)} cpu=${avg(h.cpu)} gpu=${avg(h.gpu)} npu=${avg(h.npu)}`;
    });
    return all.length ? `sum wait=${this.wait}${this.late ? ` late=${Math.round(this.late)}` : ''} quiet=${this.quiet}${this.cut ? ` cut=${Math.round(this.cut)}` : ''} speech=${this.speech} both=${this.both} | ${all.join(' | ')}` : '';
  }
}
