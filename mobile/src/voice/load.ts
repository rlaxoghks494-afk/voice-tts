import { File } from 'expo-file-system';

import { resample, SR_16K } from './dsp';
import { decodeWav } from './wav';

/** 아무 음성 파일이나 16kHz 모노로 읽기 */
export async function load16k(uri: string): Promise<Float32Array> {
  const { decodeAudioData } = require('react-native-audio-api') as typeof import('react-native-audio-api');
  // 릴리스 앱에서는 file:// 로 시작하지 않는 경로를 "앱에 들어 있는 자원"으로 착각하므로 꼭 file:// 를 붙입니다.
  const src = uri.startsWith('file://') || uri.startsWith('http') ? uri : `file://${uri}`;
  // WAV(앱이 만든 결과, 폰 TTS)는 직접 읽습니다. 디코더가 가끔 "지원하지 않는 형식"이라며 실패해서요.
  if (src.toLowerCase().endsWith('.wav')) {
    try {
      const w = decodeWav(await new File(src).bytes());
      if (w) return w.sr === SR_16K ? w.data : resample(w.data, w.sr, SR_16K);
    } catch { /* 아래 디코더로 */ }
  }
  const buf = await decodeAudioData(src, SR_16K);
  if (buf.numberOfChannels === 1) return Float32Array.from(buf.getChannelData(0));
  const a = buf.getChannelData(0);
  const b = buf.getChannelData(1);
  return Float32Array.from(a, (v, i) => (v + b[i]) / 2);
}
