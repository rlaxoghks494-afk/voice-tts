// 실시간 변환: 마이크(16kHz) → 폰 안에서 내 목소리로 변환 → 이어폰
import { useSyncExternalStore } from 'react';
import type { AudioBufferQueueSourceNode, AudioContext, AudioRecorder } from 'react-native-audio-api';

import { resample, SR_16K, InputLevel, FRAME_HOP } from './dsp';
import { RealtimeInput } from './realtimeInput';
import { EchoGuard } from './echo';
import { overlapLog, watchSpeed } from './callPipe';
import { PitchTracker, type ConvertOptions, type VoiceEngine } from './engine';
import { Brightness, DEFAULT_TONE, EqMatcher, type Tone, type VoiceProfile, DeEsser } from './timbre';
import { SpeakerPlayback } from './speaker';
import { requireOptionalNativeModule } from 'expo-modules-core';
import { Platform } from 'react-native';

/** 폰에 메아리 제거가 있는지. 모르면 있다고 봄 (기본 전화 스피커폰과 같은 폰 기능) */
function aecAvailable(): boolean {
  try { return Platform.OS !== 'android' || (requireOptionalNativeModule<{ aecAvailable(): boolean }>('CallVoice')?.aecAvailable() ?? true); } catch { return true; }
}
import { catchUp, CONTEXT_FRAMES, StreamProcessor, REALTIME_BLOCK } from './stream';
import { RunSummary } from './summary';
import { appState, callLog, perfInfo, reportWork } from './callLog';

/** 이어폰(유선·블루투스·USB)이 연결돼 있는지. 없으면 폰 스피커로 나감 */
const EARPHONES = ['Wired Headset', 'Wired Headphones', 'Bluetooth A2DP', 'Bluetooth SCO', 'Bluetooth LE Headset', 'USB Headset'];
const BT_MICS = ['Bluetooth SCO', 'Bluetooth LE Headset'];
async function earphonesConnected(): Promise<boolean> {
  try {
    const { AudioManager } = require('react-native-audio-api') as typeof import('react-native-audio-api');
    const info = await AudioManager.getDevicesInfo();
    // 블루투스 스피커·시계처럼 마이크 없는 블루투스(A2DP만)는 이어폰으로 치지 않음 (12-30)
    const btHeadset = info.availableInputs.some((d) => BT_MICS.includes(d.category));
    return info.availableOutputs.some((d) => EARPHONES.includes(d.category) && (d.category !== 'Bluetooth A2DP' || btHeadset));
  } catch { return true; } // 모르면 소리를 안 건드리는 이어폰 방식
}
/** 블루투스 이어폰 마이크 (연결돼 있을 때만) */
async function btMicDevice(): Promise<{ id: string } | null> {
  try {
    const { AudioManager } = require('react-native-audio-api') as typeof import('react-native-audio-api');
    const info = await AudioManager.getDevicesInfo();
    return info.availableInputs.find((d) => BT_MICS.includes(d.category)) ?? null;
  } catch { return null; }
}

export type RealtimeStatus = 'idle' | 'starting' | 'live' | 'error';

/** 실시간 블록 길이 (10ms 단위) */
export const BLOCK_FRAMES = REALTIME_BLOCK;

type View = {
  status: RealtimeStatus; error: string | null; playing: boolean; lagMs: number | null;
  /** 지금 실제로 쓰는 마이크 (실시간 변환 중일 때) */
  mic: 'phone' | 'earphone' | null;
};
type Running = { recorder?: AudioRecorder; ctx?: AudioContext; queue?: AudioBufferQueueSourceNode; session?: { stopped: boolean; playback: SpeakerPlayback }; route?: { remove(): void }; restart?: () => Promise<void>; engine?: VoiceEngine; sum?: RunSummary };

