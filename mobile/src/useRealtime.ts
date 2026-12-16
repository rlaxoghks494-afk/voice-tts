// 실시간 변환: 마이크 → (WebSocket) → 서버에서 내 목소리로 변환 → 스피커/이어폰
import { useCallback, useRef, useState } from 'react';
import { AudioContext, AudioManager, AudioRecorder } from 'react-native-audio-api';
import type { AudioBufferQueueSourceNode } from 'react-native-audio-api';

import { realtimeUrl, Settings } from './api';
import { floatToPcm16, pcm16ToFloat, STREAM_SAMPLE_RATE } from './pcm';

export type RealtimeStatus = 'idle' | 'connecting' | 'live' | 'error';

export function useRealtime(settings: Settings) {
  const [status, setStatus] = useState<RealtimeStatus>('idle');
  const [error, setError] = useState<string | null>(null);
  const refs = useRef<{
    ws?: WebSocket;
    recorder?: AudioRecorder;
    ctx?: AudioContext;
    queue?: AudioBufferQueueSourceNode;
  }>({});

  const stop = useCallback(async () => {
    const r = refs.current;
    refs.current = {};
    try { r.recorder?.clearOnAudioReady(); await r.recorder?.stop(); } catch {}
    try { if (r.ws?.readyState === WebSocket.OPEN) r.ws.send('end'); r.ws?.close(); } catch {}
    try { r.queue?.stop(); await r.ctx?.close(); } catch {}
    setStatus((s) => (s === 'error' ? s : 'idle'));
  }, []);

  const start = useCallback(async (profile: string) => {
    setError(null);
    setStatus('connecting');
    const perm = await AudioManager.requestRecordingPermissions();
    if (perm !== 'Granted') {
      setError('마이크 권한이 필요합니다.');
      setStatus('error');
      return;
    }
    // 이어폰 사용을 권장: 스피커로 나오면 변환된 소리가 다시 마이크로 들어갑니다.
    AudioManager.setSystemOptions({
      ios: { category: 'playAndRecord', mode: 'voiceChat', options: ['defaultToSpeaker', 'allowBluetoothHFP'] },
    });
    await AudioManager.setAudioSessionActivity(true);

    const ctx = new AudioContext({ sampleRate: STREAM_SAMPLE_RATE });
    const queue = ctx.createBufferQueueSource();
    queue.connect(ctx.destination);
    queue.start();

    const ws = new WebSocket(realtimeUrl(settings, profile));
    ws.binaryType = 'arraybuffer';
    ws.onmessage = (e) => {
      if (!(e.data instanceof ArrayBuffer)) return;
      const samples = pcm16ToFloat(e.data);
      const buf = ctx.createBuffer(1, samples.length, STREAM_SAMPLE_RATE);
      buf.copyToChannel(samples, 0);
      queue.enqueueBuffer(buf);
    };
    ws.onerror = () => {
      setError('서버에 연결하지 못했습니다. 서버 주소를 확인해 주세요.');
      setStatus('error');
      stop();
    };
    ws.onclose = (e) => {
      if (e.code === 4404) setError('선택한 목소리 프로필이 서버에 없습니다.');
      if (e.code === 4401) setError('API 키가 맞지 않습니다.');
    };

    const recorder = new AudioRecorder();
    recorder.onAudioReady(
      { sampleRate: STREAM_SAMPLE_RATE, bufferLength: 2205, channelCount: 1 }, // 0.1초 단위
      ({ buffer }) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        const data = buffer.getChannelData(0);
        // 기기가 요청한 샘플레이트를 못 맞추면 간단히 리샘플
        const x = buffer.sampleRate === STREAM_SAMPLE_RATE ? data : resampleLinear(data, buffer.sampleRate, STREAM_SAMPLE_RATE);
        ws.send(floatToPcm16(x));
      },
    );

    ws.onopen = async () => {
      const res = await recorder.start();
      if (res.status === 'error') {
        setError(`녹음을 시작하지 못했습니다: ${res.message}`);
        setStatus('error');
        stop();
        return;
      }
      setStatus('live');
    };
    refs.current = { ws, recorder, ctx, queue };
  }, [settings, stop]);

  return { status, error, start, stop };
}

function resampleLinear(x: Float32Array, from: number, to: number): Float32Array {
  const n = Math.floor((x.length * to) / from);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = (i * from) / to;
    const j = Math.floor(t);
    const f = t - j;
    out[i] = (x[j] ?? 0) * (1 - f) + (x[j + 1] ?? x[j] ?? 0) * f;
  }
  return out;
}
