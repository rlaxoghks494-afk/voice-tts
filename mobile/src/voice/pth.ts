// RVC v2 .pth(파이토치 저장 파일)에서 가중치를 꺼내, 미리 만든 ONNX 계산 틀이 읽는 숫자 파일로 씁니다.
// .pth = zip 안에 data.pkl(파이썬 pickle: 이름표와 구조) + data/0, data/1 ...(숫자 덩어리).
// 파이썬 코드를 실행하지 않고, 텐서와 기본 값만 읽는 아주 작은 pickle 해석기입니다.

export type PthTensor = { dtype: 'f16' | 'f32' | 'bf16'; shape: number[]; data: Float32Array };
export type PthModel = { meta: Record<string, unknown>; weights: Map<string, PthTensor>; config: unknown[] };
export type Manifest = { format: number; config: unknown[]; weights: string; total: number; tensors: { name: string; shape: number[]; offset: number; length: number }[] };

export class PthError extends Error {}

// ---------- zip (저장만 한 것, 압축 없음) ----------
function readZip(buf: Uint8Array): Map<string, Uint8Array> {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 70000); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new PthError('.pth 파일 형식이 아니에요 (zip이 아님).');
  let count = dv.getUint16(eocd + 10, true);
  let cdOffset = dv.getUint32(eocd + 16, true);
  // ZIP64 (파일이 아주 많거나 클 때)
  if (cdOffset === 0xffffffff || count === 0xffff) {
    const loc = eocd - 20;
    if (dv.getUint32(loc, true) !== 0x07064b50) throw new PthError('지원하지 않는 zip 형식이에요.');
    const z = Number(dv.getBigUint64(loc + 8, true));
    count = Number(dv.getBigUint64(z + 32, true));
    cdOffset = Number(dv.getBigUint64(z + 48, true));
  }
  const files = new Map<string, Uint8Array>();
  let p = cdOffset;
  for (let n = 0; n < count; n++) {
    if (dv.getUint32(p, true) !== 0x02014b50) throw new PthError('zip 목록이 손상됐어요.');
    const method = dv.getUint16(p + 10, true);
    let size = dv.getUint32(p + 20, true);
    const nameLen = dv.getUint16(p + 28, true), extraLen = dv.getUint16(p + 30, true), commentLen = dv.getUint16(p + 32, true);
    let local = dv.getUint32(p + 42, true);
    const name = new TextDecoder().decode(buf.subarray(p + 46, p + 46 + nameLen));
    // ZIP64 추가 정보
    let e = p + 46 + nameLen;
    const eEnd = e + extraLen;
    while (e + 4 <= eEnd) {
      const id = dv.getUint16(e, true), len = dv.getUint16(e + 2, true);
      if (id === 1) {
        let q = e + 4;
        if (dv.getUint32(p + 24, true) === 0xffffffff) q += 8;
        if (size === 0xffffffff) { size = Number(dv.getBigUint64(q, true)); q += 8; }
        if (local === 0xffffffff) { local = Number(dv.getBigUint64(q, true)); }
      }
      e += 4 + len;
    }
    if (method !== 0) throw new PthError('압축된 .pth는 지원하지 않아요.');
    const lNameLen = dv.getUint16(local + 26, true), lExtraLen = dv.getUint16(local + 28, true);
    const start = local + 30 + lNameLen + lExtraLen;
    files.set(name, buf.subarray(start, start + size));
    p += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

// ---------- pickle (필요한 부분만) ----------
type Global = { module: string; name: string };
type Storage = { kind: string; key: string };
class Reduced { constructor(readonly fn: Global, readonly args: unknown[]) {} }
const MARK = Symbol('mark');

function unpickle(data: Uint8Array, persistent: (pid: unknown[]) => unknown, rebuild: (fn: Global, args: unknown[]) => unknown): unknown {
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const td = new TextDecoder();
  const stack: unknown[] = [];
  const memo = new Map<number, unknown>();
  let p = 0;
  const popMark = () => {
    const out: unknown[] = [];
    for (;;) {
      const v = stack.pop();
      if (v === MARK) return out.reverse();
      if (stack.length === 0 && v === undefined) throw new PthError('pickle 구조가 이상해요.');
      out.push(v);
    }
  };
  const line = () => { const s = p; while (data[p] !== 0x0a) p++; return td.decode(data.subarray(s, p++)); };
  const setItems = (d: unknown, items: unknown[]) => {
    if (!(d instanceof Map)) return; // 다른 객체는 무시
    for (let i = 0; i + 1 < items.length; i += 2) d.set(items[i], items[i + 1]);
  };
  for (;;) {
    const op = data[p++];
    switch (op) {
      case 0x80: p++; break; // PROTO
      case 0x95: p += 8; break; // FRAME
      case 0x2e: return stack.pop(); // STOP
      case 0x7d: stack.push(new Map()); break; // EMPTY_DICT
      case 0x5d: stack.push([]); break; // EMPTY_LIST
      case 0x29: stack.push([]); break; // EMPTY_TUPLE
      case 0x28: stack.push(MARK); break; // MARK
      case 0x4e: stack.push(null); break; // NONE
      case 0x88: stack.push(true); break; // NEWTRUE
      case 0x89: stack.push(false); break; // NEWFALSE
      case 0x4b: stack.push(data[p++]); break; // BININT1
      case 0x4d: stack.push(dv.getUint16(p, true)); p += 2; break; // BININT2
      case 0x4a: stack.push(dv.getInt32(p, true)); p += 4; break; // BININT
      case 0x8a: { // LONG1
        const n = data[p++]; let v = 0;
        for (let i = n - 1; i >= 0; i--) v = v * 256 + data[p + i];
        if (n && data[p + n - 1] & 0x80) v -= Math.pow(256, n);
        p += n; stack.push(v); break;
      }
      case 0x47: stack.push(dv.getFloat64(p, false)); p += 8; break; // BINFLOAT
      case 0x58: { const n = dv.getUint32(p, true); p += 4; stack.push(td.decode(data.subarray(p, p + n))); p += n; break; } // BINUNICODE
      case 0x8c: { const n = data[p++]; stack.push(td.decode(data.subarray(p, p + n))); p += n; break; } // SHORT_BINUNICODE
      case 0x55: { const n = data[p++]; stack.push(td.decode(data.subarray(p, p + n))); p += n; break; } // SHORT_BINSTRING
      case 0x54: { const n = dv.getUint32(p, true); p += 4; stack.push(td.decode(data.subarray(p, p + n))); p += n; break; } // BINSTRING
      case 0x43: { const n = data[p++]; stack.push(data.slice(p, p + n)); p += n; break; } // SHORT_BINBYTES
      case 0x42: { const n = dv.getUint32(p, true); p += 4; stack.push(data.slice(p, p + n)); p += n; break; } // BINBYTES
      case 0x63: { const module = line(); const name = line(); stack.push({ module, name } as Global); break; } // GLOBAL
      case 0x93: { const name = stack.pop() as string; const module = stack.pop() as string; stack.push({ module, name } as Global); break; } // STACK_GLOBAL
      case 0x71: memo.set(data[p++], stack[stack.length - 1]); break; // BINPUT
      case 0x72: memo.set(dv.getUint32(p, true), stack[stack.length - 1]); p += 4; break; // LONG_BINPUT
      case 0x94: memo.set(memo.size, stack[stack.length - 1]); break; // MEMOIZE
      case 0x68: stack.push(memo.get(data[p++])); break; // BINGET
      case 0x6a: stack.push(memo.get(dv.getUint32(p, true))); p += 4; break; // LONG_BINGET
      case 0x85: stack.push([stack.pop()]); break; // TUPLE1
      case 0x86: { const b = stack.pop(); const a = stack.pop(); stack.push([a, b]); break; } // TUPLE2
      case 0x87: { const c = stack.pop(); const b = stack.pop(); const a = stack.pop(); stack.push([a, b, c]); break; } // TUPLE3
      case 0x74: stack.push(popMark()); break; // TUPLE
      case 0x6c: stack.push(popMark()); break; // LIST
      case 0x61: { const v = stack.pop(); (stack[stack.length - 1] as unknown[]).push(v); break; } // APPEND
      case 0x65: { const items = popMark(); (stack[stack.length - 1] as unknown[]).push(...items); break; } // APPENDS
      case 0x73: { const v = stack.pop(); const k = stack.pop(); setItems(stack[stack.length - 1], [k, v]); break; } // SETITEM
      case 0x75: { const items = popMark(); setItems(stack[stack.length - 1], items); break; } // SETITEMS
      case 0x51: stack.push(persistent(stack.pop() as unknown[])); break; // BINPERSID
      case 0x52: { const args = stack.pop() as unknown[]; const fn = stack.pop() as Global; stack.push(rebuild(fn, args)); break; } // REDUCE
      case 0x81: { const args = stack.pop() as unknown[]; const cls = stack.pop() as Global; stack.push(rebuild(cls, args)); break; } // NEWOBJ
      case 0x62: stack.pop(); break; // BUILD: 상태는 무시 (OrderedDict 등)
      case 0x8f: stack.push(new Set()); break; // EMPTY_SET
      case 0x90: popMark(); break; // ADDITEMS
      default: throw new PthError(`읽을 수 없는 .pth 구조예요 (pickle ${op?.toString(16)}).`);
    }
  }
}

function halfToFloat(h: number): number {
  const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 0x1f, f = h & 0x3ff;
  if (e === 0) return s * Math.pow(2, -14) * (f / 1024);
  if (e === 31) return f ? NaN : s * Infinity;
  return s * Math.pow(2, e - 15) * (1 + f / 1024);
}

function storageFloats(bytes: Uint8Array, kind: string): { dtype: PthTensor['dtype']; values: Float32Array } {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (kind === 'FloatStorage') {
    const out = new Float32Array(bytes.byteLength >> 2);
    for (let i = 0; i < out.length; i++) out[i] = dv.getFloat32(i * 4, true);
    return { dtype: 'f32', values: out };
  }
  if (kind === 'HalfStorage') {
    const out = new Float32Array(bytes.byteLength >> 1);
    const table = HALF_TABLE();
    for (let i = 0; i < out.length; i++) out[i] = table[dv.getUint16(i * 2, true)];
    return { dtype: 'f16', values: out };
  }
  if (kind === 'BFloat16Storage') {
    const out = new Float32Array(bytes.byteLength >> 1);
    const u = new Uint32Array(out.buffer);
    for (let i = 0; i < out.length; i++) u[i] = dv.getUint16(i * 2, true) << 16;
    return { dtype: 'bf16', values: out };
  }
  throw new PthError(`지원하지 않는 숫자 형식이에요 (${kind}).`);
}
let halfTable: Float32Array | null = null;
const HALF_TABLE = () => {
  if (!halfTable) { halfTable = new Float32Array(65536); for (let i = 0; i < 65536; i++) halfTable[i] = halfToFloat(i); }
  return halfTable;
};

/** .pth 파일 내용(바이트)을 읽습니다 */
export function readPth(buf: Uint8Array): PthModel {
  const files = readZip(buf);
  const pklName = [...files.keys()].find((n) => n.endsWith('/data.pkl') || n === 'data.pkl');
  if (!pklName) throw new PthError('.pth 안에 data.pkl이 없어요. 학습 중간 저장 파일(G_*.pth)이 아니라 완성 모델(.pth)을 골라 주세요.');
  const prefix = pklName.slice(0, -'data.pkl'.length);
  const storages = new Map<string, { dtype: PthTensor['dtype']; values: Float32Array }>();
  const result = unpickle(files.get(pklName)!,
    (pid) => {
      // ('storage', <torch.HalfStorage>, key, location, numel)
      const kind = (pid[1] as Global)?.name ?? '';
      return { kind, key: String(pid[2]) } as Storage;
    },
    (fn, args) => {
      if (fn.module === 'collections' && fn.name === 'OrderedDict') return new Map();
      if (fn.module === 'torch._utils' && (fn.name === '_rebuild_tensor_v2' || fn.name === '_rebuild_tensor')) {
        const [st, offset, size, stride] = args as [Storage, number, number[], number[]];
        let s = storages.get(st.key);
        if (!s) {
          const bytes = files.get(`${prefix}data/${st.key}`);
          if (!bytes) throw new PthError(`.pth 안의 숫자 덩어리 ${st.key}가 없어요.`);
          s = storageFloats(bytes, st.kind);
          storages.set(st.key, s);
        }
        const n = size.reduce((a, b) => a * b, 1);
        // 연속된 배열이면 복사하지 않고 그대로 씁니다 (폰 메모리 아끼기)
        let contiguous = true;
        for (let d = size.length - 1, step = 1; d >= 0; d--) { if (size[d] > 1 && stride[d] !== step) contiguous = false; step *= size[d]; }
        if (contiguous) return { dtype: s.dtype, shape: [...size], data: s.values.subarray(offset, offset + n) } as PthTensor;
        const out = new Float32Array(n);
        // 보폭(stride)대로 모아서 연속된 배열로 (보통은 그냥 복사)
        const idx = new Array(size.length).fill(0);
        for (let i = 0; i < n; i++) {
          let src = offset;
          for (let d = 0; d < size.length; d++) src += idx[d] * stride[d];
          out[i] = s.values[src];
          for (let d = size.length - 1; d >= 0; d--) { if (++idx[d] < size[d]) break; idx[d] = 0; }
        }
        return { dtype: s.dtype, shape: [...size], data: out } as PthTensor;
      }
      return new Reduced(fn, args);
    });
  if (!(result instanceof Map)) throw new PthError('.pth 구조가 RVC 모델이 아니에요.');
  const weightMap = result.get('weight');
  if (!(weightMap instanceof Map)) {
    throw new PthError(result.has('model')
      ? '학습 중간 저장 파일(G_*.pth)이에요. Applio가 만든 완성 모델 파일(이름_회차e_...s.pth)을 골라 주세요.'
      : '.pth 안에 가중치(weight)가 없어요. RVC v2 모델이 아니에요.');
  }
  const weights = new Map<string, PthTensor>();
  for (const [k, v] of weightMap) if (typeof k === 'string' && v && typeof v === 'object' && 'data' in (v as object)) weights.set(k, v as PthTensor);
  const meta: Record<string, unknown> = {};
  for (const [k, v] of result) if (typeof k === 'string' && k !== 'weight' && (v === null || ['string', 'number', 'boolean'].includes(typeof v))) meta[k] = v;
  const config = (result.get('config') as unknown[]) ?? [];
  return { meta, weights, config };
}

/** 모델 정보 (이름, 샘플링 속도) */
export function pthInfo(m: PthModel, fileName: string): { name: string; sr: number } {
  const sr = Number(m.config[m.config.length - 1]) || ({ '32k': 32000, '40k': 40000, '48k': 48000 } as Record<string, number>)[String(m.meta.sr)] || 0;
  const name = typeof m.meta.model_name === 'string' && m.meta.model_name !== 'None' ? m.meta.model_name : fileName.replace(/\.pth$/i, '');
  return { name, sr };
}

/** 이 .pth가 틀과 같은 설정인지 (화자 수, 학습 조각 길이, 드롭아웃은 상관없음) */
export function checkCompatible(m: PthModel, manifest: Manifest) {
  if (m.meta.f0 === 0 || m.meta.f0 === false) throw new PthError('음높이(f0) 없이 학습된 모델은 지원하지 않아요.');
  if (m.meta.version && m.meta.version !== 'v2') throw new PthError(`RVC ${m.meta.version} 모델이에요. v2 모델만 지원해요.`);
  const voc = m.meta.vocoder;
  if (voc && voc !== 'HiFi-GAN') throw new PthError(`${voc} 방식 모델은 아직 지원하지 않아요 (HiFi-GAN만).`);
  const skip = new Set([1, 8, 15]);
  const a = m.config, b = manifest.config;
  if (a.length !== b.length) throw new PthError('모델 설정이 달라서 열 수 없어요.');
  for (let i = 0; i < a.length; i++) {
    if (skip.has(i)) continue;
    if (JSON.stringify(a[i]) !== JSON.stringify(b[i])) throw new PthError('모델 설정(구조)이 표준 RVC v2와 달라서 열 수 없어요.');
  }
}

/** weight norm: w = g * v / ||v|| (0번 축마다) */
function weightNorm(g: PthTensor, v: PthTensor): Float32Array {
  const rows = v.shape[0];
  if (g.data.length !== rows) throw new PthError('weight norm 모양이 이상해요.');
  const per = v.data.length / rows;
  const out = new Float32Array(v.data.length);
  for (let r = 0; r < rows; r++) {
    let ss = 0;
    for (let i = 0; i < per; i++) { const x = v.data[r * per + i]; ss += x * x; }
    const k = g.data[r] / Math.sqrt(ss);
    for (let i = 0; i < per; i++) out[r * per + i] = v.data[r * per + i] * k;
  }
  return out;
}

/** 틀이 원하는 이름의 가중치를 .pth에서 찾아 (필요하면 weight norm을 계산해) 돌려줍니다 */
export function tensorFor(m: PthModel, name: string, shape: number[]): Float32Array {
  const n = shape.reduce((a, b) => a * b, 1);
  const w = m.weights;
  let data: Float32Array | null = null;
  const direct = w.get(name);
  if (direct) data = direct.data;
  else if (name.endsWith('.weight')) {
    const base = name.slice(0, -'.weight'.length);
    const g = w.get(`${base}.weight_g`) ?? w.get(`${base}.parametrizations.weight.original0`);
    const v = w.get(`${base}.weight_v`) ?? w.get(`${base}.parametrizations.weight.original1`);
    if (g && v) data = weightNorm(g, v);
  }
  if (!data) throw new PthError(`.pth에 ${name} 가중치가 없어요. 표준 RVC v2 모델이 아닌 것 같아요.`);
  if (name === 'emb_g.weight') return data.slice(0, n); // 0번 화자만
  if (data.length !== n) throw new PthError(`${name} 크기가 달라요 (${data.length} ≠ ${n}).`);
  return data;
}

/** 숫자 파일(voice.weights)을 틀의 순서대로 씁니다. write는 바이트 조각을 차례로 받습니다. */
export async function writeWeights(m: PthModel, manifest: Manifest, write: (bytes: Uint8Array) => Promise<void> | void) {
  let pos = 0;
  for (const t of [...manifest.tensors].sort((a, b) => a.offset - b.offset)) {
    if (t.offset !== pos) throw new PthError('틀 설명서가 이상해요.');
    const f = tensorFor(m, t.name, t.shape);
    const bytes = new Uint8Array(f.buffer, f.byteOffset, f.byteLength);
    if (bytes.length !== t.length) throw new PthError('틀 설명서와 크기가 달라요.');
    await write(bytes);
    pos += t.length;
  }
  if (pos !== manifest.total) throw new PthError('숫자 파일 크기가 맞지 않아요.');
}
