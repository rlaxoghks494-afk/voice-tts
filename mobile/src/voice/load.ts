import { SR_16K } from './dsp';

/** 아무 음성 파일이나 16kHz 모노로 읽기 */
export async function load16k(uri: string): Promise<Float32Array> {
  const { decodeAudioData } = require('react-native-audio-api') as typeof import('react-native-audio-api');
  // 릴리스 앱에서는 file:// 로 시작하지 않는 경로를 "앱에 들어 있는 자원"으로 착각하므로 꼭 file:// 를 붙입니다.
  const src = uri.startsWith('file://') || uri.startsWith('http') ? uri : `file://${uri}`;
  const buf = await decodeAudioData(src, SR_16K);
  if (buf.numberOfChannels === 1) return Float32Array.from(buf.getChannelData(0));
  const a = buf.getChannelData(0);
  const b = buf.getChannelData(1);
  return Float32Array.from(a, (v, i) => (v + b[i]) / 2);
}
