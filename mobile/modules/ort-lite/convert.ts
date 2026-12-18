/** 출력 바이트를 자료형에 맞게 읽어 Float32Array로 바꿉니다 (안드로이드는 리틀 엔디언).
 *  SWIFT 음높이 모델의 pitch 출력은 float64라서, float32로 읽으면 쉰 소리가 났습니다. */
export function toFloat32(bytes: Uint8Array, type: string): Float32Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const read = (size: number, get: (off: number) => number) => {
    const out = new Float32Array(Math.floor(bytes.byteLength / size));
    for (let i = 0; i < out.length; i++) out[i] = get(i * size);
    return out;
  };
  switch (type) {
    case 'float32': return read(4, (o) => view.getFloat32(o, true));
    case 'float64': return read(8, (o) => view.getFloat64(o, true));
    case 'int32': return read(4, (o) => view.getInt32(o, true));
    case 'int64': return read(8, (o) => view.getInt32(o + 4, true) * 4294967296 + view.getUint32(o, true));
    default: throw new Error(`지원하지 않는 출력 자료형: ${type}`);
  }
}
