/** 내 녹음의 말소리 조각 (녹음 파일로 등록할 때 만듦).
 *  모델의 index.onnx는 학습할 때 쓴 녹음에서만 비슷한 조각을 찾습니다. 여기서는 등록한 녹음 파일의
 *  말소리 특징(contentvec)도 K개 묶음으로 저장해 두고, 변환할 때 같이 찾아 섞어서 지금 내 녹음에 더 가깝게 합니다. */
/** same: 모델 index에 이미 있는 말소리와 거의 같음 → 평소엔 섞지 않고, 통화가 밀릴 때 가벼운 대신용으로만 씀 */
export type MineFeats = { k: number; c: number; centers: Float32Array; same?: boolean };

export const MINE_K = 128;

/** 결정적인 k-평균 (같은 녹음이면 같은 결과). data: n × c */
export function kmeans(data: Float32Array, n: number, c: number, k = MINE_K, iters = 8): Float32Array {
  k = Math.min(k, n);
  const centers = new Float32Array(k * c);
  for (let j = 0; j < k; j++) centers.set(data.subarray(Math.floor((j * n) / k) * c, Math.floor((j * n) / k) * c + c), j * c);
  const assign = new Int32Array(n);
  for (let it = 0; it < iters; it++) {
    for (let i = 0; i < n; i++) assign[i] = nearest(data, i * c, centers, k, c);
    const sum = new Float64Array(k * c);
    const cnt = new Int32Array(k);
    for (let i = 0; i < n; i++) {
      const a = assign[i];
      cnt[a]++;
      for (let d = 0; d < c; d++) sum[a * c + d] += data[i * c + d];
    }
    for (let j = 0; j < k; j++) if (cnt[j]) for (let d = 0; d < c; d++) centers[j * c + d] = sum[j * c + d] / cnt[j];
  }
  return centers;
}

function nearest(x: Float32Array, off: number, centers: Float32Array, k: number, c: number) {
  let best = 0, bd = Infinity;
  for (let j = 0; j < k; j++) {
    let d = 0;
    for (let e = 0; e < c; e++) { const v = x[off + e] - centers[j * c + e]; d += v * v; }
    if (d < bd) { bd = d; best = j; }
  }
  return best;
}

/** 프레임마다 가까운 묶음 4개를 1/거리² 가중으로 섞은 특징 (Applio index와 같은 방식) */
export function retrieve(feats: Float32Array, from: number, t: number, mine: MineFeats): Float32Array {
  const { k, c, centers } = mine;
  const out = new Float32Array((t - from) * c);
  const top = 4;
  const bi = new Int32Array(top), bd = new Float64Array(top);
  for (let i = from; i < t; i++) {
    bd.fill(Infinity);
    for (let j = 0; j < k; j++) {
      let d = 0;
      for (let e = 0; e < c; e++) { const v = feats[i * c + e] - centers[j * c + e]; d += v * v; }
      if (d < bd[top - 1]) {
        let p = top - 1;
        while (p > 0 && bd[p - 1] > d) { bd[p] = bd[p - 1]; bi[p] = bi[p - 1]; p--; }
        bd[p] = d; bi[p] = j;
      }
    }
    let wsum = 0;
    const o = (i - from) * c;
    for (let q = 0; q < top && Number.isFinite(bd[q]); q++) {
      const w = 1 / Math.max(bd[q], 1e-9);
      wsum += w;
      for (let e = 0; e < c; e++) out[o + e] += w * centers[bi[q] * c + e];
    }
    if (wsum > 0) for (let e = 0; e < c; e++) out[o + e] /= wsum;
  }
  return out;
}

/** 저장 형식: [k, c, same] (float32 3개) + 묶음 */
export function encodeMine(m: MineFeats): Uint8Array {
  const a = new Float32Array(3 + m.centers.length);
  a[0] = m.k; a[1] = m.c; a[2] = m.same ? 1 : 0; a.set(m.centers, 3);
  return new Uint8Array(a.buffer);
}

export function decodeMine(bytes: Uint8Array): MineFeats | null {
  if (bytes.byteLength < 8 || bytes.byteLength % 4) return null;
  const a = new Float32Array(bytes.slice().buffer);
  const k = a[0], c = a[1];
  if (!(k > 0 && c > 0) || a.length !== 3 + k * c || !a.every(Number.isFinite)) return null;
  return { k, c, same: a[2] === 1, centers: a.slice(3) };
}