// 실시간 변환은 화면과 따로 앱에 하나만 둡니다. 화면 안에 두면 앱을 닫았다 열었을 때 새 화면이 돌고 있는 변환을 몰라서,
// '꺼짐'으로 보이고 멈출 수도 없었습니다 (01-01 유인나님)
function createRealtime() {
  let view: View = { status: 'idle', error: null, playing: false, lagMs: null, mic: null };
  const watchers = new Set<() => void>();
  const show = (next: Partial<View>) => { view = { ...view, ...next }; watchers.forEach((f) => f()); };
  const setStatus = (status: RealtimeStatus) => show({ status });
  const setError = (error: string | null) => show({ error });
  const setPlaying = (playing: boolean) => show({ playing });
  const setLagMs = (lagMs: number | null) => show({ lagMs });
  const setMic = (mic: View['mic']) => show({ mic });
  const btRef = { current: false };
  const refs: { current: Running } = { current: {} };

  const stop = async () => {
    const r = refs.current;
    if (r.session) { r.session.stopped = true; r.session.playback.stop(); }
    refs.current = {};
    if (r.session) { const sum = r.sum?.text(); if (sum) callLog(`R ${sum}`); callLog('R stop'); }
    r.engine?.hold(false);
    try { r.route?.remove(); } catch {}
    try { r.recorder?.clearOnAudioReady(); await r.recorder?.stop(); } catch {}
    setPlaying(false);
    try { if (r.queue) r.queue.onbufferended = null; } catch {}
    try { r.queue?.stop(); await r.ctx?.close(); } catch {}
    try {
      const { AudioManager } = require('react-native-audio-api') as typeof import('react-native-audio-api');
      await AudioManager.setInputDevice('default');
    } catch {}
    setMic(null);
    if (view.status !== 'error') setStatus('idle');
  };

  const params = { current: { semitones: 0, indexRate: undefined as number | undefined, profile: null as VoiceProfile | null, tone: DEFAULT_TONE as Tone, ambientGate: false } };
  /** 실시간 도중에 음높이·닮은 정도를 바꾸면 다음 조각부터 바로 반영됩니다 */
  // 이어폰·스피커 모드는 하나로 합쳤어요 (12-29 하린님). 이어폰이 없으면 스피커로 나가니까 메아리 제거를 켜고,
  // 이어폰이 있으면 소리를 그대로 둡니다. 도중에 이어폰을 끼거나 빼면 맞는 방식으로 다시 시작해요.
  const setParams = (semitones: number, indexRate?: number, profile: VoiceProfile | null = null, tone: Tone = DEFAULT_TONE, ambientGate = false) => { params.current = { semitones, indexRate, profile, tone, ambientGate }; };

  const start = async (engine: VoiceEngine, semitones: number, indexRate?: number, profile: VoiceProfile | null = null, tone: Tone = DEFAULT_TONE, btMic = false, ambientGate = false): Promise<void> => {
    if (refs.current.session) return; // 이미 시작했으면 하나 더 돌리지 않음
    params.current = { semitones, indexRate, profile, tone, ambientGate };
    // 시작하는 도중에 앱을 닫거나 멈추면 거기서 그만둠
    const playback = new SpeakerPlayback();
    const session = { stopped: false, playback };
    refs.current = { session, engine };
    setError(null);
    setStatus('starting');
    let speakerMode = !(await earphonesConnected());
    const bright = new Brightness(engine.sr);
    const deEss = new DeEsser(engine.sr);
    const eq = profile?.bands?.length ? new EqMatcher(profile.bands, engine.sr) : null;
    const pitchState = new PitchTracker();
    const { AudioContext, AudioManager, AudioRecorder } = require('react-native-audio-api') as typeof import('react-native-audio-api');
    const granted = (await AudioManager.requestRecordingPermissions()) === 'Granted';
    if (session.stopped) return;
    if (!granted) {
      refs.current = {};
      setError('마이크 권한이 필요합니다.');
      setStatus('error');
      return;
    }
    await AudioManager.setAudioSessionActivity(true);
    if (session.stopped) return;

    const ctx = new AudioContext({ sampleRate: engine.sr });
    const queue = ctx.createBufferQueueSource();
    queue.connect(ctx.destination);
    queue.start();
    refs.current = { ctx, queue, session, engine };

    // 메아리 막기 (스피커일 때만, 12-30·12-31 하린님): 조각 전체가 메아리면 변환하지 않고, 내 말과 섞여 있으면 메아리인 곳만 무음으로 (src/voice/echo.ts)
    const guard = new EchoGuard(BLOCK_FRAMES * 10);
    let blockPeak = 0, inPeak = 0;
    const isEcho = (inHz: number, _voiced: number, f0: Float32Array, from: number, wav: Float32Array) => speakerMode && guard.block(inHz, blockPeak, Date.now(), f0, from, wav);
    const echoParts = (f0: Float32Array, from: number, wav: Float32Array) => (speakerMode ? guard.parts(f0, from, wav, Date.now()) : []);
    /** 메아리는 다음 조각의 앞 문맥에도 남기지 않음: 앞 문맥이 2초라 그대로 두면 다음 내 말의 말 분석이 흐려짐 */
    const forget = (): [number, number][] => {
      const p = engine.lastPitch, end = engine.lastWindow;
      if (p.echo) return [[end - BLOCK_FRAMES * FRAME_HOP, end]];
      return p.echoParts.map(([x, y]) => [x * FRAME_HOP, y * FRAME_HOP]);
    };
    const options = (t: number): ConvertOptions => ({ semitones: params.current.semitones, indexRate: params.current.indexRate, target: params.current.profile ?? undefined, tailFrames: t, pitchTracker: pitchState, pitchCap: params.current.profile?.pitchHz, isEcho, echoParts, expression: params.current.tone.expression, steady: params.current.tone.steady, whileVoice: ahead });
    const processor = (speaker: boolean) => new StreamProcessor((w, t) => engine.convert(w, options(t)), engine.outHop, {
      blockFrames: BLOCK_FRAMES, stableJoin: true,
      // 앞쪽 문맥 2초 (블록 1초 + 문맥 2초, 문맥은 통화와 같게). 0.4초일 때는 이어 말하면 "기능"이 "지능"처럼 뭉개져 늘렸습니다 (12-30, 12-31 하린님).
      // 문맥은 말 분석에만 더 쓰이고, 목소리는 내보낼 길이만 만듭니다. 말이 더 늦어지지는 않습니다.
      // 음높이 흔들림은 PitchTracker가 따로 잡아 줍니다.
      contextFrames: CONTEXT_FRAMES,
      silenceRms: 0.005, forget,
    });
    // 스피커 모드인데 폰에 메아리 제거가 없으면: 변환 목소리가 나오는 동안은 마이크를 쓰지 않아요 (계속 맴도는 것 막기).
    // 메아리 제거가 있으면 이어폰과 똑같이 계속 받습니다
    const aec = aecAvailable();
    let proc = processor(false);
    let pending: Float32Array[] = [];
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

    // 다듬기까지 끝나 변환을 기다리는 블록들
    const line: { audio: Float32Array; peak: number; gain: number; lastPeak: number; at: number }[] = [];
    const sum = new RunSummary();
    /** 목소리를 GPU·NPU가 만드는 동안 다음 블록이 이미 와 있으면 그 말 분석을 미리 시작 */
    function ahead() {
      if (!line.length || !engine.canPrepare) return;
      const next = proc.peek([line[0].audio]);
      if (next) engine.prepareNext(next.window, options(next.tailFrames));
    }
    let busy = Promise.resolve();
    let logSeq = 0;
    const makeLevel = (_spk: boolean) => new InputLevel(); // 이어폰·스피커 모두 최대 5배 (12-30 하린님)
    let level = makeLevel(speakerMode);
    const input = new RealtimeInput(BLOCK_FRAMES * FRAME_HOP);
    // 블루투스 이어폰 마이크는 전화 음질(SCO, 8~16kHz + 잡음 제거)이라 발음이 뭉개질 수 있어
    // 기본은 폰 내장 마이크로 받습니다. 옵션을 켜도 블루투스 이어폰(마이크 있는 것)이 연결돼 있을 때만 그 마이크를 쓰고,
    // 없으면 오류 없이 폰 마이크 (12-30 하린님)
    btRef.current = btMic;
    let usingBt = false;
    /** 마이크 고르기: 블루투스 옵션이 켜져 있고 블루투스 이어폰 마이크가 있으면 그것, 아니면 폰 내장 마이크 */
    const pickMic = async (wantBt: boolean) => {
      const bt = wantBt ? await btMicDevice() : null;
      let ok = false;
      try {
        if (bt) { await AudioManager.setInputDevice(bt.id); ok = true; }
        else {
          const info = await AudioManager.getDevicesInfo();
          const builtIn = info.availableInputs.find((d) => d.category === 'Built-in Mic');
          if (builtIn) await AudioManager.setInputDevice(builtIn.id);
        }
      } catch {
        /* 고를 수 없으면 기본 마이크 */
      }
      usingBt = ok;
      setMic(ok ? 'earphone' : 'phone');
    };
    await pickMic(btMic);
    if (session.stopped) { setMic(null); return; }
    const onAudio = ({ buffer }: { buffer: { getChannelData(c: number): Float32Array; sampleRate: number } }) => {
      if (session.stopped || playback.blocked) return;
      // 스피커인데 폰에 메아리 제거가 없으면 변환 목소리가 나오는 동안 마이크를 안 씀
      if (speakerMode && !aec && ctx.currentTime < queuedUntil + 0.2) return;
      const data = buffer.getChannelData(0);
      const x = buffer.sampleRate === SR_16K ? Float32Array.from(data) : resample(data, buffer.sampleRate, SR_16K);
      let pk = 0; for (let i = 0; i < x.length; i++) pk = Math.max(pk, Math.abs(x[i]));
      inPeak = Math.max(inPeak, pk);
      // 마이크 소리 다듬기는 들어온 순서대로 바로 하고, 변환할 블록이 차면 줄을 세움
      const ready = input.push(x, params.current.ambientGate, level);
      if (!ready) return;
      line.push({ audio: ready, peak: inPeak, gain: level.lastGain, lastPeak: level.lastPeak, at: Date.now() });
      sum.waited(line.length - 1);
      inPeak = 0;
      ahead();
      busy = busy.then(async () => {
        const block = line.shift()!;
        if (session.stopped) return;
        const t0 = Date.now();
        try {
          blockPeak = block.peak;
          // 주변 소리 막기: 통화와 같은 문턱 (내 말보다 작은 소리는 5%로 줄임, 말 시작은 20ms 미리 보고 열고 말끝은 0.25초 붙잡음)
          const n0 = engine.converts;
          const out = await proc.feed(block.audio);
          if (session.stopped) return;
          if (out.length) {
            setLagMs(Date.now() - t0);
            // 실시간 기록 (숫자만, 소리는 저장 안 함, 12-30 하린님). 버전 글씨 길게 눌러 통화 기록과 같이 보냄
            const tm = engine.lastTiming, p = engine.lastPitch, conv = engine.converts > n0;
            // 메아리 막기용: 내 말소리 높이·크기, 내보낸 높이와 그 재생이 끝나는 때
            if (conv && !p.skipped) guard.learn(p, blockPeak, Date.now(), Date.now() + 1000 * (Math.max(0, queuedUntil - ctx.currentTime) + 0.3) + BLOCK_FRAMES * 10);
            const cutMs = 10 * p.echoParts.reduce((n, [x, y]) => n + y - x, 0);
            const bp = blockPeak;
            // 이 조각이 나갈 때까지 늦어진 시간. 밀렸으면 말이 없는 조각의 무음을 줄여 따라잡음 (stream.ts catchUp)
            const late = (Date.now() - block.at) / 1000 + (primed ? Math.max(0, queuedUntil - ctx.currentTime) : 0);
            sum.waited(line.length, late * 1000);
            let trim = 0;
            if (!conv) for (let i = 0; i < out.length; i++) { const n = out[i].length; out[i] = catchUp(out[i], engine.sr, late - trim); trim += (n - out[i].length) / engine.sr; }
            if (trim) sum.skipped('quiet', trim * 1000);
            const ms = Date.now() - t0, perf = perfInfo();
            if (conv && !p.skipped) sum.add(ms, tm, perf);
            callLog(`R #${++logSeq} wait=${line.length} late=${Math.round(late * 1000)}${trim ? ` trim=${Math.round(trim * 1000)}` : ''} ms=${ms}${conv ? (p.echo ? ' echo' : p.skipped ? ' skip' : cutMs ? ` cut=${cutMs}` : '') : ' quiet'} bp=${bp.toFixed(3)} in=${conv ? p.inHz : 0} out=${conv ? p.outHz : 0} v=${conv ? p.voiced : 0} gain=${block.gain.toFixed(1)} peak=${block.lastPeak.toFixed(3)} mic=${usingBt ? 'bt' : 'phone'} ${speakerMode ? 'speaker' : 'earphone'} gate=${params.current.ambientGate ? 1 : 0} st=${params.current.semitones} idx=${params.current.indexRate ?? '-'} | vec=${conv ? tm.vec : 0} f0=${conv ? tm.pitch : 0} voice=${conv ? tm.voice : 0}${conv && tm.on ? ` on=${tm.on}` : ''}${conv ? overlapLog(tm) : ''} app=${appState()} ${perf}${conv ? reportWork(BLOCK_FRAMES * 10, ms) : ''}`);
            if (conv && !p.skipped) watchSpeed(engine, ms, BLOCK_FRAMES * 10);
          }
          pending.push(...out);
          if (pending.some(b => b.length)) play(pending, false);
          pending = [];
        } catch (e: any) {
          if (session.stopped) return;
          setError(`변환 중 오류: ${e?.message ?? e}`);
          setStatus('error');
          stop();
        }
      });
    };
    // 스피커 모드만 메아리 제거가 붙은 마이크 (이어폰은 스피커로 나오는 소리가 없어서 그대로)
    const openRecorder = async (spk: boolean) => {
      const rec = new AudioRecorder(spk ? { androidInputPreset: 'voiceCommunication' } : undefined);
      refs.current.recorder = rec;
      rec.onAudioReady({ sampleRate: SR_16K, bufferLength: 1600, channelCount: 1 }, onAudio as any);
      const res = await rec.start();
      if (session.stopped) { try { rec.clearOnAudioReady(); await rec.stop(); } catch {} } // 마이크를 여는 사이에 멈췄으면 다시 닫음
      return { rec, res };
    };
    refs.current = { ctx, queue, session, engine, sum };
    engine.hold(true); // GPU·NPU를 골랐으면 CPU용 모델도 열어 둬서, 오류가 나도 끊기지 않게
    const { res } = await openRecorder(speakerMode);
    if (session.stopped) return;
    if (res.status === 'error') {
      await stop();
      setError(`녹음을 시작하지 못했습니다: ${res.message}`);
      setStatus('error');
      return;
    }
    setStatus('live');
    callLog(`R start ${speakerMode ? 'speaker' : 'earphone'} mic=${usingBt ? 'bt' : 'phone'} block=${BLOCK_FRAMES} eq=${eq ? (eq.lastDb.join('/') || 'wait') : 'none'}${profile?.outBands?.length ? ' fixed' : ''} pitch=${profile?.pitchHz ?? 0}`);
    // 이어폰을 끼거나 빼면, 또는 도중에 블루투스 마이크 옵션을 바꾸면: 변환은 멈추지 않고 마이크만 바꿔 끼움 (12-30 하린님 "항상 유지되게").
    // 소리 내보내기·변환 상태·재생 대기열은 그대로. 스피커↔이어폰이 바뀌면 메아리 제거 켜고 끄기 때문에 마이크만 새로 엶 (그 사이 잠깐 마이크 소리만 빔)
    try {
      const { AudioManager: AM } = require('react-native-audio-api') as typeof import('react-native-audio-api');
      let switching = false;
      const restart = async () => {
        if (switching || session.stopped) return;
        switching = true;
        try {
          const spk = !(await earphonesConnected());
          const wantBt = btRef.current && !!(await btMicDevice());
          if (session.stopped || (spk === speakerMode && wantBt === usingBt)) return;
          callLog(`R switch ${spk ? 'speaker' : 'earphone'} bt=${wantBt ? 1 : 0} (was ${speakerMode ? 'speaker' : 'earphone'} bt=${usingBt ? 1 : 0})`);
          if (spk !== speakerMode) {
            const old = refs.current.recorder;
            try { old?.clearOnAudioReady(); await old?.stop(); } catch {}
            if (session.stopped) return;
            speakerMode = spk;
            level = makeLevel(spk);
            await pickMic(wantBt);
            const { res: r2 } = await openRecorder(spk);
            if (r2.status === 'error' && !session.stopped) { await stop(); setError(`녹음을 다시 열지 못했습니다: ${r2.message}`); setStatus('error'); }
          } else {
            // 블루투스 마이크만 바뀜: 녹음은 이어진 채로 마이크만 옮김
            await pickMic(wantBt);
          }
        } finally { switching = false; }
      };
      refs.current.route = AM.addSystemEventListener('routeChange', () => { void restart(); });
      refs.current.restart = restart;
    } catch { /* 못 들으면 처음 방식 그대로 */ }
  };

  /** 블루투스 마이크 옵션은 변환 중에도 바꿀 수 있음: 변환은 이어지고 마이크만 바뀜 */
  const setBtMic = (on: boolean) => { btRef.current = on; void refs.current.restart?.(); };
  /** 앱을 종료함(최근 앱에서 밀어 닫기 등): 변환도 끔. 홈으로 나가거나 다른 앱을 쓰는 것은 종료가 아니라 계속 돎 */
  const closed = async () => { await stop(); show({ status: 'idle', error: null, lagMs: null }); };
  /** 돌고 있는 변환이 쓰는 엔진 (화면이 새로 만들어졌을 때 모델을 또 열지 않고 이어 씀) */
  const engine = () => refs.current.engine ?? null;
  return { view: () => view, watch: (f: () => void) => { watchers.add(f); return () => { watchers.delete(f); }; }, closed, engine, start, stop, setParams, setBtMic };
}

const realtime = createRealtime();
export const runningEngine = realtime.engine;
if (Platform.OS === 'android') {
  requireOptionalNativeModule<{ addListener(name: 'appClosed', f: () => void): unknown }>('CallVoice')?.addListener('appClosed', () => { void realtime.closed(); });
}

export function useRealtime() {
  const { start, stop, setParams, setBtMic } = realtime;
  return { ...useSyncExternalStore(realtime.watch, realtime.view), start, stop, setParams, setBtMic };
}
