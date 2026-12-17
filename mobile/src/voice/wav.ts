// float32 음성을 16비트 WAV 파일 바이트로
export function encodeWav(x: Float32Array, sr: number): Uint8Array {
  const buf = new ArrayBuffer(44 + x.length * 2);
  const v = new DataView(buf);
  const str = (o: number, s: string) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + x.length * 2, true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sr, true); v.setUint32(28, sr * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, x.length * 2, true);
  for (let i = 0; i < x.length; i++) v.setInt16(44 + i * 2, Math.round(Math.max(-1, Math.min(1, x[i])) * 32767), true);
  return new Uint8Array(buf);
}

/** 16비트 PCM 또는 32비트 float WAV를 모노 float32로 읽습니다. 지원하지 않는 형식이면 null */
export function decodeWav(bytes: Uint8Array): { data: Float32Array; sr: number } | null {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (o: number) => String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]);
  if (bytes.length < 44 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return null;
  let fmt = 0, ch = 0, sr = 0, bits = 0, off = 12;
  while (off + 8 <= bytes.length) {
    const id = tag(off), size = v.getUint32(off + 4, true), body = off + 8;
    if (id === 'fmt ') {
      fmt = v.getUint16(body, true); ch = v.getUint16(body + 2, true); sr = v.getUint32(body + 4, true); bits = v.getUint16(body + 14, true);
      if (fmt === 0xfffe && size >= 26) fmt = v.getUint16(body + 24, true); // WAVE_FORMAT_EXTENSIBLE
    } else if (id === 'data') {
      if (!ch || !sr) return null;
      const bps = bits / 8, n = Math.floor(Math.min(size, bytes.length - body) / (bps * ch));
      const out = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        let s = 0;
        for (let c = 0; c < ch; c++) {
          const o = body + (i * ch + c) * bps;
          if (fmt === 1 && bits === 16) s += v.getInt16(o, true) / 32768;
          else if (fmt === 3 && bits === 32) s += v.getFloat32(o, true);
          else return null;
        }
        out[i] = s / ch;
      }
      return { data: out, sr };
    }
    off = body + size + (size & 1);
  }
  return null;
}
