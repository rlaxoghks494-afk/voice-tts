// 실시간 변환: 마이크(16kHz) → 폰 안에서 내 목소리로 변환 → 이어폰
import { useCallback, useRef, useState } from 'react';
import type { AudioBufferQueueSourceNode, AudioContext, AudioRecorder } from 'react-native-audio-api';

import { resample, rms, SR_16K } from './dsp';
import { PitchTracker, type VoiceEngine } from './engine';
import { Brightness, DEFAULT_TONE, EqMatcher, type Tone, type VoiceProfile } from './timbre';
import { StreamProcessor } from './stream';

export type RealtimeStatus = 'idle' | 'starting' | 'live' | 'error';

/** 실시간 블록 길이 (10ms 단위) */
export const BLOCK_FRAMES = 50;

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

  const params = useRef({ semitones: 0, indexRate: undefined as number | undefined, profile: null as VoiceProfile | null, speakerMode: false, tone: DEFAULT_TONE as Tone });
  /** 실시간 도중에 음높이·닮은 정도를 바꾸면 다음 조각부터 바로 반영됩니다 */
  const setParams = useCallback((semitones: number, indexRate?: number, profile: VoiceProfile | null = null, speakerMode = false, tone: Tone = DEFAULT_TONE) => { params.current = { semitones, indexRate, profile, speakerMode, tone }; }, []);

  const start = useCallback(async (engine: VoiceEngine, semitones: number, indexRate?: number, profile: VoiceProfile | null = null, speakerMode = false, tone: Tone = DEFAULT_TONE) => {
    params.current = { semitones, indexRate, profile, speakerMode, tone };
    const bright = new Brightness(engine.sr);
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

    const proc = new StreamProcessor((w, t) => engine.convert(w, { semitones: params.current.semitones, indexRate: params.current.indexRate, target: params.current.profile ?? undefined, tailFrames: t, pitchTracker: pitchState, expression: params.current.tone.expression }), engine.outHop, {
      blockFrames: BLOCK_FRAMES,
      // 앞쪽 문맥 0.5초. 1.2초일 때는 0.4초 소리마다 1.6초를 계산해야 해서 폰이 못 따라가 끊겼습니다.
      // 음높이 흔들림은 PitchTracker가 따로 잡아 줍니다.
      contextFrames: 50,
    });
    let primed = false;
    let queuedUntil = 0; // 재생 대기열이 끝나는 시각 (초)
    let voicedUntil = 0; // 변환된 말소리가 스피커에서 끝나는 시각 (초)
    const play = (blocks: Float32Array[]) => {
      for (let b of blocks) {
        if (!b.length) continue;
        // 재생할 소리가 바닥났으면 (처음 포함) 0.3초 여유를 두고 다시 시작:
        // 계산이 조금 늦을 때 단어 중간마다 뚝뚝 끊기지 않고, 잠깐 쉬었다가 이어지게
        const now = ctx.currentTime;
        if (!primed || now >= queuedUntil - 0.02) {
          primed = true;
          const pad = ctx.createBuffer(1, Math.round(0.3 * engine.sr), engine.sr);
          queue.enqueueBuffer(pad);
          queuedUntil = now + 0.3;
        }
        queuedUntil += b.length / engine.sr;
        // 스피커 모드: 소리가 실제로 나오는 동안은 마이크를 무시 (스피커 소리가 다시 들어가 울리지 않게)
        if (rms(b) > 0.01) voicedUntil = queuedUntil;
        if (eq) { eq.observe(b); b = eq.process(b); }
        b = bright.process(b, params.current.tone.brightness);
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
      let x = buffer.sampleRate === SR_16K ? Float32Array.from(data) : resample(data, buffer.sampleRate, SR_16K);
      // 스피커 모드: 내 목소리가 스피커로 나오는 중(+ 방 울림 0.3초)이면 이 마이크 소리는 무음으로
      if (params.current.speakerMode && ctx.currentTime < voicedUntil + 0.3) x = new Float32Array(x.length);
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
