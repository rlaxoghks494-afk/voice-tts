/** 출력 바이트를 자료형에 맞게 읽어 Float32Array로 바꿉니다 (안드로이드는 리틀 엔디언).
 *  SWIFT 음높이 모델의 pitch 출력은 float64라서, float32로 읽으면 쉰 소리가 났습니다. */
export function toFloat32(bytes: Uint8Array, type: string): Float32Array {
  // float32는 이미 그 모양이라, 숫자를 하나씩 옮기지 않고 받은 메모리를 그대로 봅니다 (받을 때마다 새 메모리라 겹치지 않음)
  if (type === 'float32' && bytes.byteOffset % 4 === 0) return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >> 2);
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

/** 5초 넘는 입력인지. 글 읽기·녹음 등록처럼 긴 계산은 메모리를 몇백 MB 더 잡고 앱이 계속 쥐고 있어서, 끝나면 돌려줍니다.
 *  통화·실시간 조각(2.4초 이하)은 매번 돌려주면 다시 받느라 CPU를 더 써서 그대로 둡니다. */
export function isLong(feeds: Record<string, { dims: readonly number[] }>): boolean {
  const n = (name: string) => feeds[name]?.dims[1] ?? 0;
  return n('audio') > 5 * 16000 || n('phone') > 5 * 100 || n('feats') > 5 * 50;
}
