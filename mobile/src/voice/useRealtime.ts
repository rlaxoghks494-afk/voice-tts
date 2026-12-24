// 실시간 변환: 마이크(16kHz) → 폰 안에서 내 목소리로 변환 → 이어폰
import { useCallback, useRef, useState } from 'react';
import type { AudioBufferQueueSourceNode, AudioContext, AudioRecorder } from 'react-native-audio-api';

import { resample, SR_16K, InputLevel, NoiseGate } from './dsp';
import { PitchTracker, type VoiceEngine } from './engine';
import { Brightness, DEFAULT_TONE, EqMatcher, type Tone, type VoiceProfile, DeEsser } from './timbre';
import { SpeakerPlayback, SpeakerTurn } from './speaker';
import { StreamProcessor } from './stream';

export type RealtimeStatus = 'idle' | 'starting' | 'live' | 'error';

/** 실시간 블록 길이 (10ms 단위) */
export const BLOCK_FRAMES = 70; // 0.7초씩: 0.5초일 때 폴드8에서 블록 처리가 600ms를 넘어 끊겼음

export function useRealtime() {
  const [status, setStatus] = useState<RealtimeStatus>('idle');
  const [error, setError] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);
  const [lagMs, setLagMs] = useState<number | null>(null);
  const refs = useRef<{ recorder?: AudioRecorder; ctx?: AudioContext; queue?: AudioBufferQueueSourceNode; session?: { stopped: boolean; playback: SpeakerPlayback } }>({});

  const stop = useCallback(async () => {
    const r = refs.current;
    if (r.session) { r.session.stopped = true; r.session.playback.stop(); }
    refs.current = {};
    try { r.recorder?.clearOnAudioReady(); await r.recorder?.stop(); } catch {}
    setPlaying(false);
    try { if (r.queue) r.queue.onbufferended = null; } catch {}
    try { r.queue?.stop(); await r.ctx?.close(); } catch {}
    try {
      const { AudioManager } = require('react-native-audio-api') as typeof import('react-native-audio-api');
      await AudioManager.setInputDevice('default');
    } catch {}
    setStatus((s) => (s === 'error' ? s : 'idle'));
  }, []);

  const params = useRef({ semitones: 0, indexRate: undefined as number | undefined, profile: null as VoiceProfile | null, speakerMode: false, tone: DEFAULT_TONE as Tone });
  /** 실시간 도중에 음높이·닮은 정도를 바꾸면 다음 조각부터 바로 반영됩니다 */
  // 스피커 모드: 버튼을 누르고 있는 동안만 말을 받고, 떼면 변환해서 들려줍니다.
  const talk = useRef({ holding: false, talked: false });
  const [holding, setHolding] = useState(false);
  const pressTalk = useCallback(() => { talk.current.holding = true; setHolding(true); }, []);
  const releaseTalk = useCallback(() => { talk.current.holding = false; setHolding(false); }, []);
  const setParams = useCallback((semitones: number, indexRate?: number, profile: VoiceProfile | null = null, speakerMode = false, tone: Tone = DEFAULT_TONE) => { params.current = { semitones, indexRate, profile, speakerMode, tone }; }, []);

  const start = useCallback(async (engine: VoiceEngine, semitones: number, indexRate?: number, profile: VoiceProfile | null = null, speakerMode = false, tone: Tone = DEFAULT_TONE, btMic = false) => {
    params.current = { semitones, indexRate, profile, speakerMode, tone };
    talk.current = { holding: false, talked: false };
    const bright = new Brightness(engine.sr);
    const deEss = new DeEsser(engine.sr);
    const eq = profile?.bands?.length ? new EqMatcher(profile.bands, engine.sr) : null;
    const pitchState = new PitchTracker();
    pitchState.seed(profile);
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

    const processor = (speaker: boolean) => new StreamProcessor((w, t) => engine.convert(w, { semitones: params.current.semitones, indexRate: params.current.indexRate, target: params.current.profile ?? undefined, tailFrames: t, pitchTracker: pitchState, expression: params.current.tone.expression }), engine.outHop, {
      blockFrames: BLOCK_FRAMES, stableJoin: true,
      // 앞쪽 문맥 0.4초 (블록 0.7초 + 문맥 0.4초 = 소리 1초당 1.6초 계산). 1.2초일 때는 0.4초 소리마다 1.6초를 계산해야 해서 폰이 못 따라가 끊겼습니다.
      // 음높이 흔들림은 PitchTracker가 따로 잡아 줍니다.
      contextFrames: 40,
      // 스피커는 이미 발화 구간을 골랐다. 0.5초 평균이 작은 첫소리와 말끝도 변환한다.
      silenceRms: speaker ? 0 : 0.005,
    });
    const turn = new SpeakerTurn();
    const playback = new SpeakerPlayback();
    let mode = speakerMode;
    let proc = processor(mode);
    let pending: Float32Array[] = [];
    let lastPacket = 0;
    let primed = false;
    let queuedUntil = 0; // 재생 대기열이 끝나는 시각 (초)
    queue.onbufferended = ({ bufferId, isLastBufferInQueue }) => playback.ended(bufferId, isLastBufferInQueue);
    const play = (blocks: Float32Array[], speaker: boolean) => {
      let last: string | undefined;
      for (let b of blocks) {
        if (!b.length) continue;
        // 재생할 소리가 바닥났으면 (처음 포함) 0.3초 여유를 두고 다시 시작:
        // 계산이 조금 늦을 때 단어 중간마다 뚝뚝 끊기지 않고, 잠깐 쉬었다가 이어지게
        const now = ctx.currentTime;
        if (speaker) {
          queuedUntil = Math.max(queuedUntil, now);
        } else if (!primed || now >= queuedUntil - 0.02) {
          primed = true;
          const pad = ctx.createBuffer(1, Math.round(0.3 * engine.sr), engine.sr);
          queue.enqueueBuffer(pad);
          queuedUntil = now + 0.3;
        }
        queuedUntil += b.length / engine.sr;
        if (eq) { eq.observe(b); b = eq.process(b); }
        b = bright.process(deEss.process(b), params.current.tone.brightness);
        const buf = ctx.createBuffer(1, b.length, engine.sr);
        buf.copyToChannel(b as Float32Array<ArrayBuffer>, 0);
        last = queue.enqueueBuffer(buf);
      }
      if (last === undefined) throw new Error('재생할 소리가 없습니다.');
      return { last, duration: Math.max(0, queuedUntil - ctx.currentTime) };
    };

    let busy = Promise.resolve();
    const level = new InputLevel();
    const gate = new NoiseGate();
    const session = { stopped: false, playback };
    // 블루투스 이어폰 마이크는 전화 음질(SCO, 8~16kHz + 잡음 제거)이라 발음이 뭉개질 수 있어
    // 기본은 폰 내장 마이크로 받습니다. 이어폰마다 달라서 옵션으로 블루투스 마이크를 쓸 수 있어요.
    if (!btMic) try {
      const info = await AudioManager.getDevicesInfo();
      const builtIn = info.availableInputs.find((d) => d.category === 'Built-in Mic');
      if (builtIn) await AudioManager.setInputDevice(builtIn.id);
    } catch {
      /* 고를 수 없으면 기본 마이크 */
    }
    const recorder = new AudioRecorder();
    refs.current = { recorder, ctx, queue, session };
    recorder.onAudioReady({ sampleRate: SR_16K, bufferLength: 1600, channelCount: 1 }, ({ buffer }) => {
      if (session.stopped || playback.blocked) return;
      const speaker = params.current.speakerMode;
      const data = buffer.getChannelData(0);
      const x = buffer.sampleRate === SR_16K ? Float32Array.from(data) : resample(data, buffer.sampleRate, SR_16K);
      if (!speaker) turn.reset();
      let packet: { audio: Float32Array; finish: boolean } | null;
      if (!speaker) packet = { audio: x, finish: false };
      else if (talk.current.holding) { talk.current.talked = true; packet = { audio: x, finish: false }; }
      else if (talk.current.talked) { talk.current.talked = false; packet = { audio: x, finish: true }; }
      else packet = null; // 버튼을 누르지 않을 때는 마이크 소리를 쓰지 않음
      if (!packet) return;
      const packetId = ++lastPacket;
      busy = busy.then(async () => {
        if (session.stopped) return;
        const t0 = Date.now();
        try {
          if (speaker !== mode) {
            pending.push(...await proc.flush());
            if (session.stopped) return;
            mode = speaker;
            proc = processor(mode);
          }
          const out = await proc.feed(level.process(gate.process(packet.audio)));
          if (session.stopped) return;
          if (out.length) setLagMs(Date.now() - t0);
          pending.push(...out);
          if (speaker) {
            if (!packet.finish) return;
            pending.push(...await proc.flush());
            if (session.stopped) return;
            proc = processor(true);
            // 느린 기기에서 변환 도중 다시 말하기 시작했다면 재생을 미룬다.
            if (talk.current.holding || packetId !== lastPacket) return;
            turn.reset();
            if (pending.some(b => b.length)) {
              setPlaying(true);
              await playback.play(recorder, () => play(pending, true));
              if (session.stopped) return;
              setPlaying(false);
            }
          } else if (pending.some(b => b.length)) play(pending, false);
          pending = [];
        } catch (e: any) {
          if (session.stopped) return;
          setError(`변환 중 오류: ${e?.message ?? e}`);
          setStatus('error');
          stop();
        }
      });
    });
    const res = await recorder.start();
    if (session.stopped) return;
    if (res.status === 'error') {
      await stop();
      setError(`녹음을 시작하지 못했습니다: ${res.message}`);
      setStatus('error');
      return;
    }
    setStatus('live');
  }, [stop]);

  return { status, error, lagMs, playing, holding, pressTalk, releaseTalk, start, stop, setParams };
}
