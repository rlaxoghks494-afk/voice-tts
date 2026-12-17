// 실시간 변환: 마이크(16kHz) → 폰 안에서 내 목소리로 변환 → 이어폰
import { useCallback, useRef, useState } from 'react';
import type { AudioBufferQueueSourceNode, AudioContext, AudioRecorder } from 'react-native-audio-api';

import { resample, SR_16K } from './dsp';
import { PitchTracker, type VoiceEngine } from './engine';
import { EqMatcher, type VoiceProfile } from './timbre';
import { StreamProcessor } from './stream';

export type RealtimeStatus = 'idle' | 'starting' | 'live' | 'error';

export function useRealtime() {
  const [status, setStatus] = useState<RealtimeStatus>('idle');
  const [error, setError] = useState<string | null>(null);
  const [lagMs, setLagMs] = useState<number | null>(null);
  const refs = useRef<{ recorder?: AudioRecorder; ctx?: AudioContext; queue?: AudioBufferQueueSourceNode; session?: { stopped: boolean } }>({});

  const stop = useCallback(async () => {
    const r = refs.current;
    if (r.session) r.session.stopped = true;
    refs.current = {};
    try { r.recorder?.clearOnAudioReady(); await r.recorder?.stop(); } catch {}
    try { r.queue?.stop(); await r.ctx?.close(); } catch {}
    setStatus((s) => (s === 'error' ? s : 'idle'));
  }, []);

  const params = useRef({ semitones: 0, indexRate: undefined as number | undefined, profile: null as VoiceProfile | null });
  /** 실시간 도중에 음높이·닮은 정도를 바꾸면 다음 조각부터 바로 반영됩니다 */
  const setParams = useCallback((semitones: number, indexRate?: number, profile: VoiceProfile | null = null) => { params.current = { semitones, indexRate, profile }; }, []);

  const start = useCallback(async (engine: VoiceEngine, semitones: number, indexRate?: number, profile: VoiceProfile | null = null) => {
    params.current = { semitones, indexRate, profile };
    const eq = profile?.bands?.length ? new EqMatcher(profile.bands, engine.sr) : null;
    const pitchState = new PitchTracker();
    setError(null);
    setStatus('starting');
    const { AudioContext, AudioManager, AudioRecorder } = require('react-native-audio-api') as typeof import('react-native-audio-api');
    if ((await AudioManager.requestRecordingPermissions()) !== 'Granted') {
      setError('마이크 권한이 필요합니다.');
      setStatus('error');
      return;
    }
    await AudioManager.setAudioSessionActivity(true);

    const ctx = new AudioContext({ sampleRate: engine.sr });
    const queue = ctx.createBufferQueueSource();
    queue.connect(ctx.destination);
    queue.start();

    const proc = new StreamProcessor((w, t) => engine.convert(w, { semitones: params.current.semitones, indexRate: params.current.indexRate, target: params.current.profile ?? undefined, tailFrames: t, pitchTracker: pitchState }), engine.outHop, {
      blockFrames: 40, // 0.4초씩
      contextFrames: 120, // 앞쪽 1.2초를 같이 봐서 음높이·말소리가 덜 흔들리게
    });
    const play = (blocks: Float32Array[]) => {
      for (let b of blocks) {
        if (!b.length) continue;
        if (eq) { eq.observe(b); b = eq.process(b); }
        const buf = ctx.createBuffer(1, b.length, engine.sr);
        buf.copyToChannel(b as Float32Array<ArrayBuffer>, 0);
        queue.enqueueBuffer(buf);
      }
    };

    // 변환은 한 번에 하나씩: 밀리면 쌓아 두었다가 차례로
    let busy = Promise.resolve();
    const session = { stopped: false };
    const recorder = new AudioRecorder();
    recorder.onAudioReady({ sampleRate: SR_16K, bufferLength: 1600, channelCount: 1 }, ({ buffer }) => {
      const data = buffer.getChannelData(0);
      const x = buffer.sampleRate === SR_16K ? Float32Array.from(data) : resample(data, buffer.sampleRate, SR_16K);
      busy = busy.then(async () => {
        if (session.stopped) return;
        const t0 = Date.now();
        try {
          const out = await proc.feed(x);
          if (out.length) setLagMs(Date.now() - t0);
          play(out);
        } catch (e: any) {
          setError(`변환 중 오류: ${e?.message ?? e}`);
          setStatus('error');
          stop();
        }
      });
    });
    const res = await recorder.start();
    if (res.status === 'error') {
      setError(`녹음을 시작하지 못했습니다: ${res.message}`);
      setStatus('error');
      return;
    }
    refs.current = { recorder, ctx, queue, session };
    setStatus('live');
  }, [stop]);

  return { status, error, lagMs, start, stop, setParams };
}
