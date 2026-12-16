// 서버와 주고받는 실시간 오디오 형식: 22050Hz 모노 16비트 PCM (리틀 엔디언)
export const STREAM_SAMPLE_RATE = 22050;

export function floatToPcm16(x: Float32Array): ArrayBuffer {
  const out = new DataView(new ArrayBuffer(x.length * 2));
  for (let i = 0; i < x.length; i++) {
    const v = Math.max(-1, Math.min(1, x[i]));
    out.setInt16(i * 2, Math.round(v * 32767), true);
  }
  return out.buffer;
}

export function pcm16ToFloat(buf: ArrayBuffer): Float32Array<ArrayBuffer> {
  const view = new DataView(buf);
  const out = new Float32Array(buf.byteLength >> 1);
  for (let i = 0; i < out.length; i++) out[i] = view.getInt16(i * 2, true) / 32768;
  return out;
}
